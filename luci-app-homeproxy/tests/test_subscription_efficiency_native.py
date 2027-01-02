"""Complete updater with native ucode UCI, privately owned confdir/savedir.

Trace wrapper delegates to the actual cursor (including null errors). Download,
validation and service calls are explicit fixtures; no core or network starts.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import test_subscription_parsing as parser_fixture
from test_subscription_efficiency import evidence

BASE = Path(__file__).resolve().parents[1] / 'root/etc/homeproxy/scripts'
URL = 'https://fixture.invalid/sub'
OTHER = 'https://fixture.invalid/other'
FAILED = 'https://fixture.invalid/failed'
EMPTY = "config homeproxy 'config'\n option main_node 'nil'\n"
NODE = dict(remarks='shared', server='proxy.example', server_port=443,
            method='aes-128-gcm', password='secret')


def section_id(url, label):
    return hashlib.md5((hashlib.md5(url.encode()).hexdigest() + ':' + label).encode()).hexdigest()


class NativeSubscriptionEfficiency(unittest.TestCase):
    def run_main(self, payloads, original=EMPTY, *, fault=(), reload_ok=True,
                 native_settings=False, fs_fault='', partial_commit=False, concurrent=False, reload_status=None,
                 updater_source=None, native_service=False, service_state=12, features=None):
        helper = (BASE / 'homeproxy.uc').read_text()
        updater = updater_source if updater_source is not None else (BASE / 'update_subscriptions.uc').read_text()
        with tempfile.TemporaryDirectory(prefix='native-sub-work-') as directory:
            root = Path(directory)
            for name in ('config', 'saved'):
                (root / name).mkdir()
            config = root / 'config/homeproxy'
            config.write_text(original)
            config.chmod(0o640)
            before_metadata = (config.stat().st_mode, config.stat().st_uid, config.stat().st_gid)
            source = "import {cursor} from 'uci';import {md5} from 'digest';import {writefile} from 'fs';\n"
            source += 'const native=cursor(%s,%s);native.load("homeproxy");\n' % (json.dumps(str(root/'config')), json.dumps(str(root/'saved')))
            source += 'const payloads=' + json.dumps(payloads) + ',fault=' + json.dumps(fault) + ',partial_commit=' + json.dumps(partial_commit) + ';\n'
            if not native_settings:
                source += 'const subscription_urls=' + json.dumps(list(payloads)) + ';\n'
            source += 'const config_path=' + json.dumps(str(config)) + ',concurrent=' + json.dumps(concurrent) + ';\n'
            source += '''let calls=[];
function invoke(op,args){
 push(calls,[op,...args]);
 let fail=length(fault)>0 && sprintf('%J',slice([op,...args],0,length(fault)))===sprintf('%J',fault);
 if(fail)return null;
 switch(op){
 case 'get':return native.get(...args);
 case 'get_first':return native.get_first(...args);
 case 'set':return native.set(...args);
 case 'delete':return native.delete(...args);
 case 'changes':return native.changes(...args);
 case 'commit':if(partial_commit){native.commit(...args);return null;}return native.commit(...args);
 }
}
let nodeScans=0;
const uci={foreach:function(...a){if(a[1]==='node')nodeScans++;return native.foreach(...a);},get:(...a)=>invoke('get',a),
get_first:(...a)=>invoke('get_first',a),set:(...a)=>invoke('set',a),
delete:(...a)=>invoke('delete',a),changes:(...a)=>invoke('changes',a),commit:(...a)=>invoke('commit',a)};
const node_cache={},node_result=[],reconcile_group={};
const update_proxy=null;
const uciconfig='homeproxy',ucinode='node',ucimain='config',ucisubscription='subscription';
function wGET(url){push(calls,['fetch',url]);if(concurrent)writefile(config_path,"config homeproxy 'config'\\n option main_node 'foreign'\\n");return payloads[url];}
function log_error(...a){warn('ERROR '+sprintf('%J',a)+'\\n');}
'''
            if native_settings:
                source += updater[updater.index('const allow_insecure'):updater.index('const mixed_port')]
            else:
                source += "const user_agent='fixture',allow_insecure='0',packet_encoding='xudp',filter_mode='disabled',filter_keywords=[];\n"
            source += helper[helper.index('export function isEmpty'):helper.index('export function strToBool')].replace('export function', 'function')
            source += parser_fixture.PREAMBLE[parser_fixture.PREAMBLE.index('function validation'):].replace('function log(...args) {}', "function log(...args){warn(join(' ',args)+'\\n');}")
            if features is not None:
                source += 'for (let tag, enabled in ' + json.dumps(features) + ') sing_features[tag] = enabled;\n'
            status = int(not reload_ok) if reload_status is None else reload_status
            if native_service:
                from test_reload import PROCD, RC, fn
                # The production helper hands off its descriptor to real
                # rc.common/procd logic. The runtime transaction itself is a
                # boundary fixture which issues a separate competing lock call.
                init = root / 'homeproxy'
                lock_path = str(config) + '.procd.lock'
                lock = fn(PROCD, 'procd_lock').replace('$IPKG_INSTROOT/var/lock/procd_${service_name}.lock', lock_path)
                init.write_text('#!/usr/bin/env -S busybox ash\n' + lock +
                                fn(RC, 'reload', '\t') + f'''
initscript="$0"
reload_service() {{
    flock -n 1000 || exit 3
    flock -n "{lock_path}" true
    printf 'COMPETING RELOAD %d\n' "$?" > "{root / 'competing'}"
    return {status}
}}
case "$1" in running) exit 1;; transaction_state) exit {service_state};; reload) reload;; *) exit 3;; esac
''')
                init.chmod(0o700)
                start = updater.index('function service_command')
                end = updater.index('function publish_subscription_changes')
                source += updater[start:end].replace("['/bin/sh',", "['busybox', 'ash',").replace('/etc/init.d/homeproxy', str(init))
            else:
                source += 'function service_command() { return 12; }\n'
                source += f'function reload_service(){{warn("RELOAD\\n");return {status};}}\n'
            source += helper[helper.index('export function decodeBase64Str'):helper.index('/* String parser end */')].replace('export function', 'function')
            source += updater[updater.index('let filter_patterns;'):updater.index('/* String helper end */')]
            if 'function commit_subscription_changes' in updater:
                from subscription_transaction_fixture import transaction_source
                transaction = transaction_source(updater, config)
                if fs_fault:
                    operation = 'rename' if fs_fault == 'restore' else 'unlink'
                    transaction = transaction.replace('subscription_fs.' + operation + '(', '(function(...a){return null;})(')
                source += transaction
            source += updater[updater.index('function has_value'):updater.index('if (!isEmpty(subscription_urls))')]
            source += '''let code=0;
try{let result=call(main);if(result===false)code=1;else if(result in [3,4,5])code=result;}catch(e){log_error(e.message,e.stacktrace);code=1;}
let sections=[],routes={};
native.foreach('homeproxy','node',(n)=>push(sections,n));
native.foreach('homeproxy','domain_route',(n)=>{routes[n['.name']]=n;});
print(sprintf('%J',{ok:code===0,calls,nodeScans,sections,routes,config:native.get_all('homeproxy','config'),node_result,reconcile_group}));
exit(code);'''
            script = root / 'main.uc'
            script.write_text(source)
            run = subprocess.run(['ucode', '-L', os.environ.get('UCODE_LIB_DIR', '/opt/test-tools/ucode/build'), str(script)],
                                 text=True, capture_output=True, timeout=20)
            self.assertTrue(run.stdout, run.stderr)
            data = json.loads(run.stdout)
            data.update(before=original, after=config.read_text(), stderr=run.stderr, returncode=run.returncode,
                        source_sha256=hashlib.sha256(source.encode()).hexdigest())
            recovery = Path(str(config) + '.subscription-recovery')
            competing = root / 'competing'
            data.update(recovery=recovery.read_text() if recovery.exists() else None,
                        before_metadata=before_metadata,
                        after_metadata=(config.stat().st_mode, config.stat().st_uid, config.stat().st_gid))
            if native_service:
                data['competing'] = competing.read_text() if competing.exists() else None
            return data

    def test_applied_backup_cleanup_failure_reports_applied_and_keeps_recovery(self):
        original = self.run_main({URL: json.dumps([NODE])})['after']
        updated = {URL: json.dumps([dict(NODE, password='new-value')])}
        state = self.run_main(updated, original, fs_fault='cleanup')
        self.assertIn("option password 'new-value'", state['after'])
        self.assertEqual(state['recovery'], original)
        self.assertEqual(state['stderr'].count('RELOAD\n'), 1)
        self.assertEqual(state['returncode'], 4, state['stderr'])

    def test_ws_early_data_preserves_other_query_fields(self):
        from urllib.parse import quote
        node_id = '11111111-1111-4111-8111-111111111111'
        path = '/ws?ed=512&token=a%2Fb'
        endpoint = '@proxy.example:443?type=ws&path=' + quote(path, safe='')
        vmess = dict(v='2', add='proxy.example', port=443, id=node_id, net='ws', path=path, ps='VM')
        payloads = {URL: '\n'.join(['trojan://secret' + endpoint + '#T', 'vless://' + node_id + endpoint + '#VL',
                                   'vmess://' + base64.b64encode(json.dumps(vmess).encode()).decode()])}
        state = self.run_main(payloads)
        self.assertEqual(state['returncode'], 0, state['stderr'])
        self.assertEqual({n['type'] for n in state['sections']}, {'trojan', 'vless', 'vmess'})
        for node in state['sections']:
            self.assertEqual(node['ws_path'], '/ws?token=a%2Fb')
            self.assertEqual(node['websocket_early_data'], '512')
            self.assertEqual(node['websocket_early_data_header'], 'Sec-WebSocket-Protocol')
        repeat = self.run_main(payloads, state['after'])
        self.assertEqual(repeat['returncode'], 0, repeat['stderr'])
        self.assertEqual(repeat['after'], state['after'])
        self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in repeat['calls']))

    def test_mihomo_separate_dash_preserves_selection_and_rejects_empty_items(self):
        for indent in ('', '  '):
            head = 'proxies:\n' + indent + '- {name: A, type: trojan, server: a.example, port: 443, password: test}\n' + indent
            state = self.run_main({URL: head + '- {name: B, type: trojan, server: b.example, port: 443, password: test}'})
            selected = next(n['.name'] for n in state['sections'] if n['label'] == 'B')
            seed = state['after'].replace("option main_node 'nil'", f"option main_node '{selected}'")
            block = '- # node B\n' + ''.join(indent + '  ' + line + '\n' for line in
                ['name: B', 'type: trojan', 'server: b.example', 'port: 443', 'password: test'])
            for tail in (block, '-', '- # incomplete', '-\n' + indent + '- {name: C}'):
                with self.subTest(indent=indent, tail=tail):
                    result = self.run_main({URL: head + tail}, seed)
                    self.assertEqual(result['after'], seed)
                    self.assertEqual(result['config']['main_node'], selected)
                    self.assertEqual(result['returncode'] == 0, tail == block)

    def test_invalid_hysteria_link_does_not_replace_existing_rates(self):
        link = 'hysteria://proxy.example:443?upmbps={}&downmbps={}#A'
        seed = self.run_main({URL: link.format(10, 20)})['after']
        for rate in ('0', '-5', 'abc', '10.5', '2147483648', '10Mbps'):
            for args in [(rate, '20'), ('10', rate)]:
                with self.subTest(args=args):
                    result = self.run_main({URL: link.format(*args)}, seed)
                    self.assertNotEqual(result['returncode'], 0)
                    self.assertEqual(result['after'], seed)

    def test_hysteria_share_link_alpn_persists_as_a_list(self):
        payloads = {URL: 'hysteria://proxy.example:443?upmbps=10&downmbps=20&alpn=h3%2Chysteria#fixture'}
        state = self.run_main(payloads)
        self.assertEqual(state['returncode'], 0, state['stderr'])
        self.assertEqual(state['sections'][0]['tls_alpn'], ['h3', 'hysteria'])
        self.assertIn("list tls_alpn 'h3'", state['after'])
        self.assertIn("list tls_alpn 'hysteria'", state['after'])
        repeated = self.run_main(payloads, state['after'])
        self.assertEqual(repeated['returncode'], 0, repeated['stderr'])
        self.assertEqual(repeated['after'], state['after'])
        self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in repeated['calls']))

        legacy = state['after'].replace("\tlist tls_alpn 'h3'\n\tlist tls_alpn 'hysteria'",
                                        "\toption tls_alpn 'h3,hysteria'")
        self.assertNotEqual(legacy, state['after'])
        renamed = payloads[URL].replace('#fixture', '#renamed')
        partial = self.run_main({URL: renamed + '\ninvalid sibling'}, legacy)
        self.assertEqual(partial['returncode'], 3, partial['stderr'])
        self.assertEqual(partial['sections'][0]['.name'], state['sections'][0]['.name'])

    def test_mihomo_tls_cannot_silently_become_plaintext(self):
        template = ('proxies:\n- {name: secure, type: %s, server: proxy.example, port: 443, '
                    'username: user, password: secret, tls: %s}\n')
        seed = self.run_main({URL: template % ('http', 'true')})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        self.assertEqual(seed['sections'][0]['tls'], '1')
        for flag in ('True', 'TRUE', '"true"', '1'):
            with self.subTest(flag=flag):
                http = self.run_main({URL: template % ('http', flag)}, seed['after'])
                self.assertEqual(http['after'], seed['after'])
                self.assertEqual(http['returncode'], 0, http['stderr'])
            with self.subTest(socks_tls=flag):
                socks = self.run_main({URL: template % ('socks5', flag)}, seed['after'])
                self.assertEqual(socks['returncode'], 1, socks['stderr'])
                self.assertEqual(socks['after'], seed['after'])
                self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in socks['calls']))

    def test_applied_or_uncertain_reload_retains_new_config_and_recovery(self):
        initial = self.run_main({URL: json.dumps([NODE])})['after']
        updated = {URL: json.dumps([dict(NODE, password='new-value')])}
        for reload, status in ((2, 4), (3, 5), (127, 5)):
            with self.subTest(reload=reload):
                state = self.run_main(updated, initial, reload_status=reload)
                self.assertEqual(state['returncode'], status, state['stderr'])
                self.assertIn("option password 'new-value'", state['after'])
                self.assertEqual(state['recovery'], initial)
                self.assertEqual(state['stderr'].count('RELOAD\n'), 1)

    def test_service_query_unknown_never_commits_and_known_inactive_never_starts(self):
        initial = self.run_main({URL: json.dumps([NODE])})['after']
        updated = {URL: json.dumps([dict(NODE, password='new-value')])}
        for state in (10, 11, 0, 1, 3, 127):
            with self.subTest(state=state):
                result = self.run_main(updated, initial, native_service=True, service_state=state)
                self.assertIsNone(result['competing'])
                self.assertIsNone(result['recovery'])
                self.assertEqual(result['returncode'], int(state not in (10, 11)), result['stderr'])
                if state not in (10, 11):
                    self.assertEqual(result['after'], initial)
                    self.assertFalse(any(call[0] == 'commit' for call in result['calls']))
                else:
                    self.assertIn("option password 'new-value'", result['after'])

    def test_rejected_reload_only_rolls_back_under_service_lock(self):
        initial = self.run_main({URL: json.dumps([NODE])})['after']
        updated = {URL: json.dumps([dict(NODE, password='new-value')])}
        for reload_status in (0, 1):
            with self.subTest(reload_status=reload_status):
                state = self.run_main(updated, initial, reload_status=reload_status, native_service=True)
                self.assertEqual(state['returncode'], reload_status, state['stderr'])
                self.assertEqual(state['competing'], 'COMPETING RELOAD 1\n', state['stderr'])
                if reload_status:
                    self.assertEqual(state['after'], initial)
                else:
                    self.assertIn("option password 'new-value'", state['after'])
                self.assertIsNone(state['recovery'])

    def test_native_scalar_and_list_urls_import_and_noop_without_enabling(self):
        complete = json.dumps([NODE])
        states = []
        for syntax in ('option', 'list'):
            with self.subTest(syntax=syntax):
                original = EMPTY + "config homeproxy 'subscription'\n %s subscription_url '%s#Display'\n" % (syntax, URL)
                state = self.run_main({URL: complete}, original, native_settings=True)
                self.assertEqual(state['returncode'], 0, state['stderr'])
                self.assertEqual(len(state['sections']), 1, state['stderr'])
                self.assertEqual(state['sections'][0]['.name'], section_id(URL, 'shared'))
                self.assertEqual(state['config']['main_node'], 'nil')
                self.assertEqual([c for c in state['calls'] if c[0] == 'fetch'], [['fetch', URL]])
                self.assertIn("%s subscription_url '%s#Display'" % (syntax, URL), state['after'])
                repeat = self.run_main({URL: complete}, state['after'], native_settings=True)
                self.assertEqual(repeat['returncode'], 0, repeat['stderr'])
                self.assertEqual(repeat['after'], state['after'])
                self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in repeat['calls']))
                self.assertIn('0 added, 0 updated, 0 removed.', repeat['stderr'])
                self.assertIn('Successfully updated subscriptions.', repeat['stderr'])
                states.append(state)
        if len(states) == 2:
            self.assertEqual(states[0]['sections'], states[1]['sections'])

    def test_incomplete_uuid_nodes_cannot_replace_selected_node(self):
        uuid = '11111111-1111-4111-8111-111111111111'
        selected = section_id(URL, 'shared')
        original = EMPTY.replace("'nil'", f"'{selected}'") + f" list main_urltest_nodes '{selected}'\n"
        vmess = dict(v='2', ps='shared', add='proxy.example', port=443, net='tcp')

        def link(**fields):
            return 'vmess://' + base64.b64encode(json.dumps(dict(vmess, **fields)).encode()).decode()

        for kind in ('vmess', 'vless', 'tuic'):
            valid = link(id=uuid) if kind == 'vmess' else f'{kind}://{uuid}@proxy.example:443#shared'
            seed = self.run_main({URL: valid}, original)
            self.assertEqual(seed['returncode'], 0, seed['stderr'])
            self.assertEqual(seed['sections'][0]['uuid'], uuid)
            self.assertEqual(seed['config']['main_node'], selected)
            invalid = [link(), link(id='  '), link(id=[uuid])] if kind == 'vmess' else [valid.replace(uuid + '@', '')]
            invalid.append(f'proxies:\n  - {{type: {kind}, name: shared, server: proxy.example, port: 443}}')
            for payload in invalid:
                with self.subTest(kind=kind, payload=payload):
                    state = self.run_main({URL: payload}, seed['after'])
                    self.assertEqual(state['after'], seed['after'])
                    self.assertEqual(state['returncode'], 1, state['stderr'])
                    self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in state['calls']))
                    self.assertNotIn('RELOAD\n', state['stderr'])

    def test_wireguard_refresh_requires_tiny_support_and_complete_endpoint(self):
        selected = section_id(URL, 'shared')
        original = EMPTY.replace("'nil'", f"'{selected}'") + f" list main_urltest_nodes '{selected}'\n"
        seed = self.run_main({URL: json.dumps([NODE])}, original)
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        wg = {'type': 'wireguard', 'name': 'shared', 'server': 'proxy.example', 'port': 51820,
              'ip': '192.0.2.2', 'ipv6': '2001:db8::2/128',
              'private-key': base64.b64encode(b'a' * 32).decode(),
              'public-key': base64.b64encode(b'b' * 32).decode()}
        both = dict(with_wireguard=True, with_gvisor=True)

        def refresh(features, entry, before=seed['after']):
            return self.run_main({URL: 'proxies:\n- ' + json.dumps(entry)}, before, features=features)

        for features, changes in [(dict(with_gvisor=True), {}), (dict(with_wireguard=True), {}),
                                  (both, {'private-key': None}), (both, {'public-key': None}),
                                  (both, {'public-key': 'broken'}), (both, {'ip': None, 'ipv6': None}),
                                  (both, {'ip': '192.0.2.2/33'}), (both, {'ipv6': '192.0.2.2'})]:
            with self.subTest(features=features, changes=changes):
                entry = {k: v for k, v in {**wg, **changes}.items() if v is not None}
                state = refresh(features, entry)
                self.assertEqual(state['returncode'], 1, state['stderr'])
                self.assertEqual(state['after'], seed['after'])
                self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in state['calls']))
                self.assertNotIn('RELOAD\n', state['stderr'])
        state = refresh(both, wg)
        self.assertEqual(state['returncode'], 0, state['stderr'])
        self.assertEqual(state['config']['main_node'], selected)
        self.assertEqual(state['sections'][0]['type'], 'wireguard')
        self.assertEqual(state['sections'][0]['wireguard_local_address'], ['192.0.2.2/32', '2001:db8::2/128'])
        repeat = refresh(both, wg, state['after'])
        self.assertEqual(repeat['returncode'], 0, repeat['stderr'])
        self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in repeat['calls']))

    def test_incomplete_shadowsocks_cannot_erase_existing_credentials(self):
        seed = self.run_main({URL: json.dumps([NODE])})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        for payload in (json.dumps([dict(NODE, password=None)]),
                        'proxies:\n  - {type: ss, name: shared, server: proxy.example, port: 443, password: secret}',
                        'ss://' + base64.b64encode(b'aes-128-gcm:').decode() + '@proxy.example:443#shared'):
            with self.subTest(payload=payload):
                result = self.run_main({URL: payload}, seed['after'])
                self.assertEqual(result['returncode'], 1, result['stderr'])
                self.assertEqual(result['after'], seed['after'])
                self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in result['calls']))
        plain = self.run_main({URL: json.dumps([dict(NODE, method='none', password=None)])})
        self.assertEqual(plain['returncode'], 0, plain['stderr'])
        self.assertEqual(plain['sections'][0]['shadowsocks_encrypt_method'], 'none')

    def test_subscription_logs_omit_private_urls(self):
        url = URL + '/private-path?token=private-query'
        for payload, code in ((json.dumps([NODE]), 0), (None, 1), ('bad response', 1)):
            with self.subTest(payload=payload):
                state = self.run_main({url: payload})
                self.assertEqual(state['returncode'], code, state['stderr'])
                self.assertIn(['fetch', url], state['calls'])
                self.assertNotIn('private-', state['stderr'])
                self.assertIn(hashlib.md5(url.encode()).hexdigest(), state['stderr'])

    def test_retained_scalar_filter_matches_equivalent_list(self):
        payload = json.dumps([dict(NODE, remarks='HK shared'),
                              dict(NODE, remarks='JP shared', server='jp.example')])
        for mode, expected in [('blacklist', 'JP shared'), ('whitelist', 'HK shared')]:
            for syntax in ('option', 'list'):
                with self.subTest(mode=mode, syntax=syntax):
                    original = EMPTY + ("config homeproxy 'subscription'\n option subscription_url '%s'\n"
                                        " option filter_nodes '%s'\n %s filter_keywords '^HK'\n"
                                        % (URL, mode, syntax))
                    source = (BASE / 'update_subscriptions.uc').read_text()
                    traced = source.replace('const confHash = md5(', 'warn("HASH\\n"); const confHash = md5(')
                    state = self.run_main({URL: payload}, original, native_settings=True, updater_source=traced)
                    self.assertEqual(state['stderr'].count('HASH\n'), 1, 'only hash the accepted node')
                    self.assertEqual(state['returncode'], 0, state['stderr'])
                    self.assertEqual([n['label'] for n in state['sections']], [expected])
                    self.assertIn("%s filter_keywords '^HK'" % syntax, state['after'])

    def test_full_main_avoids_discarded_map_arrays_with_equal_results(self):
        source = (BASE / 'update_subscriptions.uc').read_text()
        # Restore only the former side-effect maps as the semantic oracle.
        # The rest of main and all transaction code remains identical.
        start = source.index('for (let i, node in nodes) {', source.index('function main() {'))
        end = source.index('} catch(e)', start)
        before = source[:start] + "map(nodes, (_, i) => nodes[i].nodetype = 'sip008');" + source[end:]
        start = before.find('\n\tfor (let node in node_result) {', before.index('\tlet added ='))
        if start >= 0:
            end = before.index('\n\treconcileUrltestNodes', start)
            old = '''
	map(node_result, (node) => {
		if (existing_ids[node.__section_id])
			return null;

		const nameHash = node.__section_id;
		writer.set(uciconfig, nameHash, 'node');
		map(keys(node), (v) => {
			if (!match(v, /^__/) && node[v] !== null)
				writer.set(uciconfig, nameHash, v, node[v]);
		});

		added++;
		log(sprintf('Adding node: %s.', node.label));
	});

'''
            before = before[:start] + old + before[end:]

        def counted(script):
            start = script.index('function main() {')
            end = script.index('if (!isEmpty(subscription_urls))', start)
            body = script[start:end].replace('map(', 'countedMap(')
            body = body.replace('function main() {', '''function main() {
 function countedMap(items, callback) {
  warn('DISCARDED_MAP ' + length(items) + '\\n');
  return map(items, callback);
 }
''', 1)
            return script[:start] + body + script[end:]

        def run(script, payloads, original=EMPTY):
            result = self.run_main(payloads, original, updater_source=counted(script))
            sizes = [int(line.split()[1]) for line in result['stderr'].splitlines()
                     if line.startswith('DISCARDED_MAP ')]
            result['stderr'] = '\n'.join(line for line in result['stderr'].splitlines()
                                         if not line.startswith('DISCARDED_MAP ')) + '\n'
            result.pop('source_sha256')
            return result, sizes

        payloads = {URL: json.dumps([dict(NODE, remarks='n' + str(i), server='p' + str(i) + '.example')
                                    for i in range(64)])}
        first_before, counts = run(before, payloads)
        first_after, current = run(source, payloads)
        self.assertEqual(first_before, first_after)
        self.assertEqual((len(counts), sum(counts)), (66, 896))
        self.assertEqual(current, [], 'full main must not allocate discarded map results')
        records = [dict(scenario='first-complete-64', equivalent_complete_fixture_result=True,
                        discarded_arrays_before=len(counts), discarded_slots_before=sum(counts),
                        discarded_arrays_after=len(current), returncode=first_after['returncode'])]
        for failed in (False, True):
            with self.subTest(failed_sibling=failed):
                request = dict(payloads, **{FAILED: None}) if failed else payloads
                old, counts = run(before, request, first_before['after'])
                new, current = run(source, request, first_after['after'])
                self.assertEqual(old, new)
                self.assertEqual((len(counts), sum(counts)), (2, 128))
                self.assertEqual(current, [])
                self.assertEqual(new['returncode'], 1 if failed else 0)
                self.assertFalse(any(call[0] in ('set', 'delete', 'commit') for call in new['calls']))
                records.append(dict(scenario='failed-sibling-nochange' if failed else 'no-write-repeat-64',
                                    equivalent_complete_fixture_result=True,
                                    discarded_arrays_before=len(counts), discarded_slots_before=sum(counts),
                                    discarded_arrays_after=len(current), returncode=new['returncode']))
        evidence('full-main-maps', records)

    def test_native_url_list_keeps_order_and_deduplicates_fetches(self):
        original = EMPTY + "config homeproxy 'subscription'\n" + ''.join(
            " list subscription_url '%s'\n" % url for url in (OTHER + '#Other', URL, OTHER + '#Duplicate'))
        state = self.run_main({URL: json.dumps([NODE]), OTHER: json.dumps([NODE])},
                              original, native_settings=True)
        self.assertEqual(state['returncode'], 0, state['stderr'])
        self.assertEqual([c for c in state['calls'] if c[0] == 'fetch'], [['fetch', OTHER], ['fetch', URL]])
        self.assertEqual(len(state['sections']), 2)
        self.assertEqual(state['config']['main_node'], 'nil')

    def test_native_mixed_groups_same_connections_and_names_no_write_repeat(self):
        complete = json.dumps([NODE])
        seed = self.run_main({URL: complete, OTHER: complete, FAILED: complete})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        original = seed['after'].replace("option main_node 'nil'", "option main_node 'urltest'\n list main_urltest_nodes '%s'\n list main_urltest_nodes '%s'" % (section_id(OTHER, 'shared'), section_id(FAILED, 'shared')))
        renamed = dict(NODE, remarks='renamed')
        invalid = dict(NODE, remarks='bad', server_port=0)
        results = [seed]
        for reverse in (False, True):
            payloads = {URL: complete, OTHER: json.dumps([renamed, invalid]), FAILED: None}
            if reverse:
                payloads = dict(reversed(list(payloads.items())))
            state = self.run_main(payloads, original)
            self.assertEqual(state['returncode'], 3, state['stderr'])
            self.assertNotIn('Successfully updated subscriptions.', state['stderr'])
            self.assertIn('Failed to fully update subscriptions: 2 subscription(s) failed.', state['stderr'])
            nodes = {n['.name']: n for n in state['sections']}
            self.assertEqual(set(nodes), {section_id(url, 'shared') for url in (URL, OTHER, FAILED)})
            self.assertEqual(nodes[section_id(OTHER, 'shared')]['subscription_source_label'], 'renamed')
            self.assertEqual(nodes[section_id(FAILED, 'shared')]['password'], 'secret')
            self.assertEqual(state['config']['main_node'], 'urltest')
            self.assertEqual(state['config']['main_urltest_nodes'], [section_id(OTHER, 'shared'), section_id(FAILED, 'shared')])
            repeat = self.run_main(payloads, state['after'])
            self.assertEqual(repeat['returncode'], 1, repeat['stderr'])
            self.assertNotIn('Successfully updated subscriptions.', repeat['stderr'])
            self.assertIn('Failed to fully update subscriptions: 2 subscription(s) failed.', repeat['stderr'])
            self.assertEqual(repeat['after'], state['after'])
            self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in repeat['calls']))
            self.assertIn('0 added, 0 updated, 0 removed.', repeat['stderr'])
            self.assertEqual([state['nodeScans'], repeat['nodeScans']], [1, 1])
            results.extend([state, repeat])
        evidence('native-mixed', results)

    def test_sip008_invalid_sibling_keeps_known_updates_in_both_orders(self):
        other = dict(NODE, remarks='other', server='other.example')
        seed = self.run_main({URL: json.dumps([NODE, other])})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        changed = dict(NODE, password='updated')
        for invalid in ({}, None, '  ', dict(NODE, method=None)):
            for rows in ([invalid, changed], [changed, invalid]):
                with self.subTest(rows=rows):
                    body = json.dumps({'servers': rows})
                    state = self.run_main({URL: body}, seed['after'])
                    self.assertEqual(state['returncode'], 3, state['stderr'])
                    nodes = {n['.name']: n['password'] for n in state['sections']}
                    self.assertEqual(nodes, {section_id(URL, 'shared'): 'updated',
                                             section_id(URL, 'other'): 'secret'})
                    repeat = self.run_main({URL: body}, state['after'])
                    self.assertEqual(repeat['returncode'], 1, repeat['stderr'])
                    self.assertEqual(repeat['after'], state['after'])
                    self.assertNotIn('RELOAD', repeat['stderr'])

    def test_native_mixed_failures_preserve_failed_group_and_commit_valid_group(self):
        complete = json.dumps([NODE])
        seed = self.run_main({URL: complete, FAILED: complete})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        for failed_payload in (None, 'not a subscription', '"not a node list"', '42', '{}', 'null',
                               base64.b64encode(b' \r\n\t\n').decode(), json.dumps(['', '  ']),
                               json.dumps([dict(NODE, server_port=0)])):
            for reverse in (False, True):
                with self.subTest(payload=failed_payload, reverse=reverse):
                    payloads = {URL: json.dumps([dict(NODE, password='changed')]), FAILED: failed_payload}
                    if reverse:
                        payloads = dict(reversed(list(payloads.items())))
                    state = self.run_main(payloads, seed['after'])
                    nodes = {n['.name']: n for n in state['sections']}
                    self.assertEqual(nodes[section_id(URL, 'shared')]['password'], 'changed')
                    self.assertEqual(nodes[section_id(FAILED, 'shared')],
                                     next(n for n in seed['sections'] if n['.name'] == section_id(FAILED, 'shared')))
                    self.assertIn('RELOAD', state['stderr'])
                    self.assertEqual(state['returncode'], 3, state['stderr'])
                    self.assertIn('Partial subscription update applied; returning partial-failure status 3.', state['stderr'])
                    self.assertIn('Failed to fully update subscriptions: 1 subscription(s) failed.', state['stderr'])
                    self.assertNotIn('Successfully updated subscriptions.', state['stderr'])

    def test_concurrent_committed_update_before_commit_is_not_overwritten(self):
        seed = self.run_main({URL: json.dumps([NODE])})
        state = self.run_main({URL: json.dumps([dict(NODE, password='changed')])}, seed['after'], concurrent=True)
        self.assertEqual(state['returncode'], 1)
        self.assertIn("option main_node 'foreign'", state['after'])
        self.assertNotIn('RELOAD', state['stderr'])
        self.assertIsNone(state['recovery'])

    def test_partial_commit_failure_restores_before_bytes_without_reload(self):
        seed = self.run_main({URL: json.dumps([NODE])})
        state = self.run_main({URL: json.dumps([dict(NODE, password='changed')])}, seed['after'], partial_commit=True)
        self.assertEqual(state['returncode'], 1)
        self.assertEqual(state['after'], seed['after'])
        self.assertIsNone(state['recovery'])
        self.assertNotIn('RELOAD', state['stderr'])

    def test_reload_restoration_and_cleanup_failure_keep_recovery(self):
        seed = self.run_main({URL: json.dumps([NODE])})
        for fault in ('restore', 'cleanup'):
            state = self.run_main({URL: json.dumps([dict(NODE, password='changed')])}, seed['after'], reload_ok=False, fs_fault=fault)
            self.assertEqual(state['returncode'], 1)
            self.assertEqual(state['recovery'], seed['after'])
            self.assertNotIn('Successfully updated subscriptions.', state['stderr'])
            if fault == 'cleanup': self.assertEqual(state['after'], seed['after'])
            else: self.assertNotEqual(state['after'], seed['after'])

    def test_native_reload_rollback_cleans_verified_backup_and_preserves_metadata(self):
        seed = self.run_main({URL: json.dumps([NODE])})
        state = self.run_main({URL: json.dumps([dict(NODE, password='changed')])}, seed['after'], reload_ok=False)
        self.assertEqual(state['after'], seed['after'])
        self.assertIsNone(state['recovery'])
        self.assertEqual(state['after_metadata'], state['before_metadata'])

    def test_native_partial_exit_three_requires_committed_changes_and_reload_success(self):
        complete = json.dumps([NODE])
        seed = self.run_main({URL: complete, FAILED: complete})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        for payloads, reload_ok in (({URL: complete, FAILED: None}, True),
                                   ({URL: None, FAILED: None}, True),
                                   ({URL: json.dumps([dict(NODE, password='changed')]), FAILED: None}, False)):
            with self.subTest(payloads=payloads, reload_ok=reload_ok):
                state = self.run_main(payloads, seed['after'], reload_ok=reload_ok)
                self.assertEqual(state['returncode'], 1, state['stderr'])
                self.assertNotIn('Successfully updated subscriptions.', state['stderr'])
                if reload_ok:
                    self.assertEqual(state['after'], seed['after'])
                    self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in state['calls']))

    def test_capability_unknown_aborts_before_main_and_no_urls_never_probe(self):
        updater = (BASE / 'update_subscriptions.uc').read_text()
        tail = updater[updater.index('if (!isEmpty(subscription_urls))'):]
        for urls, capabilities, code, events in (
                ([], {}, 0, ''), ([URL], None, 1, 'probe\n'),
                ([URL], {}, 1, 'probe\n'), ([URL], {'version': ''}, 1, 'probe\n'),
                ([URL], {'version': '1.14.8'}, 0, 'probe\nmain\n'),
                ([URL], {'version': '1.14.8', 'with_utls': True}, 0, 'probe\nmain\n')):
            with self.subTest(urls=urls, capabilities=capabilities):
                code_source = ('let sing_features; const subscription_urls=' + json.dumps(urls) + ';'
                               'function isEmpty(v){return !length(v);}'
                               'function log_error(prefix,e){warn(e.message);}'
                               'function flush_log(){}'
                               'function main(){print("main\\n");}'
                               'function connect(){print("probe\\n");'
                               'return {call:()=>json(' + json.dumps(json.dumps(capabilities)) + ')};}\n')
                run = subprocess.run(['ucode', '-e', code_source + tail], capture_output=True,
                                     text=True, timeout=5)
                self.assertEqual(run.returncode, code, run.stderr)
                self.assertEqual(run.stdout, events)
                if code:
                    self.assertIn('capabilities are unknown', run.stderr)

    def test_production_entrypoint_preserves_partial_failure_exit(self):
        updater = (BASE / 'update_subscriptions.uc').read_text()
        tail = updater[updater.index('if (!isEmpty(subscription_urls))'):]
        for body, expected in (('return 3;', 3), ('return 4;', 4), ('return false;', 1), ('return;', 0),
                               ('die("fixture failure");', 1)):
            with self.subTest(body=body), tempfile.TemporaryDirectory(prefix='sub-entry-') as directory:
                script = Path(directory) / 'entry.uc'
                script.write_text('let sing_features; function connect(){return {call:()=>({version:"1.14.8"})};}'
                                  'const subscription_urls=["fixture"];'
                                  'function isEmpty(v){return !length(v);}'
                                  'function log_error(...args){}'
                                  'function flush_log(){}'
                                  'function main(){' + body + '}\n' + tail)
                run = subprocess.run(['ucode', str(script)], capture_output=True, text=True, timeout=10)
                self.assertEqual(run.returncode, expected, run.stderr)

    def test_native_atomic_reject_write_fault_and_reload_output(self):
        complete = json.dumps([NODE])
        seed = self.run_main({URL: complete, OTHER: complete})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        original = seed['after'].replace("option main_node 'nil'", "option main_node '%s'\n list main_urltest_nodes '%s'" % (section_id(URL, 'shared'), section_id(URL, 'shared')))
        changed = dict(NODE, password='changed')
        unknown = dict(NODE, remarks='unknown', server='new.example')
        invalid = dict(NODE, remarks='bad', server_port=0)
        results = [seed]
        for reverse in (False, True):
            payloads = {URL: json.dumps([changed, unknown, invalid]), OTHER: json.dumps([changed])}
            if reverse:
                payloads = dict(reversed(list(payloads.items())))
            state = self.run_main(payloads, original)
            self.assertEqual(state['returncode'], 1)
            self.assertEqual(state['after'], original)
            self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in state['calls']))
            self.assertNotIn('RELOAD', state['stderr'])
            self.assertNotIn('Successfully updated subscriptions.', state['stderr'])
            results.append(state)
        for fault in [('set', 'homeproxy', section_id(URL, 'shared'), 'password'), ('commit', 'homeproxy')]:
            state = self.run_main({URL: json.dumps([changed]), OTHER: complete}, original, fault=fault)
            self.assertEqual(state['returncode'], 1)
            self.assertEqual(state['after'], original)
            self.assertNotIn('RELOAD', state['stderr'])
            self.assertNotIn('Successfully updated subscriptions.', state['stderr'])
            results.append(state)
        # Reload failure must restore the exact committed bytes as well as the
        # old runtime (the init transaction owns runtime recovery).
        state = self.run_main({URL: json.dumps([changed]), OTHER: complete}, original, reload_ok=False)
        self.assertEqual(state['returncode'], 1)
        self.assertEqual(state['after'], original)
        self.assertIn('RELOAD', state['stderr'])
        self.assertNotIn('Successfully updated subscriptions.', state['stderr'])
        results.append(state)
        evidence('native-failures', results)

    def test_same_label_reorder_keeps_node_ids_and_references(self):
        a = dict(NODE, remarks='North', server='a.example')
        b = dict(NODE, remarks='North', server='b.example')
        feed = lambda *rows: {URL: json.dumps(rows)}
        seed = self.run_main(feed(a, b))
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        ids = {n['address']: n['.name'] for n in seed['sections']}
        self.assertEqual(set(ids), {'a.example', 'b.example'})
        selected = seed['after'].replace("option main_node 'nil'", "option main_node '%s'\n list main_urltest_nodes '%s'\n list main_urltest_nodes '%s'" % (ids['a.example'], ids['b.example'], ids['a.example']))
        for order in ((b, a), (a, b)):
            state = self.run_main(feed(*order), selected)
            self.assertEqual(state['returncode'], 0, state['stderr'])
            self.assertEqual({n['address']: n['.name'] for n in state['sections']}, ids)
            self.assertEqual(state['config']['main_node'], ids['a.example'])
            self.assertEqual(state['config']['main_urltest_nodes'], [ids['b.example'], ids['a.example']])
            self.assertEqual(state['after'], selected)
            self.assertFalse(any(c[0] in ('set', 'delete', 'commit') for c in state['calls']))

    def test_literal_label_keeps_separate_identity_from_duplicate_suffix(self):
        a = dict(NODE, remarks='North', server='a.example')
        b = dict(NODE, remarks='North', server='b.example')
        c = dict(NODE, remarks='North:2', server='c.example')
        feed = lambda *rows: {URL: json.dumps(rows)}
        seed = self.run_main(feed(a, b, c))
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        ids = {n['address']: n['.name'] for n in seed['sections']}
        self.assertEqual(set(ids), {'a.example', 'b.example', 'c.example'})
        self.assertEqual(ids['c.example'], section_id(URL, 'North:2'))
        # An older installation may have used the literal label's canonical
        # hash for occurrence two. Its raw source metadata owns that ID.
        legacy_first = section_id(URL, 'North')
        legacy_second = section_id(URL, 'North:2')
        group = hashlib.md5(URL.encode()).hexdigest()
        old = [n for n in seed['sections'] if n['address'] in ('a.example', 'b.example')]
        legacy = EMPTY.replace("'nil'", "'%s'\n list main_urltest_nodes '%s'" % (legacy_second, legacy_first))
        legacy += "config node 'manual'\n option label 'North'\n"
        for node in old:
            section = legacy_first if node['address'] == 'a.example' else legacy_second
            # A manual node took the first display name on the old system.
            node['label'] = 'North (2)' if section == legacy_first else 'North (3)'
            legacy += "config node '%s'\n" % section
            legacy += ''.join(" option %s '%s'\n" % (k, v) for k, v in node.items() if not k.startswith('.'))
            self.assertEqual(node['grouphash'], group)
        for snapshot in (legacy, ''.join(line for line in legacy.splitlines(keepends=True)
                                          if ' subscription_source_label ' not in line)):
            state = self.run_main(feed(c, b, a), snapshot)
            self.assertEqual(state['returncode'], 0, state['stderr'])
            ids = {n['address']: n['.name'] for n in state['sections'] if n.get('grouphash') == group}
            self.assertEqual(set(ids), {'a.example', 'b.example', 'c.example'})
            self.assertEqual(ids['a.example'], legacy_first)
            self.assertEqual(ids['b.example'], legacy_second)
            self.assertEqual(state['config']['main_node'], legacy_second)
            self.assertEqual(state['config']['main_urltest_nodes'], [legacy_first])
        # An incomplete snapshot with just one of the identically named
        # connections must match the right ID and leave the others untouched.
        partial = self.run_main(feed(b, dict(c, server_port=0)), state['after'])
        self.assertEqual(partial['returncode'], 1, partial['stderr'])
        self.assertEqual(partial['after'], state['after'])
        self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in partial['calls']))
        unknown = self.run_main(feed(dict(b, server='new.example'), dict(c, server_port=0)), state['after'])
        self.assertEqual(unknown['returncode'], 1, unknown['stderr'])
        self.assertIn('incomplete response contains unmatched nodes', unknown['stderr'])
        self.assertEqual(unknown['after'], state['after'])
        self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in unknown['calls']))
        repeat = self.run_main(feed(a, b, c), state['after'])
        self.assertEqual(repeat['returncode'], 0, repeat['stderr'])
        self.assertEqual(repeat['after'], state['after'])
        self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in repeat['calls']))

    def test_raw_link_list_preserves_partial_response_rules(self):
        a = 'trojan://secret@a.example:443#A%20node'
        b = 'trojan://secret@b.example:443#B node'
        raw = '  ' + a + '\r\n\r\n' + b + '\r\n'
        seed = self.run_main({URL: raw})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        self.assertEqual({n['label']: n['address'] for n in seed['sections']},
                         {'A node': 'a.example', 'B node': 'b.example'})
        invalid = 'http\nnot a share link\n'
        first = self.run_main({URL: invalid + raw})
        self.assertEqual(first['returncode'], 1, first['stderr'])
        self.assertEqual(first['after'], EMPTY)
        self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in first['calls']))
        changed = a.replace('secret', 'changed') + '\n' + invalid
        partial = self.run_main({URL: changed}, seed['after'])
        self.assertEqual(partial['returncode'], 3, partial['stderr'])
        self.assertEqual({n['address']: n['password'] for n in partial['sections']},
                         {'a.example': 'changed', 'b.example': 'secret'})
        repeat = self.run_main({URL: changed}, partial['after'])
        self.assertEqual(repeat['returncode'], 1, repeat['stderr'])
        self.assertEqual(repeat['after'], partial['after'])
        self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in repeat['calls']))

    def test_same_label_with_equivalent_sip008_forms_is_a_noop_on_repeat(self):
        rows = [NODE, dict(NODE, server_port='443')]
        seed = self.run_main({URL: json.dumps(rows)})
        self.assertEqual(seed['returncode'], 0, seed['stderr'])
        self.assertEqual([n['.name'] for n in seed['sections']], [section_id(URL, 'shared')])
        repeat = self.run_main({URL: json.dumps(rows[::-1])}, seed['after'])
        self.assertEqual(repeat['returncode'], 0, repeat['stderr'])
        self.assertEqual(repeat['after'], seed['after'])
        self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in repeat['calls']))

    def test_retained_equivalent_ids_keep_main_urltest_and_diversion(self):
        primary, alias, peer = (section_id(URL, label) for label in ('shared', 'shared:2', 'shared:3'))
        group = hashlib.md5(URL.encode()).hexdigest()
        rows = [NODE, dict(NODE, server_port='443'), dict(NODE, server='peer.example')]
        # The old updater could persist both port spellings under separate IDs.
        # Native libuci stores both ports as strings. Put an unrelated manual
        # node first so falling back to it cannot mask a lost selection.
        retained = "config node 'manual'\n option label 'Manual'\n"
        for sid, label, endpoint in ((alias, 'shared (2)', 'proxy.example'),
                                     (primary, 'shared', 'proxy.example'),
                                     (peer, 'shared (3)', 'peer.example')):
            retained += f"""config node '{sid}'
 option label '{label}'
 option grouphash '{group}'
 option type 'shadowsocks'
 option address '{endpoint}'
 option port '443'
 option shadowsocks_encrypt_method 'aes-128-gcm'
 option password 'secret'
"""
        retained += f"""config domain_route 'fixed'
 option enabled '0'
 option node '{alias}'
config domain_route 'probe'
 option node 'urltest'
 option urltest_nodes '{alias}'
"""
        def snapshot(main):
            return f"""config homeproxy 'config'
 option main_node '{main}'
 list main_urltest_nodes '{alias}'
 list main_urltest_nodes '{peer}'
 list main_urltest_nodes '{primary}'
""" + retained
        for main, order in ((alias, rows), ('urltest', rows[::-1])):
            with self.subTest(main=main):
                original = snapshot(main)
                state = self.run_main({URL: json.dumps(order)}, original)
                self.assertEqual(state['returncode'], 0, state['stderr'])
                self.assertEqual(state['config']['main_node'], primary if main == alias else main, state['stderr'])
                self.assertEqual(state['config']['main_urltest_nodes'], [primary, peer], state['stderr'])
                self.assertEqual(state['routes']['fixed']['node'], primary)
                self.assertEqual(state['routes']['fixed']['enabled'], '0')
                self.assertEqual(state['routes']['probe']['node'], 'urltest')
                self.assertEqual(state['routes']['probe']['urltest_nodes'], primary)
                self.assertEqual({n['.name']: (n.get('address'), n.get('port')) for n in state['sections']},
                                 {'manual': (None, None), primary: ('proxy.example', '443'),
                                  peer: ('peer.example', '443')})
                for repeated in (order, order[::-1]):
                    repeat = self.run_main({URL: json.dumps(repeated)}, state['after'])
                    self.assertEqual(repeat['returncode'], 0, repeat['stderr'])
                    self.assertEqual(repeat['after'], state['after'])
                    self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in repeat['calls']))
                    self.assertNotIn('RELOAD', repeat['stderr'])

                # Incomplete feeds must not authorize collapsing old IDs.
                partial = self.run_main({URL: json.dumps(rows + [dict(NODE, server_port=0)])}, original)
                self.assertEqual(partial['returncode'], 1, partial['stderr'])
                self.assertIn('incomplete response contains unmatched nodes', partial['stderr'])
                self.assertEqual(partial['after'], original)
                self.assertFalse(any(x[0] in ('set', 'delete', 'commit') for x in partial['calls']))

        request, original = {URL: json.dumps(rows)}, snapshot(alias)
        refused = self.run_main(request, original, fault=('set', 'homeproxy', 'fixed', 'node'))
        self.assertEqual(refused['returncode'], 1, refused['stderr'])
        self.assertIn('failed to set subscription UCI value', refused['stderr'])
        self.assertEqual(refused['after'], original)
        self.assertFalse(any(x[0] == 'commit' for x in refused['calls']))
        self.assertNotIn('RELOAD', refused['stderr'])
        rolled_back = self.run_main(request, original, reload_ok=False)
        self.assertEqual(rolled_back['returncode'], 1, rolled_back['stderr'])
        self.assertIn('RELOAD', rolled_back['stderr'])
        self.assertEqual(rolled_back['after'], original)
        self.assertIsNone(rolled_back['recovery'])

    def test_native_formats_and_main_fallback(self):
        yaml = 'proxies:\n  - {name: shared, type: ss, server: proxy.example, port: 443, cipher: aes-128-gcm, password: secret}\n'
        link = 'ss://' + base64.b64encode(b'aes-128-gcm:secret').decode() + '@proxy.example:443#shared'
        results = []
        for payload in (json.dumps([NODE]), json.dumps({'servers': [NODE]}), yaml,
                        base64.b64encode(yaml.encode()).decode(), base64.b64encode(link.encode()).decode()):
            state = self.run_main({URL: payload}, EMPTY.replace("'nil'", "'missing'"))
            self.assertEqual(state['returncode'], 0, state['stderr'])
            self.assertEqual(state['config']['main_node'], section_id(URL, 'shared'))
            self.assertIn('Main node missing is unavailable; switching to node', state['stderr'])
            self.assertEqual(len(state['sections']), 1)
            self.assertEqual(state['sections'][0]['password'], 'secret')
            results.append(state)
        evidence('native-formats', results)


if __name__ == '__main__':
    unittest.main()
