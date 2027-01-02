"""Source-driven ucode work counts with complete before/after output oracles.

No network/core/services. Optional HP_SUBSCRIPTION_OPT_EVIDENCE retains evidence;
it never changes assertions or test selection. Native UCI cases live separately.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_subscription_parsing import BASE, PREAMBLE


def evidence(name, data):
    directory = os.environ.get('HP_SUBSCRIPTION_OPT_EVIDENCE')
    if directory:
        target = Path(directory) / (name + '.json')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(data, indent=2, ensure_ascii=False))


class SubscriptionEfficiency(unittest.TestCase):
    def run_ucode(self, name, source):
        with tempfile.TemporaryDirectory(prefix='subscription-work-') as root:
            script = Path(root) / 'probe.uc'
            script.write_text(source)
            result = subprocess.run(['ucode', '-L', os.environ.get('UCODE_LIB_DIR', '/opt/test-tools/ucode/build'), str(script)],
                                    capture_output=True, text=True, encoding='latin1', timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        data = json.loads(result.stdout)
        evidence(name, {'source_sha256': hashlib.sha256(source.encode()).hexdigest(), 'data': data, 'source': source})
        return data

    def test_equal_strings_skip_serialization_without_coercing_other_types(self):
        updater = (BASE / 'update_subscriptions.uc').read_text()
        source = updater[updater.index('function has_value'):updater.index('function normalize_list')]
        source = source.replace("sprintf('%J',", "encode('%J',")
        output = self.run_ucode('equal-fields', '''
let count = 0;
function encode(fmt, value) { count++; return sprintf(fmt, value); }
''' + source + '''
let rows = [];
for (let pair in [['a','a'], ['0','0'], ['a','b'], [443,'443'], [['a'],'a'],
                  [['a','b'],['b','a']], ['',null], ['nil',null], [[],null]]) {
    count = 0;
    const equal = values_equal(pair[0], pair[1]);
    push(rows, [equal, count]);
}
print(sprintf('%J', rows));''')
        self.assertEqual(output, [[True, 0], [True, 0], [False, 2], [True, 2], [True, 2],
                                  [False, 2], [True, 0], [True, 0], [False, 2]])

    def test_nested_ech_resolvers_share_job_validation_cache(self):
        h = (BASE / 'homeproxy.uc').read_text()
        updater = (BASE / 'update_subscriptions.uc').read_text()
        preamble = PREAMBLE.replace('function parseECHConfig(v) { return {}; }', '')
        preamble = preamble.replace('function validation(t,v) {', '''let checks=[];
function validation(t,v) {
    if (v === 'resolver.example') { push(checks,t); return t === 'hostname'; }''')
        helper = h[h.index('export function decodeBase64Str'):h.index('export function addECHDNS')]
        functions = updater[updater.index('function has_value'):updater.index('function main()')]
        output = self.run_ucode('ech-validation', preamble + helper.replace('export function', 'function') + functions + '''
const query = 'https://resolver.example/dns-query';
const id = '11111111-1111-4111-8111-111111111111';
const links = ['trojan://secret@node.example:443?ech=' + query,
    'vless://' + id + '@node.example:443?security=tls&ech=' + query,
    'vmess://' + b64enc(sprintf('%J', {v:'2',add:'node.example',port:443,id,aid:0,net:'tcp',tls:'tls',ech:query}))];
for (let i = 0; i < 10; i++)
    for (let link in links)
        if (parse_uri(link)?.tls_ech_query_server !== query) die('lost nested ECH query');
print(sprintf('%J', checks));''')
        self.assertEqual(output, ['ip4addr', 'ip6addr', 'hostname'])

    def test_json_once_preserves_formats_and_fallbacks(self):
        helper = (BASE / 'homeproxy.uc').read_text()
        updater = (BASE / 'update_subscriptions.uc').read_text()
        start = updater.index('\t\t\tlet nodes;')
        end = updater.index('\n\t\t\tlet count =', start)
        current = updater[start:end]
        # The old parse branch is an output oracle, never a performance bypass.
        old = '''let nodes;
try {
 nodes = json(res).servers || json(res);
 if (nodes[0].server && nodes[0].method)
  map(nodes, (_, i) => nodes[i].nodetype = 'sip008');
} catch(e) {
 nodes = parse_mihomo_yaml(res);
 if (isEmpty(nodes)) {
  nodes = decodeBase64Str(res);
  const decoded_nodes = parse_mihomo_yaml(nodes);
  if (!isEmpty(decoded_nodes)) nodes = decoded_nodes;
  else nodes = nodes ? split(trim(replace(nodes, / /g, '_')), '\\n') : [];
 }
}
'''
        yaml = 'proxies:\n  - {name: yaml, type: trojan, server: example.com, port: 443, password: secret}\n'
        sip = {'server': 'example.com', 'server_port': 443, 'method': 'aes-128-gcm', 'password': 'secret'}
        cases = [json.dumps([sip]), json.dumps({'servers': [sip]}), json.dumps({'servers': None}),
                 json.dumps({'servers': False}), '{}', 'null', '[]', 'not-json', yaml,
                 base64.b64encode(yaml.encode()).decode(),
                 base64.b64encode(b'trojan://secret@example.com:443#base64').decode()]
        source = PREAMBLE + helper[helper.index('export function decodeBase64Str'):helper.index('/* String parser end */')].replace('export function', 'function')
        source += updater[updater.index('function has_value'):updater.index('function connection_key')]
        source += '\nlet parses=0; function countedJson(s){parses++;return json(s);}\n'
        for name, body in [('oldParse', old), ('currentParse', current)]:
            source += 'function ' + name + '(res){parses=0;' + body.replace('json(res)', 'countedJson(res)') + ';return {nodes,parses};}\n'
        source += 'let results=[];for(let res in ' + json.dumps(cases) + ')push(results,{input:res,before:oldParse(res),after:currentParse(res)});print(sprintf("%J",results));'
        results = self.run_ucode('json-once', source)
        for row in results:
            with self.subTest(input=row['input']):
                # JSON null is an empty response, never a Base64 share link.
                expected = [] if row['input'] == 'null' else row['before']['nodes']
                self.assertEqual(row['after']['nodes'], expected)
                self.assertEqual(row['after']['parses'], 1)
        self.assertEqual(results[0]['before']['parses'], 2)

    def test_whitespace_only_lines_do_not_make_base64_feed_partial(self):
        from test_subscription_reconcile import GROUP, SubscriptionReconcile
        link = 'trojan://fixture@good.example:443#Office'
        # A whitespace-only separator is not an invalid node. Full reconciliation
        # may prune stale nodes only when there are no malformed nonblank siblings.
        fixture = SubscriptionReconcile()
        for suffix in ('', '\ninvalid'):
            with self.subTest(suffix=suffix):
                body = f'{link}\r\n  \t\r\n{link}{suffix}'
                plain = fixture.run_main(body)
                self.assertEqual(plain['reconcile_group'][GROUP], not suffix)
                self.assertEqual(len(plain['nodes']), 1)
                self.assertEqual(fixture.run_main(base64.b64encode(body.encode()).decode()), plain)
        # Keep existing normalized labels stable across an upgrade.
        for label in ('Office node', 'Office '):
            with self.subTest(label=label):
                uri = f'trojan://fixture@good.example:443#{label}'
                named = fixture.run_main(base64.b64encode(uri.encode()).decode())
                self.assertEqual(named['nodes'][0]['label'], label.replace(' ', '_'))

    def test_non_yaml_input_avoids_per_line_yaml_scanning(self):
        updater = (BASE / 'update_subscriptions.uc').read_text()
        parser = updater[updater.index('function yaml_separator'):updater.index('function connection_key')]
        parser = parser.replace('function yaml_strip_comment(text) {', 'function yaml_strip_comment(text) { scans++;')
        raw = '\n'.join(f'trojan://secret@example.com:443#Node{i}' for i in range(128))
        yaml = '  mode: rule\r\n  proxies: # header\r\n    - name: kept\r\n'
        inputs = [raw, base64.b64encode(raw.encode()).decode(), yaml]
        source = PREAMBLE + 'let scans = 0;\n' + parser + '\nlet results = []; for (let text in ' + json.dumps(inputs) + ''') {
 scans = 0; let nodes = parse_mihomo_yaml(text); push(results, {nodes, scans});
} print(sprintf('%J', results));'''
        rows = self.run_ucode('yaml-scans', source)
        self.assertEqual(rows[2]['nodes'], [{'name': 'kept', 'nodetype': 'mihomo'}])
        self.assertGreater(rows[2]['scans'], 0)
        self.assertEqual(rows[:2], [{'nodes': None, 'scans': 0}] * 2)

    def test_cleaner_preserves_values_without_discarded_map_arrays(self):
        helper = (BASE / 'homeproxy.uc').read_text()
        cleaner = helper[helper.index('export function removeBlankAttrs'):helper.index('export function validateHostname')].replace('export function', 'function')
        # Frozen pre-change semantic oracle, including the packet_encoding exception.
        old = '''function original(res) {
 let content;
 if(type(res)==='object') {
  content={}; map(keys(res),(k)=>{
   if(type(res[k]) in ['array','object']) content[k]=original(res[k]);
   else if(res[k]!==null && (res[k]!=='' || (k==='packet_encoding' && res.type in ['vless','vmess']))) content[k]=res[k];
  });
 } else if(type(res)==='array') {
  content=[];map(res,(k)=>{
   if(type(k) in ['array','object']) push(content,original(k));
   else if(k!==null && k!=='') push(content,k);
  });
 } else return res;
 return content;
}
'''
        samples = [None, False, 0, '', {}, [], {'type': 'vless', 'packet_encoding': '',
                   'empty': None, 'array': [None, '', 0, False, {}, [], {'gone': '', 'keep': 'x'}]},
                   {'type': 'vmess', 'packet_encoding': ''}, {'type': 'socks', 'packet_encoding': ''},
                   {'outbounds': [dict(type='socks', tag='n'+str(i), server='192.0.2.1',
                     server_port=1080, tls={'enabled': False, 'server_name': None}, nullfield=None)
                     for i in range(256)]}]
        source = '''let calls=0,slots=0;
function countedMap(a,cb){calls++;slots+=length(a);return map(a,cb);}
''' + old.replace('map(', 'countedMap(') + cleaner.replace('map(', 'countedMap(')
        source += 'let results=[];for(let input in ' + json.dumps(samples) + ''') {
 calls=0;slots=0;const before=original(input),oldCalls=calls,oldSlots=slots;
 calls=0;slots=0;const after=removeBlankAttrs(input);
 push(results,{input,before,after,oldCalls,oldSlots,newCalls:calls,newSlots:slots});
}print(sprintf('%J',results));'''
        results = self.run_ucode('cleaner', source)
        for row in results:
            self.assertEqual(row['before'], row['after'])
            self.assertEqual(row['newCalls'], 0)
            self.assertEqual(row['newSlots'], 0)
        self.assertEqual(results[6]['after']['array'], [0, False, {}, [], {'keep': 'x'}])
        self.assertEqual(results[-1]['oldCalls'], 514)
        self.assertEqual(results[-1]['oldSlots'], 2305)

    def test_complete_index_skip_retains_claims_and_group_local_identity(self):
        updater = (BASE / 'update_subscriptions.uc').read_text()
        common = updater[updater.index('function has_value'):updater.index('function normalize_host_list')]
        key = updater[updater.index('function connection_key'):updater.index('function main()')]
        phase = updater[updater.index('\tconst existing_ids ='):updater.index('\n\t/* Abort before commit')]
        phase = phase.replace('return false;', 'rejected = true;')
        source = "import {md5} from 'digest';\nfunction isEmpty(v){return v===null || v==='' || (type(v) in ['object','array'] && !length(v));}\n"
        source += common + key.replace('function connection_key(', 'function original_key(')
        source += '''let calls=0; function connection_key(n){calls++;return original_key(n);}
function log(s){}
'''
        source += '''function currentPhase(scenario) {
 const uciconfig='homeproxy',ucinode='node';let rejected=false;
 const node_result=[],existing=[],node_cache={complete:{}},reconcile_group={complete:true};
 for(let i=0;i<256;i++) {
  const n={grouphash:'complete',label:'N'+i,type:'socks',address:'192.0.2.1',port:'1080'};
  push(node_result,n);
 }
 if(scenario!=='complete') {
  reconcile_group.partial=false;node_cache.partial={};
  push(existing,{'.name':'p1',grouphash:'partial',label:'old',type:'socks',address:'192.0.2.1',port:'1080'});
  push(node_result,{grouphash:'partial',label:'renamed',type:'socks',address:'192.0.2.1',port:'1080'});
  if(scenario==='claimed') {
   existing[0]['.name']=md5('complete:N0');
  } else if(scenario==='ambiguous') {
   push(existing,{...existing[0],'.name':'p2'});
  } else if(scenario==='label-first') {
   push(node_result,{...node_result[-1],label:'old',address:'192.0.2.99'});
  }
 }
 const uci={foreach:function(c,t,cb){for(let n in existing)cb(n);}};
 calls=0;
''' + phase + '''
 return {calls,nodes:node_result,cache:node_cache,claimed,rejected};
}
'''
        source += '''let results=[];
for(let scenario in ['complete','mixed','claimed','ambiguous','label-first'])
 push(results,currentPhase(scenario));
const a={grouphash:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',label:'same',type:'socks',port:1080};
const b={...a,grouphash:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'};
print(sprintf('%J',{results,crossGroupKeys:[connection_key(a),connection_key(b)]}));'''
        data = self.run_ucode('incoming-index', source)
        self.assertNotEqual(*data['crossGroupKeys'])
        complete, mixed, claimed, ambiguous, label_first = data['results']
        self.assertEqual([r['calls'] for r in data['results']], [0, 3, 3, 4, 4])
        self.assertEqual(len(complete['claimed']), 256)
        self.assertEqual(len(complete['cache']['complete']), 256)
        self.assertFalse(complete['rejected'])
        self.assertFalse(mixed['rejected'])
        self.assertEqual(mixed['nodes'][-1]['__section_id'], 'p1')
        # An occupied ID from a different group must reject the transaction.
        self.assertTrue(claimed['rejected'])
        self.assertTrue(ambiguous['rejected'])
        self.assertTrue(label_first['rejected'])
        self.assertEqual(label_first['nodes'][-1]['__section_id'], 'p1')
        self.assertNotIn('__identity_matched', label_first['nodes'][-2])

    def test_helper_alone_retains_main_and_urltest_fallbacks(self):
        helper = (BASE / 'homeproxy.uc').read_text()
        updater = (BASE / 'update_subscriptions.uc').read_text()
        definitions = helper[helper.index('export function isEmpty'):helper.index('export function strToBool')].replace('export function', 'function')
        start = updater.index('\treconcileUrltestNodes(writer, uciconfig, (message) => log(message));')
        tail = updater[start:updater.index('\tconst config_changed =', start)]
        old_tail = '''reconcileUrltestNodes(writer,uciconfig,(message)=>log(message));
const current_main_node=uci.get(uciconfig,ucimain,'main_node')||'nil';
if(current_main_node!=='nil' && current_main_node!=='urltest' && uci.get(uciconfig,current_main_node)!==ucinode) {
 const first_server=uci.get_first(uciconfig,ucinode);
 writer.set(uciconfig,ucimain,'main_node',first_server||'nil');
 if(first_server) log('Main node is gone, switching to the first node.');
 else log('No available node, disabling the client.');
}
'''
        source = definitions
        for name, body in [('before', old_tail), ('after', tail)]:
            source += 'function ' + name + '''(input) {
 let state={main_node:input.main,main_urltest_nodes:input.list||[]},calls=[],logs=[],tailReads=0;
 const uciconfig='homeproxy',ucimain='config',ucinode='node';
 const uci={get:function(c,s,o){tailReads++;return o?state[o]:(s in input.nodes?'node':null);},
 get_first:()=>input.nodes[0],set:function(c,s,o,v){push(calls,['set',s,o,v]);state[o]=v;return true;},
 delete:function(c,s,o){push(calls,['delete',s,o]);delete state[o];return true;},foreach:()=>null};
 const writer={...uci,get:function(...a){return uci.get(...a);}};
 function log(s){push(logs,s);}
 function countedHelper(...a){const result=reconcileUrltestNodes(...a);tailReads=0;return result;}
''' + body.replace('reconcileUrltestNodes(', 'countedHelper(') + '''
 return {state,calls,logs,tailReads};
}
'''
        source += '''let results=[];
for(let input in [{main:'gone',nodes:['n1']},{main:'gone',nodes:[]},
 {main:'urltest',nodes:['n1'],list:['gone']},{main:'urltest',nodes:[],list:['gone']},
 {main:'urltest',nodes:['n1'],list:['n1','gone','n1']},
 {main:'n1',nodes:['n1']},{main:'nil',nodes:['n1']},{main:'same',nodes:['n1']},
 {main:'',nodes:['n1']},{nodes:['n1']}])
 push(results,{input,before:before(input),after:after(input)});
print(sprintf('%J',results));'''
        results = self.run_ucode('fallback', source)
        for row in results:
            for field in ('state', 'calls', 'logs'):
                self.assertEqual(row['before'][field], row['after'][field], row['input'])
            self.assertEqual(row['after']['tailReads'], 0)
        self.assertEqual(results[0]['after']['state']['main_node'], 'n1')
        self.assertEqual(results[1]['after']['state']['main_node'], 'nil')
        self.assertEqual(results[4]['after']['state']['main_urltest_nodes'], ['n1'])

    def test_urltest_reconciliation_avoids_serializing_lists(self):
        helper = (BASE / 'homeproxy.uc').read_text()
        current = helper[helper.index('export function isEmpty'):helper.index('export function strToBool')].replace('export function', 'function')
        # Only instrument the list comparison, not the diagnostics using sprintf.
        oracle_comparison = "sprintf('%J', normalized) !== sprintf('%J', available)"
        legacy = current.replace('length(normalized) !== length(available)', oracle_comparison)
        source = '''let encodes=0;
function encode(format, value) { encodes++; return sprintf(format,value); }
function run(reconcile, value) {
 let writes=[],logs=[],state={main_urltest_nodes:value,main_node:'urltest'};
 const uci={get:(c,s,o)=>o?state[o]:(s in ['a','b']?'node':null),
 get_first:()=> 'a', foreach:()=>null,
 set:(c,s,o,v)=>{push(writes,['set',o,v]);state[o]=v;},
 delete:(c,s,o)=>{push(writes,['delete',o]);delete state[o];}};
 encodes=0;
 const result=reconcile(uci,'homeproxy',(message)=>push(logs,message));
 return {result,state,writes,logs,encodes};
}
'''
        source += current.replace("sprintf('%J',", "encode('%J',")
        start = legacy.index('function reconcileUrltestNodes')
        source += legacy[start:].replace('function reconcileUrltestNodes','function legacy').replace("sprintf('%J',", "encode('%J',")
        source += '''let rows=[];
for (let value in [null,'','nil','a','gone',['b','a'],['a','a'],['b','gone','a'],['nil','',null]])
 push(rows,[run(legacy,value),run(reconcileUrltestNodes,value)]);
print(sprintf('%J',rows));'''
        for before, after in self.run_ucode('urltest-list-comparison', source):
            self.assertEqual(before.pop('encodes'), 2)
            self.assertEqual(after.pop('encodes'), 0)
            self.assertEqual(before, after)


if __name__ == '__main__':
    unittest.main()
