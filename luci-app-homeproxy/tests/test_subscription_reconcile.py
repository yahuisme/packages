"""Real parser and complete main(); only platform/transport boundaries are fixtures."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from test_subscription_parsing import BASE, PREAMBLE

URL = 'https://fixture.invalid/sub'
GROUP = hashlib.md5(URL.encode()).hexdigest()
GOOD = 'proxies:\n  - name: good\n    type: trojan\n    server: good.example\n    port: 443\n    password: secret\n'
BAD = '  - name: old-unparsed\n    type: trojan\n    server: old.example\n    port: 443\n'


class SubscriptionReconcile(unittest.TestCase):
    def run_main(self, payload, blacklist=(), urls=None):
        h = (BASE / 'homeproxy.uc').read_text()
        s = (BASE / 'update_subscriptions.uc').read_text()
        begin, end = 'function isEmpty(', 'function validation('
        parser = PREAMBLE[:PREAMBLE.index(begin)] + h[h.index('export ' + begin):h.index('export function normalizeList')].replace('export ', '') + PREAMBLE[PREAMBLE.index(end):]
        parser += h[h.index('export function decodeBase64Str'):h.index('/* String parser end */')].replace('export function', 'function')
        parser += s[s.index('function has_value'):s.index('function main()')]
        pre = '''import {md5} from 'digest';
const node_cache={},node_config_cache={},node_result=[],reconcile_group={};
const user_agent='fixture',update_proxy=null,allow_insecure='0',packet_encoding='xudp';
const uciconfig='homeproxy',ucinode='node',ucimain='config';
let deleted=[],writes=[],commits=0,fetches=0;
const old=[{'.name':'old-unparsed',grouphash:md5('https://fixture.invalid/sub'),label:'old-unparsed'},
 {'.name':'removed-group',grouphash:md5('https://fixture.invalid/removed')}, {'.name':'manual'}];
const uci={foreach:function(c,t,fn){for(let n in old) fn(n);},delete:function(c,n,k){push(deleted,{n,k});return true;},
set:function(...a){push(writes,a);return true;},get:function(c,n,k){return k==='main_node'?'nil':null;},
changes:()=>({changed:true}),commit:function(){commits++;return true;}};
function wGET(){fetches++;return payload;}
function filter_check(label){return label in blacklist;}
function synchronizeNodeLabels(){return {used:{},changed:0};}
function reserveUniqueLabel(used,label){return label;}
function reconcileUrltestNodes(){}
function reload_service(){return 0;}
function log_error(...args){warn(sprintf('%J',args));}
'''
        pre = 'const payload=' + json.dumps(payload) + ',blacklist=' + json.dumps(blacklist) + ',subscription_urls=' + json.dumps(urls or [URL]) + ';\n' + pre
        from subscription_transaction_fixture import transaction_source
        source = pre + parser + transaction_source(s) + s[s.index('function main()'):s.index('if (!isEmpty(subscription_urls))')]
        source += "main(); print(sprintf('%J',{deleted,writes,commits,fetches,reconcile_group,nodes:node_result}));"
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'main.uc'
            p.write_text(source)
            r = subprocess.run(['ucode', '-L', os.environ.get('UCODE_LIB_DIR', '/opt/test-tools/ucode/build'), str(p)], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_scheme_case_full_main(self):
        import base64
        for scheme in ('socks4a', 'https'):
            suffix = '://User:p%40Ss@example.com:8443#MixedCase'
            def run(link):
                return self.run_main(base64.b64encode(link.encode()).decode())
            expected = run(scheme + suffix)
            self.assertEqual(len(expected['nodes']), 1)
            self.assertEqual(expected['commits'], 1)
            for variant in (scheme.upper(), 'SOCKS4a' if scheme == 'socks4a' else 'hTtPs'):
                with self.subTest(scheme=variant):
                    self.assertEqual(run(variant + suffix), expected)

    def test_null_parse_with_unmatched_node_rejects_before_writes(self):
        r = self.run_main(GOOD + BAD)
        self.assertFalse(r['reconcile_group'][GROUP])
        self.assertEqual(r['deleted'], [])
        self.assertEqual(r['writes'], [])
        self.assertEqual(len(r['nodes']), 1)
        self.assertEqual(r['commits'], 0)

    def test_complete_response_deletes_stale_not_manual(self):
        r = self.run_main(GOOD)
        self.assertTrue(r['reconcile_group'][GROUP])
        self.assertEqual([n['n'] for n in r['deleted']], ['old-unparsed', 'removed-group'])

    def test_filtered_valid_node_does_not_mark_partial(self):
        r = self.run_main(GOOD + BAD + '    password: secret\n', ['old-unparsed'])
        self.assertTrue(r['reconcile_group'][GROUP])
        self.assertIn('old-unparsed', [n['n'] for n in r['deleted']])
        self.assertEqual(len(r['nodes']), 1)

    def test_duplicate_nodes_and_urls_still_reconcile(self):
        r = self.run_main(GOOD + GOOD.split('proxies:\n')[1], urls=[URL, URL + '#alias'])
        self.assertTrue(r['reconcile_group'][GROUP])
        self.assertEqual(len(r['nodes']), 1)
        self.assertEqual(r['fetches'], 1)
        self.assertIn('old-unparsed', [n['n'] for n in r['deleted']])

    def test_empty_entry_does_not_mark_partial(self):
        import base64
        r = self.run_main(base64.b64encode(b'trojan://secret@good.example:443#good\n\ntrojan://secret@good.example:443#good').decode())
        self.assertTrue(r['reconcile_group'][GROUP])
        self.assertEqual(len(r['nodes']), 1)

    def test_nonblank_sentinel_does_not_authorize_pruning(self):
        import base64
        body = 'trojan://secret@good.example:443#good\n\nnil\n'
        for payload in (body, base64.b64encode(body.encode()).decode()):
            with self.subTest(encoded=payload != body):
                r = self.run_main(payload)
                self.assertFalse(r['reconcile_group'][GROUP])
                self.assertEqual(r['deleted'], [])
                self.assertEqual(r['commits'], 0)

    def test_all_invalid_keeps_existing_without_commit(self):
        r = self.run_main('proxies:\n' + BAD)
        self.assertEqual(r['deleted'], [])
        self.assertEqual(r['commits'], 0)


NODE = hashlib.md5((GROUP + ':keep').encode()).hexdigest()
TCP = 'proxies:\n  - {name: keep, type: trojan, server: proxy.example, port: 443, password: new}\n'
WS = TCP.replace('password: new}', 'password: new, network: ws}')


class NativeSubscription(unittest.TestCase):
    """Real parser/helpers/main/renderer + private native libuci CLI adapter.

    Download and service boundaries remain fixtures; no host config or daemon.
    Set SUBSCRIPTION_EVIDENCE_DIR to retain each private case and diagnostics.
    """
    def run_native(self, payload, *, fault=(), extra='', original=None, urls=None, production_ech=False):
        h = (BASE / 'homeproxy.uc').read_text()
        s = (BASE / 'update_subscriptions.uc').read_text()
        with tempfile.TemporaryDirectory(prefix='subscription-') as directory:
            root = Path(directory)
            for part in ('config', 'override', 'saved'):
                (root / part).mkdir()
            if original is None:
                original = f"""config config 'config'
 option main_node 'nil'
config node '{NODE}'
 option label 'keep'
 option grouphash '{GROUP}'
 option type 'trojan'
 option address 'proxy.example'
 option port '443'
 option password 'old'
 option tls '1'
 option tls_sni 'old.example'
 option tls_insecure '1'
 option transport 'ws'
 option ws_path '/old'
""" + extra
            (root / 'config/homeproxy').write_text(original)
            (root / 'before.uci').write_text(original)
            (root / 'fault.json').write_text(json.dumps(fault))
            (root / 'calls.jsonl').touch()
            bridge = Path(__file__).with_name('subscription_uci_fixture.py')
            source = "import {md5} from 'digest'; import {popen} from 'fs';\n"
            source += 'const root=' + json.dumps(str(root)) + ',bridge=' + json.dumps(str(bridge)) + ';\n'
            source += h[h.index('export function shellQuote'):h.index('export function isBinary')].replace('export function', 'function')
            source += 'const payload=' + json.dumps(payload) + ',subscription_urls=' + json.dumps(urls or [URL]) + ';\n'
            source += '''function rpc(...args) {
 const fd=popen('python3 '+shellQuote(bridge)+' '+shellQuote(root)+' '+shellQuote(sprintf('%J',args)), 'r');
 const text=fd.read('all'); if(fd.close()!==0) die(text); return json(text);
}
const uci={foreach:function(c,t,fn){for(let n in rpc('all')) if(n['.type']===t) fn(n);},
 get:(...a)=>rpc('get',...a),get_first:(...a)=>rpc('get_first',...a),
 set:(...a)=>rpc('set',...a),delete:(...a)=>rpc('delete',...a),
 changes:(...a)=>rpc('changes',...a),commit:(...a)=>rpc('commit',...a)};
const node_cache={},node_config_cache={},node_result=[],reconcile_group={};
const user_agent='fixture',update_proxy=null,allow_insecure='0',packet_encoding='xudp';
const uciconfig='homeproxy',ucinode='node',ucimain='config';
const filter_mode='disabled',filter_keywords=[];
function wGET(url){return type(payload)==='object' ? payload[url] : payload;}
function service_command(){return 12;}
function reload_service(){warn('RELOAD\\n');return 0;}
function log_error(...args){warn(sprintf('%J',args)+'\\n');}
'''
            source += h[h.index('export function isEmpty'):h.index('export function strToBool')].replace('export function', 'function')
            preamble = PREAMBLE[PREAMBLE.index('function validation'):].replace('function log(...args) {}', "function log(...args) {warn(join(' ',args)+'\\n');}")
            if production_ech:
                preamble = preamble.replace('function parseECHConfig(v) { return {}; }', '')
            source += preamble
            source += h[h.index('export function decodeBase64Str'):h.index('/* String parser end */')].replace('export function', 'function')
            if production_ech:
                source += h[h.index('export function parseECHConfig'):h.index('export function addECHDNS')].replace('export function', 'function')
            source += s[s.index('const invalid_filter_patterns'):s.index('/* String helper end */')]
            from subscription_transaction_fixture import transaction_source
            source += transaction_source(s, root / 'config/homeproxy')
            source += s[s.index('function has_value'):]
            source = source.replace("const ubus = connect();\n\t\tsing_features = ubus?.call('luci.homeproxy', 'singbox_get_features', {});", '')
            script = root / 'main.uc'
            script.write_text(source)
            command = ['ucode', '-L', os.environ.get('UCODE_LIB_DIR', '/opt/test-tools/ucode/build')]
            result = subprocess.run(command + [str(script)], capture_output=True, text=True, timeout=60)
            (root / 'stderr.log').write_text(result.stderr)
            self.assertTrue((root / 'calls.jsonl').exists(), result.stderr)
            calls = [json.loads(line) for line in (root / 'calls.jsonl').read_text().splitlines()]
            after = (root / 'config/homeproxy').read_text()
            # Read only committed state, not CLI adapter's uncommitted private deltas.
            saved = root / 'saved/homeproxy'
            if saved.exists():
                (root / 'pending.uci').write_bytes(saved.read_bytes())
                saved.unlink()
            from subscription_uci_fixture import bridge as read_uci
            committed = read_uci(root, ['all'])
            self.assertIsInstance(committed, list)
            sections = {n['.name']: n for n in committed}
            render = h[h.index('export function strToBool'):h.index('export function validateHostname')].replace('export function', 'function')
            render = PREAMBLE[:PREAMBLE.index('function validation')] + render
            render += 'print(sprintf("%J",map(' + json.dumps(list(sections.values())) + ',(n)=>removeBlankAttrs(renderOutbound(n)))));'
            (root / 'render.uc').write_text(render)
            rendered = subprocess.run(command + [str(root / 'render.uc')], capture_output=True, text=True, timeout=10)
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            (root / 'rendered.json').write_text(rendered.stdout)
            evidence = os.environ.get('SUBSCRIPTION_EVIDENCE_DIR')
            if evidence:
                import shutil
                target = Path(evidence) / self._testMethodName / root.name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(root, target)
            return {'result': result, 'before': original, 'after': after, 'calls': calls,
                    'sections': sections, 'rendered': json.loads(rendered.stdout)}

    def test_missing_yaml_item_marker_cannot_prune_selected_node(self):
        original = (f"config homeproxy 'config'\n option main_node '{NODE}'\n"
                    f"config node '{NODE}'\n option label 'keep'\n option grouphash '{GROUP}'\n"
                    " option type 'trojan'\n option address 'proxy.example'\n option port '443'\n"
                    " option password 'new'\n option tls '1'\n")
        first = TCP.replace('keep', 'good').replace('proxy.example', 'good.example')
        second = TCP.split('\n', 1)[1]
        block = GOOD.replace('\n  ', '\n')
        keep = block.split('- ', 1)[1].replace('good', 'keep')
        for payload in (first + second.replace('- ', '', 1), block + keep, block + ' ' + keep):
            with self.subTest(payload=payload):
                failed = self.run_native(payload, original=original)
                self.assertEqual(failed['result'].returncode, 1, failed['result'].stderr)
                self.assertEqual(failed['after'], original)
                self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in failed['calls']))
                self.assertNotIn('RELOAD', failed['result'].stderr)
        ok = self.run_native(first + second, original=original)
        self.assertEqual(ok['result'].returncode, 0, ok['result'].stderr)
        self.assertEqual(ok['sections']['config']['main_node'], NODE)
        self.assertEqual({n['label'] for n in ok['sections'].values() if n['.type'] == 'node'}, {'good', 'keep'})

    def test_tls_socks_response_preserves_committed_nodes_and_selection(self):
        original = f"""config config 'config'
 option main_node '{NODE}'
config node '{NODE}'
 option label 'keep'
 option grouphash '{GROUP}'
 option type 'trojan'
 option address 'proxy.example'
 option port '443'
 option password 'retained-secret'
 option tls '1'
"""
        payload = ('proxies:\n  - {name: keep, type: socks5, server: proxy.example, '
                   'port: 1080, tls: true, username: user, password: secret}\n')
        result = self.run_native(payload, original=original)
        self.assertEqual(result['result'].returncode, 1, result['result'].stderr)
        self.assertEqual(result['after'], original)
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in result['calls']))
        self.assertIn('unsupported SOCKS TLS', result['result'].stderr)

    def test_ech_binary_and_nested_query_survive_commit_and_render(self):
        import base64
        from urllib.parse import quote
        for value in ('AP+A', 'udp://resolver.example:5353', 'https://resolver.example/dns-query?token=a%2Fb'):
            for encoded in (value, quote(value, safe='')) if '://' in value else (quote(value, safe=''),):
                with self.subTest(ech=encoded):
                    link = 'trojan://secret@example.com:443?ech=' + encoded + '#ech-node'
                    result = self.run_native(base64.b64encode(link.encode()).decode(), production_ech=True)
                    self.assertEqual(result['result'].returncode, 0, result['result'].stderr)
                    node = next(n for n in result['sections'].values() if n.get('label') == 'ech-node')
                    outbound = next(n for n in result['rendered'] if n.get('server') == 'example.com')
                    self.assertTrue(outbound['tls']['ech']['enabled'])
                    if value == 'AP+A':
                        self.assertEqual(node['tls_ech_config'], ['-----BEGIN ECH CONFIGS-----', value, '-----END ECH CONFIGS-----'])
                        self.assertEqual(outbound['tls']['ech']['config'], node['tls_ech_config'])
                    else:
                        expected = value.replace('%2F', '/') if encoded == value else value
                        self.assertEqual(node['tls_ech_query_server'], expected)

    def test_partial_new_identities_reject_transaction_without_growth_then_recover(self):
        base = "config config 'config'\n option main_node 'nil'\n"
        seed = self.run_native(GOOD + BAD + '    password: old-secret\n', original=base)
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        old_id = hashlib.md5((GROUP + ':old-unparsed').encode()).hexdigest()
        original = seed['after'].replace("option main_node 'nil'",
            f"option main_node '{good_id}'\n list main_urltest_nodes '{good_id}'\n list main_urltest_nodes '{old_id}'")
        counts, sizes, payload = [], [], ''
        for generation in range(6):
            payload = GOOD.replace('name: good', f'name: generation-{generation}').replace(
                'good.example', f'endpoint-{generation}.example').replace(
                'password: secret', f'password: secret-{generation}') + BAD
            state = self.run_native(payload, original=original)
            # Exact committed bytes and zero mutation calls protect every old
            # node, including the selected one, rather than imposing a cap.
            self.assertEqual(state['after'], original, state['result'].stderr)
            self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
            self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))
            self.assertNotIn('RELOAD', state['result'].stderr)
            self.assertNotIn('Successfully updated subscriptions.', state['result'].stderr)
            self.assertIn('incomplete response contains unmatched nodes', state['result'].stderr)
            counts.append(sum(n.get('.type') == 'node' for n in state['sections'].values()))
            sizes.append(len(state['after'].encode()))
            self.assertEqual(state['sections']['config']['main_node'], good_id)
            self.assertEqual(state['sections']['config']['main_urltest_nodes'], [good_id, old_id])
        self.assertEqual(counts, [2] * 6)
        self.assertEqual(sizes, [len(original.encode())] * 6)
        # A repaired complete feed must still add new identities, remove stale
        # nodes, reconcile references and become a zero-write repeated update.
        complete = payload[:-len(BAD)]
        restored = self.run_native(complete, original=original)
        self.assertEqual(restored['result'].returncode, 0, restored['result'].stderr)
        new_id = hashlib.md5((GROUP + ':generation-5').encode()).hexdigest()
        self.assertEqual(set(restored['sections']), {'config', new_id})
        self.assertEqual(restored['sections'][new_id]['address'], 'endpoint-5.example')
        self.assertEqual(restored['sections']['config']['main_node'], new_id)
        self.assertNotIn('main_urltest_nodes', restored['sections']['config'])
        self.assertIn('1 added, 0 updated, 2 removed.', restored['result'].stderr)
        repeated = self.run_native(complete, original=restored['after'])
        self.assertEqual(repeated['result'].returncode, 0, repeated['result'].stderr)
        self.assertEqual(repeated['after'], restored['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

    def test_partial_first_import_requires_complete_response(self):
        original = "config config 'config'\n option main_node 'nil'\n"
        rejected = self.run_native(GOOD + BAD, original=original)
        self.assertEqual(rejected['result'].returncode, 1, rejected['result'].stderr)
        self.assertEqual(rejected['after'], original)
        self.assertEqual(set(rejected['sections']), {'config'})
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in rejected['calls']))
        self.assertNotIn('Successfully updated subscriptions.', rejected['result'].stderr)
        restored = self.run_native(GOOD, original=rejected['after'])
        self.assertEqual(restored['result'].returncode, 0, restored['result'].stderr)
        self.assertEqual(sum(n.get('.type') == 'node' for n in restored['sections'].values()), 1)

    def test_partial_unknown_aborts_matching_and_complete_groups_atomically(self):
        other_url = 'https://fixture.invalid/other'
        base = "config config 'config'\n option main_node 'nil'\n"
        seed = self.run_native(GOOD, original=base)
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        matched_update = GOOD.replace('password: secret', 'password: changed')
        unknown = GOOD.split('proxies:\n')[1].replace('name: good', 'name: unknown').replace(
            'good.example', 'unknown.example')
        other = GOOD.replace('name: good', 'name: other').replace('good.example', 'other.example')
        for urls in ([URL, other_url], [other_url, URL]):
            with self.subTest(urls=urls):
                state = self.run_native({URL: matched_update + unknown + BAD, other_url: other},
                                        original=seed['after'], urls=urls)
                self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
                self.assertEqual(state['after'], seed['after'])
                self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))
                self.assertNotIn('RELOAD', state['result'].stderr)
                self.assertNotIn('Successfully updated subscriptions.', state['result'].stderr)
                restored = self.run_native({URL: matched_update + unknown, other_url: other},
                                           original=state['after'], urls=urls)
                self.assertEqual(restored['result'].returncode, 0, restored['result'].stderr)
                self.assertEqual(sum(n.get('.type') == 'node' for n in restored['sections'].values()), 3)
                self.assertIn('2 added, 1 updated, 0 removed.', restored['result'].stderr)

    def test_partial_renames_reuse_connection_and_preserve_references(self):
        original = "config config 'config'\n option main_node 'nil'\n"
        # Both unrelated connections must survive a malformed sibling response.
        seed = self.run_native(GOOD + BAD + '    password: old-secret\n', original=original)
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        old_id = hashlib.md5((GROUP + ':old-unparsed').encode()).hexdigest()
        original = seed['after'].replace("option main_node 'nil'",
            f"option main_node '{good_id}'\n list main_urltest_nodes '{good_id}'\n list main_urltest_nodes '{old_id}'")
        counts, sizes, payload = [], [], ''
        for generation in range(6):
            payload = GOOD.replace('name: good', f'name: renamed-{generation}') + BAD
            state = self.run_native(payload, original=original)
            self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
            nodes = {key: node for key, node in state['sections'].items() if node.get('grouphash') == GROUP}
            counts.append(len(nodes))
            sizes.append(len(state['after'].encode()))
            self.assertEqual(set(nodes), {good_id, old_id}, state['result'].stderr)
            self.assertEqual(nodes[good_id]['label'], f'renamed-{generation}')
            self.assertEqual(nodes[old_id]['password'], 'old-secret')
            config = state['sections']['config']
            self.assertEqual(config['main_node'], good_id)
            self.assertEqual(config['main_urltest_nodes'], [good_id, old_id])
            self.assertIn('0 added, 1 updated, 0 removed.', state['result'].stderr)
            original = state['after']
        self.assertEqual(counts, [2] * 6)
        self.assertEqual(len(set(sizes)), 1)
        repeated = self.run_native(payload, original=original)
        self.assertEqual(repeated['result'].returncode, 1, repeated['result'].stderr)
        self.assertEqual(repeated['after'], original)
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

    def test_old_raw_label_returning_cannot_steal_reused_selected_id(self):
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        renamed = GOOD.replace('name: good', 'name: renamed')
        unrelated = GOOD.replace('good.example', 'unrelated.example')
        for main in (good_id, 'urltest'):
            for reverse in (False, True):
                with self.subTest(main=main, reverse=reverse):
                    original = f"config config 'config'\n option main_node '{main}'\n list main_urltest_nodes '{good_id}'\n"
                    seed = self.run_native(GOOD + BAD + '    password: unseen-secret\n', original=original)
                    self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
                    state = self.run_native(renamed + BAD, original=seed['after'])
                    self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
                    old_id = hashlib.md5((GROUP + ':old-unparsed').encode()).hexdigest()
                    entries = [unrelated.split('proxies:\n')[1], renamed.split('proxies:\n')[1]]
                    payload = 'proxies:\n' + ''.join(reversed(entries) if reverse else entries) + BAD
                    original = state['after']
                    for generation in range(3):
                        state = self.run_native(payload, original=original)
                        self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
                        nodes = {key: node for key, node in state['sections'].items() if node.get('grouphash') == GROUP}
                        self.assertEqual(len(nodes), 2)
                        self.assertEqual(nodes[good_id]['address'], 'good.example')
                        self.assertEqual(nodes[good_id]['label'], 'renamed')
                        self.assertEqual(nodes[old_id]['password'], 'unseen-secret')
                        self.assertEqual(state['sections']['config']['main_node'], main)
                        self.assertEqual(state['sections']['config']['main_urltest_nodes'], good_id)
                        self.assertFalse(any(n['address'] == 'unrelated.example' for n in nodes.values()))
                        outbound = next(n for n in state['rendered'] if n.get('tag') == f'cfg-{good_id}-out')
                        self.assertEqual(outbound['server'], 'good.example')
                        self.assertEqual(state['after'], original)
                        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))
                        original = state['after']

    def test_reused_raw_label_survives_unique_display_and_connection_updates(self):
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        old_id = hashlib.md5((GROUP + ':old-unparsed').encode()).hexdigest()
        other_url = 'https://fixture.invalid/other'
        other_group = hashlib.md5(other_url.encode()).hexdigest()
        for raw_label, cross_group in (('direct-out', False), ('direct-out', True), ('shared', True)):
            for main in (good_id, 'urltest'):
                with self.subTest(raw_label=raw_label, main=main, cross_group=cross_group):
                    other = GOOD.replace('name: good', f'name: {raw_label}').replace('good.example', 'other.example')
                    original = f"config config 'config'\n option main_node '{main}'\n list main_urltest_nodes '{good_id}'\n"
                    urls = [URL, other_url]
                    seed = self.run_native({URL: GOOD + BAD + '    password: unseen-secret\n',
                                           other_url: other if cross_group else None},
                                           original=original, urls=urls)
                    self.assertEqual(seed['result'].returncode, 0 if cross_group else 3, seed['result'].stderr)
                    renamed = GOOD.replace('name: good', f'name: {raw_label}')
                    state = self.run_native({URL: renamed + BAD, other_url: None}, original=seed['after'], urls=urls)
                    self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
                    self.assertNotEqual(state['sections'][good_id]['label'], raw_label)
                    if not cross_group:
                        self.assertEqual(state['sections'][good_id]['label'], 'direct-out (2)')
                    other_nodes = {key: n for key, n in state['sections'].items() if n.get('grouphash') == other_group}
                    initial_count = len(state['sections'])
                    updated = renamed.replace('password: secret\n',
                        'password: changed\n    network: ws\n    ws-opts: {path: /new}\n    sni: new.example\n    skip-cert-verify: true\n')
                    original = state['after']
                    for generation, payload in enumerate((updated + BAD, updated + BAD,
                            renamed.replace('password: secret', 'password: final') + BAD,
                            renamed.replace('password: secret', 'password: final') + BAD)):
                        state = self.run_native({URL: payload, other_url: None}, original=original, urls=urls)
                        self.assertEqual(state['result'].returncode, 1 if generation in (1, 3) else 3, state['result'].stderr)
                        self.assertEqual(len(state['sections']), initial_count)
                        expected_password = 'changed' if payload == updated + BAD else 'final'
                        node = state['sections'][good_id]
                        self.assertEqual(node['subscription_source_label'], raw_label)
                        self.assertEqual(node['password'], expected_password)
                        self.assertEqual(state['sections']['config']['main_node'], main)
                        self.assertEqual(state['sections']['config']['main_urltest_nodes'], good_id)
                        self.assertEqual(state['sections'][old_id]['password'], 'unseen-secret')
                        self.assertEqual({key: n for key, n in state['sections'].items() if n.get('grouphash') == other_group}, other_nodes)
                        outbound = next(n for n in state['rendered'] if n.get('tag') == f'cfg-{good_id}-out')
                        self.assertEqual(outbound['password'], expected_password)
                        self.assertNotIn('subscription_source_label', json.dumps(outbound))
                        if expected_password == 'changed':
                            self.assertEqual(node['ws_path'], '/new')
                            self.assertEqual(node['tls_sni'], 'new.example')
                            self.assertEqual(node['tls_insecure'], '1')
                            self.assertEqual(outbound['transport']['path'], '/new')
                        else:
                            for key in ('transport', 'ws_path', 'tls_sni', 'tls_insecure'):
                                self.assertNotIn(key, node)
                            self.assertNotIn('transport', outbound)
                            self.assertNotIn('server_name', outbound['tls'])
                            self.assertNotIn('insecure', outbound['tls'])
                        if generation in (1, 3):
                            self.assertEqual(state['after'], original)
                            self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))
                        original = state['after']
                    full = self.run_native({URL: GOOD.replace('name: good', 'name: complete'), other_url: None},
                                           original=original, urls=urls)
                    self.assertEqual(full['result'].returncode, 3, full['result'].stderr)
                    self.assertNotIn(old_id, full['sections'])
                    self.assertNotIn(good_id, full['sections'])
                    self.assertEqual({key: n for key, n in full['sections'].items() if n.get('grouphash') == other_group}, other_nodes)

    def test_reused_renamed_node_still_cleans_optional_fields(self):
        seed = self.run_native(WS, original="config config 'config'\n option main_node 'nil'\n")
        renamed = WS.replace('name: keep', 'name: renamed')
        state = self.run_native(renamed + BAD, original=seed['after'])
        self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
        self.assertIn(NODE, state['sections'])
        # A later refresh changes options but not the new label. Existing label
        # identity must still find the section whose ID predates the rename.
        original = state['after'].replace("option transport 'ws'",
            "option transport 'ws'\n option ws_path '/old'\n option tls_sni 'old.example'\n option tls_insecure '1'")
        updated = self.run_native(renamed + BAD, original=original)
        self.assertEqual(updated['result'].returncode, 3, updated['result'].stderr)
        self.assertEqual(set(updated['sections']), {'config', NODE})
        for key in ('ws_path', 'tls_sni', 'tls_insecure'):
            self.assertNotIn(key, updated['sections'][NODE])
        outbound = next(n for n in updated['rendered'] if n.get('password') == 'new')
        self.assertNotIn('path', outbound['transport'])
        self.assertNotIn('server_name', outbound['tls'])
        self.assertNotIn('insecure', outbound['tls'])
        self.assertIn('0 added, 1 updated, 0 removed.', updated['result'].stderr)

    def test_connection_identity_normalizes_singleton_lists(self):
        payload = GOOD.replace('    password: secret\n', '    password: secret\n    alpn: [h2]\n')
        seed = self.run_native(payload, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        state = self.run_native(payload.replace('name: good', 'name: renamed') + BAD, original=seed['after'])
        self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
        self.assertEqual(set(state['sections']), {'config', good_id})
        self.assertEqual(state['sections'][good_id]['tls_alpn'], 'h2')
        repeated = self.run_native(payload.replace('name: good', 'name: renamed') + BAD,
                                   original=state['after'])
        self.assertEqual(repeated['result'].returncode, 1, repeated['result'].stderr)
        self.assertEqual(repeated['after'], state['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

    def test_vmess_partial_rename_matches_legacy_secure_default_but_not_insecure(self):
        import base64

        def link(label, **flags):
            data = dict(v='2', ps=label, add='vmess.example', port=443,
                        id='11111111-1111-4111-8111-111111111111', aid=0, net='tcp', tls='tls', **flags)
            return 'vmess://' + base64.b64encode(json.dumps(data).encode()).decode() + '\n'

        def feed(*lines):
            return base64.b64encode(''.join(lines).encode()).decode()

        node_id = hashlib.md5((GROUP + ':original').encode()).hexdigest()
        seed = self.run_native(feed(link('original')), original=f"config config 'config'\n option main_node '{node_id}'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        self.assertEqual(seed['sections'][node_id]['tls_insecure'], '0')
        original = '\n'.join(line for line in seed['after'].split('\n') if 'option tls_insecure ' not in line)
        invalid = 'trojan://broken.example:443\n'
        partial = self.run_native(feed(link('renamed'), invalid), original=original)
        self.assertEqual(partial['result'].returncode, 3, partial['result'].stderr)
        self.assertEqual(set(partial['sections']), {'config', node_id})
        self.assertEqual(partial['sections'][node_id]['label'], 'renamed')
        self.assertEqual(partial['sections']['config']['main_node'], node_id)
        changed = self.run_native(feed(link('insecure', allowInsecure=True), invalid), original=original)
        self.assertEqual(changed['result'].returncode, 1, changed['result'].stderr)
        self.assertIn('incomplete response contains unmatched nodes', changed['result'].stderr)
        self.assertEqual(changed['after'], original)

    def test_partial_rename_preserves_active_urltest_selection(self):
        seed = self.run_native(GOOD, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        original = seed['after'].replace("option main_node 'nil'",
            f"option main_node 'urltest'\n list main_urltest_nodes '{good_id}'")
        state = self.run_native(GOOD.replace('name: good', 'name: renamed') + BAD, original=original)
        self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
        self.assertEqual(state['sections']['config']['main_node'], 'urltest')
        self.assertEqual(state['sections']['config']['main_urltest_nodes'], good_id)
        self.assertEqual(set(state['sections']), {'config', good_id})

    def test_unrelated_valid_partial_node_rejects_without_pruning_old_connection(self):
        seed = self.run_native(GOOD, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        payload = GOOD.replace('name: good', 'name: unrelated').replace('good.example', 'unrelated.example') + BAD
        state = self.run_native(payload, original=seed['after'])
        self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        self.assertEqual(set(state['sections']), {'config', good_id})
        self.assertEqual(state['sections'][good_id]['address'], 'good.example')
        self.assertEqual(state['after'], seed['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))
        self.assertNotIn('Successfully updated subscriptions.', state['result'].stderr)

    def test_partial_rename_does_not_merge_ambiguous_existing_connections(self):
        seed = self.run_native(GOOD, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        # Two existing IDs may intentionally represent the same connection.
        twin = '\nconfig node \'twin\'\n' + ''.join(
            f" option {key} '{value}'\n" for key, value in seed['sections'][good_id].items()
            if not key.startswith('.') and key != 'label') + " option label 'twin'\n"
        original = seed['after'] + twin
        payload = GOOD.replace('name: good', 'name: renamed') + BAD
        state = self.run_native(payload, original=original)
        self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
        self.assertEqual(set(state['sections']), {'config', good_id, 'twin'})
        self.assertEqual(state['sections'][good_id]['label'], 'good')
        self.assertEqual(state['sections']['twin']['label'], 'twin')
        self.assertEqual(state['after'], original)
        repeated = self.run_native(payload, original=state['after'])
        self.assertEqual(repeated['result'].returncode, 1, repeated['result'].stderr)
        self.assertEqual(repeated['after'], state['after'])
        for result in (state, repeated):
            self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in result['calls']))
            self.assertNotIn('Successfully updated subscriptions.', result['result'].stderr)

    def test_partial_rename_does_not_merge_ambiguous_incoming_connections(self):
        # SIP008's numeric versus string port hashes differ in the existing
        # parser deduplication, but normalize to the same persisted connection.
        node = dict(remarks='old', server='proxy.example', server_port=443,
                    method='aes-128-gcm', password='secret')
        seed = self.run_native(json.dumps([node]), original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        old_id = hashlib.md5((GROUP + ':old').encode()).hexdigest()
        payload = json.dumps([dict(node, remarks='first'),
                              dict(node, remarks='second', server_port='443'),
                              dict(node, remarks='invalid', server_port=0)])
        state = self.run_native(payload, original=seed['after'])
        self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
        self.assertEqual(set(state['sections']), {'config', old_id})
        self.assertEqual(state['sections'][old_id]['label'], 'old')
        self.assertEqual(state['after'], seed['after'])
        repeated = self.run_native(payload, original=state['after'])
        self.assertEqual(repeated['result'].returncode, 1, repeated['result'].stderr)
        self.assertEqual(repeated['after'], state['after'])
        for result in (state, repeated):
            self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in result['calls']))
            self.assertNotIn('Successfully updated subscriptions.', result['result'].stderr)

    def test_partial_rename_duplicate_input_matches_once(self):
        payload = GOOD.replace('name: good', 'name: renamed')
        seed = self.run_native(GOOD, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        state = self.run_native(payload + payload.split('proxies:\n')[1] + BAD,
                                original=seed['after'], urls=[URL, URL + '#alias'])
        self.assertEqual(state['result'].returncode, 3, state['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        self.assertEqual(set(state['sections']), {'config', good_id})
        self.assertEqual(state['sections'][good_id]['label'], 'renamed')
        self.assertIn('0 added, 1 updated, 0 removed.', state['result'].stderr)

    def test_partial_matching_never_uses_manual_other_group_or_different_options(self):
        seed = self.run_native(GOOD, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        other_url = 'https://fixture.invalid/other'
        other_group = hashlib.md5(other_url.encode()).hexdigest()
        originals = [
            seed['after'].replace(f"option grouphash '{GROUP}'", ''),
            seed['after'].replace(f"option grouphash '{GROUP}'", f"option grouphash '{other_group}'"),
            seed['after'].replace("option password 'secret'", "option password 'different'"),
            seed['after'].replace("option tls '1'", "option tls '0'"),
        ]
        for original in originals:
            with self.subTest(original=original):
                state = self.run_native({URL: GOOD.replace('name: good', 'name: renamed') + BAD,
                                         other_url: None}, original=original, urls=[URL, other_url])
                self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
                self.assertEqual(state['sections'][good_id]['label'], 'good')
                self.assertEqual(len([n for n in state['sections'].values() if n.get('.type') == 'node']), 1)
                self.assertEqual(state['after'], original)
                self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))

    def test_complete_refresh_cannot_reuse_partially_renamed_selected_id(self):
        def payload(rows, partial=False):
            entries = [dict(nodetype='mihomo', type='ss', name=name,
                            server=server, port=443,
                            cipher='2022-blake3-aes-128-gcm',
                            password='AAAAAAAAAAAAAAAAAAAAAA==')
                       for name, server in rows]
            if partial:
                entries.append(dict(nodetype='mihomo', type='ss', name='invalid',
                                    server='invalid.example', port=0))
            return json.dumps(entries)

        base = "config config 'config'\n option main_node 'nil'\n"
        seed = self.run_native(payload([('old-label', 'original.example')]), original=base)
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        selected_id = hashlib.md5((GROUP + ':old-label').encode()).hexdigest()
        original = seed['after'].replace("option main_node 'nil'",
            f"option main_node '{selected_id}'\n list main_urltest_nodes '{selected_id}'")
        renamed = self.run_native(payload([('renamed', 'original.example')], partial=True),
                                  original=original)
        self.assertEqual(renamed['result'].returncode, 3, renamed['result'].stderr)
        self.assertEqual(renamed['sections']['config']['main_node'], selected_id)
        self.assertEqual(renamed['sections'][selected_id]['subscription_source_label'], 'renamed')

        for rows in ([('renamed', 'original.example'), ('old-label', 'different.example')],
                     [('old-label', 'different.example'), ('renamed', 'original.example')]):
            with self.subTest(order=rows):
                refreshed = self.run_native(payload(rows), original=renamed['after'])
                self.assertEqual(refreshed['result'].returncode, 0, refreshed['result'].stderr)
                active_id = refreshed['sections']['config']['main_node']
                self.assertEqual(active_id, selected_id)
                self.assertEqual(refreshed['sections'][active_id]['address'], 'original.example')
                out = next(node for node in refreshed['rendered']
                           if node.get('tag') == f'cfg-{active_id}-out')
                self.assertEqual(out['server'], 'original.example')
                self.assertEqual(out['method'], '2022-blake3-aes-128-gcm')
                self.assertEqual(refreshed['sections']['config']['main_urltest_nodes'], selected_id)
                nodes = {key: node for key, node in refreshed['sections'].items()
                         if node.get('.type') == 'node'}
                self.assertEqual(len(nodes), 2)
                returned_id = next(key for key, node in nodes.items()
                                   if node['subscription_source_label'] == 'old-label')
                self.assertNotEqual(returned_id, selected_id)
                self.assertEqual(nodes[returned_id]['address'], 'different.example')
                self.assertIn('1 added, 0 updated, 0 removed.', refreshed['result'].stderr)
                for main in (selected_id, 'urltest'):
                    original = refreshed['after'].replace(
                        f"option main_node '{selected_id}'", f"option main_node '{main}'")
                    # Both response orders must retain the allocation and perform
                    # no UCI writes, not merely produce equivalent final bytes.
                    repeated = self.run_native(payload(list(reversed(rows))), original=original)
                    self.assertEqual(repeated['result'].returncode, 0, repeated['result'].stderr)
                    self.assertEqual(repeated['sections']['config']['main_node'], main)
                    self.assertEqual(repeated['sections']['config']['main_urltest_nodes'], selected_id)
                    self.assertEqual(repeated['after'], original)
                    self.assertFalse(any(call[0] in ('set', 'delete', 'commit')
                                         for call in repeated['calls']))

    def test_legacy_suffixed_label_keeps_selected_hash_identity(self):
        payload = GOOD.replace('name: good', 'name: direct-out')
        seed = self.run_native(payload, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        selected_id = hashlib.md5((GROUP + ':direct-out').encode()).hexdigest()
        self.assertNotEqual(seed['sections'][selected_id]['label'], 'direct-out')
        original = '\n'.join(line for line in seed['after'].split('\n')
                             if 'subscription_source_label' not in line)
        original = original.replace("option main_node 'nil'",
            f"option main_node '{selected_id}'\n list main_urltest_nodes '{selected_id}'")
        # Credential changes cannot rely on connection-only matching.
        refreshed = self.run_native(payload.replace('password: secret', 'password: changed'),
                                    original=original)
        self.assertEqual(refreshed['result'].returncode, 0, refreshed['result'].stderr)
        self.assertEqual(refreshed['sections']['config']['main_node'], selected_id)
        self.assertEqual(refreshed['sections']['config']['main_urltest_nodes'], selected_id)
        self.assertEqual(refreshed['sections'][selected_id]['password'], 'changed')
        self.assertEqual(refreshed['sections'][selected_id]['subscription_source_label'], 'direct-out')
        self.assertEqual(sum(node.get('.type') == 'node'
                             for node in refreshed['sections'].values()), 1)
        repeated = self.run_native(payload.replace('password: secret', 'password: changed'),
                                   original=refreshed['after'])
        self.assertEqual(repeated['result'].returncode, 0, repeated['result'].stderr)
        self.assertEqual(repeated['after'], refreshed['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

    def test_complete_rename_keeps_existing_removal_policy(self):
        seed = self.run_native(GOOD, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(seed['result'].returncode, 0, seed['result'].stderr)
        good_id = hashlib.md5((GROUP + ':good').encode()).hexdigest()
        new_id = hashlib.md5((GROUP + ':renamed').encode()).hexdigest()
        state = self.run_native(GOOD.replace('name: good', 'name: renamed'), original=seed['after'])
        self.assertEqual(state['result'].returncode, 0, state['result'].stderr)
        self.assertNotIn(good_id, state['sections'])
        self.assertEqual(set(state['sections']), {'config', new_id})
        self.assertIn('1 added, 0 updated, 1 removed.', state['result'].stderr)

    def test_new_node_omits_nulls_and_duplicate_input_is_noop(self):
        state = self.run_native(WS, original="config config 'config'\n option main_node 'nil'\n")
        self.assertEqual(state['result'].returncode, 0, state['result'].stderr)
        self.assertEqual(state['sections'][NODE]['password'], 'new')
        self.assertFalse(any(call[0] == 'set' and call[-1] is None for call in state['calls']))
        repeated = self.run_native(WS + WS.split('proxies:\n')[1], original=state['after'], urls=[URL, URL + '#alias'])
        self.assertEqual(repeated['result'].returncode, 0, repeated['result'].stderr)
        self.assertEqual(repeated['after'], state['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

    def test_mihomo_smux_native_refresh_maps_four_supported_protocols(self):
        proxies = []
        for kind, credentials in (
            ('ss', ('cipher: aes-128-gcm\n    password: secret')),
            ('trojan', ('password: secret')),
            ('vless', ('uuid: 11111111-1111-4111-8111-111111111111')),
            ('vmess', ('uuid: 11111111-1111-4111-8111-111111111111\n    cipher: auto')),
        ):
            proxies.append(f"""  - name: smux-{kind}
    type: {kind}
    server: {kind}.example
    port: 443
    {credentials}
    smux:
      enabled: true
      protocol: smux
      max-connections: 4
      min-streams: 2
      max-streams: 0
      padding: true
      only-tcp: false
      brutal-opts:
        enabled: true
        up: 50 Mbps
        down: 1 Gbps
""")
        payload = 'proxies:\n' + ''.join(proxies)
        base = "config config 'config'\n option main_node 'nil'\n"
        result = self.run_native(payload, original=base)
        self.assertEqual(result['result'].returncode, 0, result['result'].stderr)
        nodes = [section for section in result['sections'].values() if section.get('.type') == 'node']
        self.assertEqual(len(nodes), 4)
        for node in nodes:
            with self.subTest(protocol=node['type']):
                self.assertEqual(node['multiplex'], '1')
                self.assertEqual(node['multiplex_protocol'], 'smux')
                self.assertEqual(node['multiplex_max_connections'], '4')
                self.assertEqual(node['multiplex_min_streams'], '2')
                self.assertEqual(node['multiplex_max_streams'], '0')
                self.assertEqual(node['multiplex_padding'], '1')
                self.assertEqual(node['multiplex_brutal'], '1')
                self.assertEqual(node['multiplex_brutal_up'], '50')
                self.assertEqual(node['multiplex_brutal_down'], '1000')
        for outbound in result['rendered']:
            if outbound.get('tag', '').endswith('-out') and outbound.get('type') in ('shadowsocks', 'trojan', 'vless', 'vmess'):
                self.assertEqual(outbound['multiplex']['protocol'], 'smux')
                self.assertEqual(outbound['multiplex']['max_connections'], 4)
                self.assertEqual(outbound['multiplex']['min_streams'], 2)
                self.assertNotIn('max_streams', outbound['multiplex'])
                self.assertTrue(outbound['multiplex']['padding'])
                self.assertEqual(outbound['multiplex']['brutal']['up_mbps'], 50)
                self.assertEqual(outbound['multiplex']['brutal']['down_mbps'], 1000)

    def test_mihomo_smux_disabled_removes_stale_fields_and_repeated_refresh_is_noop(self):
        extra = """ option multiplex '1'
 option multiplex_protocol 'smux'
 option multiplex_max_connections '4'
 option multiplex_padding '1'
"""
        payload = """proxies:
  - name: keep
    type: trojan
    server: proxy.example
    port: 443
    password: new
    smux:
      enabled: false
      protocol: smux
      padding: false
"""
        result = self.run_native(payload, extra=extra)
        self.assertEqual(result['result'].returncode, 0, result['result'].stderr)
        node = result['sections'][NODE]
        self.assertEqual(node['multiplex'], '0')
        self.assertNotIn('multiplex_padding', node)
        self.assertNotIn('multiplex_protocol', node)
        self.assertNotIn('multiplex_max_connections', node)
        outbound = next(item for item in result['rendered'] if item.get('password') == 'new')
        self.assertNotIn('multiplex', outbound)
        repeated = self.run_native(payload, original=result['after'])
        self.assertEqual(repeated['result'].returncode, 0, repeated['result'].stderr)
        self.assertEqual(repeated['after'], result['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

    def test_all_invalid_native_preserves_committed_bytes(self):
        state = self.run_native('proxies:\n' + BAD)
        self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
        self.assertEqual(state['after'], state['before'])
        self.assertEqual(state['calls'], [['changes', 'homeproxy']])

    def test_failed_creation_never_deletes_existing_section(self):
        # The hash may already name a user node; a failed create must not clean
        # it up as if it were newly allocated by this invocation.
        original = f"config config 'config'\n option main_node 'nil'\nconfig node '{NODE}'\n option label 'manual'\n"
        state = self.run_native(WS, original=original, fault=('set', 'homeproxy', NODE, 'node'))
        self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
        self.assertEqual(state['after'], original)
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in state['calls']))
        self.assertIn('node ID belongs to another source', state['result'].stderr)

    def test_complete_refresh_preserves_foreign_hash_ownership(self):
        other_group = hashlib.md5(b'https://fixture.invalid/other').hexdigest()
        for owner in (None, other_group):
            with self.subTest(owner=owner):
                original = f"config config 'config'\n option main_node '{NODE}'\n"
                original += f"config node '{NODE}'\n option label 'owned'\n option address 'owned.example'\n"
                if owner:
                    original += f" option grouphash '{owner}'\n"
                state = self.run_native(WS, original=original)
                self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
                self.assertEqual(state['after'], original)
                self.assertEqual(state['sections']['config']['main_node'], NODE)
                self.assertEqual(state['sections'][NODE]['address'], 'owned.example')
                self.assertFalse(any(call[0] in ('set', 'delete', 'commit')
                                     for call in state['calls']))
                self.assertNotIn('RELOAD', state['result'].stderr)

    def test_write_failures_abort_without_commit_or_success(self):
        cases = [
            ('update', WS, ('set', 'homeproxy', NODE, 'password'), ''),
            ('optional-delete', WS, ('delete', 'homeproxy', NODE, 'ws_path'), ''),
            ('section-delete', TCP, ('delete', 'homeproxy', 'removed'), "config node 'removed'\n option grouphash 'removed'\n"),
            ('create', GOOD, ('set', 'homeproxy', hashlib.md5((GROUP + ':good').encode()).hexdigest(), 'node'), ''),
            ('new-option', GOOD, ('set', 'homeproxy', hashlib.md5((GROUP + ':good').encode()).hexdigest(), 'password'), ''),
            ('label-helper', WS, ('set', 'homeproxy', 'manual', 'label'), "config node 'manual'\n"),
            ('urltest-helper', WS, ('delete', 'homeproxy', 'config', 'main_urltest_nodes'), ''),
            ('fallback-helper', WS, ('set', 'homeproxy', 'config', 'main_node'), ''),
            ('commit', WS, ('commit', 'homeproxy'), ''),
        ]
        for name, payload, fault, extra in cases:
            with self.subTest(fault=name):
                if name == 'urltest-helper':
                    extra = "config config 'config'\n option main_node 'nil'\n list main_urltest_nodes 'missing'\n"
                if name == 'fallback-helper':
                    extra = "config config 'config'\n option main_node 'missing'\n"
                state = self.run_native(payload, fault=fault, extra=extra)
                self.assertEqual(state['result'].returncode, 1, state['result'].stderr)
                self.assertEqual(state['after'], state['before'])
                self.assertEqual(sum(call[0] == 'commit' for call in state['calls']), int(name == 'commit'))
                self.assertNotIn('Successfully updated subscriptions.', state['result'].stderr)
                self.assertNotIn('RELOAD', state['result'].stderr)

    def test_partial_matches_replace_transport_but_keep_unmatched(self):
        extra = f"config node 'unmatched'\n option label 'unmatched'\n option grouphash '{GROUP}'\nconfig node 'manual'\n option label 'manual'\n"
        for partial in (False, True):
            with self.subTest(partial=partial):
                state = self.run_native(TCP + (BAD if partial else ''), extra=extra)
                self.assertEqual(state['result'].returncode, 3 if partial else 0, state['result'].stderr)
                self.assertNotIn('transport', state['sections'][NODE])
                self.assertNotIn('ws_path', state['sections'][NODE])
                self.assertEqual('unmatched' in state['sections'], partial)
                self.assertEqual(state['sections']['manual']['label'], 'manual')
                outbound = next(n for n in state['rendered'] if n.get('password') == 'new')
                self.assertNotIn('transport', outbound)
                self.assertIn('0 added, 1 updated', state['result'].stderr)

    def test_optional_null_removes_old_uci_and_outbound_fields(self):
        state = self.run_native(WS)
        self.assertEqual(state['result'].returncode, 0, state['result'].stderr)
        node = state['sections'][NODE]
        for key in ('ws_path', 'tls_sni', 'tls_insecure'):
            self.assertNotIn(key, node)
        self.assertEqual(node['password'], 'new')
        outbound = next(n for n in state['rendered'] if n.get('password') == 'new')
        self.assertEqual(outbound['transport']['type'], 'ws')
        self.assertNotIn('path', outbound['transport'])
        self.assertNotIn('server_name', outbound['tls'])
        self.assertNotIn('insecure', outbound['tls'])


if __name__ == '__main__':
    unittest.main()
