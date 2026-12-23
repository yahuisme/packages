import base64, json, subprocess, tempfile, unittest
from pathlib import Path
BASE = Path(__file__).resolve().parents[1] / 'root/etc/homeproxy/scripts'
PREAMBLE = "\nfunction isEmpty(v) { return v === null || v === '' || (type(v) in ['object', 'array'] && length(v) === 0); }\nfunction validation(t,v) { if (t === 'port') return int(v)>0 && int(v)<65536; if(t==='ip6addr') return false; return !!v; }\nfunction urldecode(v) { return type(v)==='string' ? replace(v, /%([0-9a-fA-F]{2})/g, (_, x)=>chr(int(x,16))) : null; }\nfunction urldecode_params(v) { let o={}; for(let p in split(v,'&')) { let kv=split(p,'=',2); o[urldecode(kv[0])]=urldecode(kv[1]); } return o; }\nconst sing_features={version:'1.14.8',with_quic:true,with_utls:true};\nfunction log(...args) {}\nfunction log_missing_quic(...args) {}\nfunction parseECHConfig(v) { return {}; }\n"
PREAMBLE += 'function flush_log() {}\n'

_helper = (BASE / 'homeproxy.uc').read_text()
PREAMBLE += _helper[_helper.index('export function hysteriaMbps'): _helper.index('export function renderHysteriaRates')].replace('export ', '')

class SubscriptionParsing(unittest.TestCase):
    def test_hysteria_share_link_alpn_uses_uci_list(self):
        for query, expected in [('', None), ('&alpn=h3', ['h3']),
                                ('&alpn=h3%2Chysteria', ['h3', 'hysteria'])]:
            with self.subTest(query=query):
                link = 'hysteria://example.com:443?upmbps=10&downmbps=20' + query
                self.assertEqual(self.parse('parse_uri(' + json.dumps(link) + ')')['tls_alpn'], expected)

    def test_repeated_endpoints_reuse_native_validation_calls(self):
        helper = (BASE / 'homeproxy.uc').read_text()
        source = (BASE / 'update_subscriptions.uc').read_text()
        parser = helper[helper.index('export function decodeBase64Str'):
                        helper.index('/* String parser end */')].replace('export function', 'function')
        functions = source[source.index('function has_value'):source.index('function main()')]
        preamble = PREAMBLE.replace('function validation(t,v) {',
            "let calls=0;\nfunction validation(t,v) { calls++; if (t === 'ip4addr') return false;")
        invocation = '''
const nodes = [];
for (let i = 0; i < 1000; i++)
    push(nodes, parse_uri('trojan://secret@node.example:443#Node' + i));
print(sprintf('%J', { calls, valid: length(filter(nodes, (node) => node?.port === '443')) }));
'''
        result = subprocess.run(['ucode', '-e', preamble + parser + functions + invocation],
                                text=True, capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(result.stdout), {'calls': 5, 'valid': 1000})

    def test_import_aliases_and_single_hopping_ports(self):
        for query, expected in [('fingerprint=firefox', 'firefox'), ('fp=&fingerprint=firefox', 'firefox'),
                                ('fp=safari&fingerprint=firefox', 'safari'), ('fp=none&fingerprint=firefox', None),
                                ('sni=example.com', 'chrome')]:
            link = 'anytls://secret@example.com:443?' + query
            for utls in (True, False):
                node = self.parse('parse_uri(' + json.dumps(link) + ')', with_utls=utls)
                self.assertEqual(node['tls_utls'], expected if utls else None)
        for scheme in ('hysteria', 'hysteria2', 'hy2'):
            link = scheme + '://secret@example.com:443?upmbps=10&downmbps=20&mport='
            for value in ('443', '443:443', '443-443', '443,8443-8444'):
                node = self.parse('parse_uri(' + json.dumps(link + value) + ')')
                self.assertEqual(node['hysteria_hopping_port'],
                                 ['443:443', '8443:8444'] if ',' in value else ['443:443'])
            for value in ('0', '0:0', '65536', '8444:8443'):
                self.assertIsNone(self.parse('parse_uri(' + json.dumps(link + value) + ')'), value)
        self.assertEqual(self.parse('normalize_mihomo_ports([443, "8443-8444"])'), ['443:443', '8443:8444'])

    def test_vmess_tls_verification_flags(self):
        node_id = '11111111-1111-4111-8111-111111111111'
        for active, flags, expected in (
            (True, {'allowInsecure': ' YES ', 'insecure': False}, '1'),
            (True, {'allowInsecure': 'false', 'insecure': True}, '0'),
            (True, {'allowInsecure': 'invalid', 'insecure': 1}, '1'),
            (True, {}, '0'),
            (False, {'allowInsecure': True}, '0'),
        ):
            with self.subTest(active=active, flags=flags):
                share = dict(v='2', add='example.com', port=443, id=node_id, aid=0,
                             net='tcp', tls='tls' if active else '', **flags)
                link = 'vmess://' + base64.b64encode(json.dumps(share).encode()).decode()
                result = self.parse('parse_uri(' + json.dumps(link) + ')')
                self.assertEqual(result['tls_insecure'], expected)
                self.assertEqual((result['port'], result['vmess_alterid']), ('443', '0'))
        for active, primary, alias, expected in (
            (True, 'true', False, '1'), (True, False, True, '0'),
            (True, 'invalid', True, '1'), (False, True, True, '0'),
        ):
            with self.subTest(active=active, primary=primary, alias=alias):
                proxy = {'nodetype': 'mihomo', 'type': 'vmess', 'name': 'fixture',
                         'server': 'example.com', 'port': 443, 'uuid': node_id, 'cipher': 'auto',
                         'tls': active, 'skip-cert-verify': primary, 'insecure': alias}
                result = self.parse('parse_uri(' + json.dumps(proxy) + ')')
                self.assertEqual(result['tls_insecure'], expected)

    def test_quic_transport_requires_core_support(self):
        for node in ['trojan://fixture@example.com:443?type=quic',
                     {'nodetype': 'mihomo', 'type': 'trojan', 'server': 'example.com',
                      'port': 443, 'network': 'quic', 'password': 'fixture'}]:
            expression = 'parse_uri(' + json.dumps(node) + ')'
            with self.subTest(node=node):
                self.assertIsNone(self.parse(expression, with_quic=False))
                self.assertEqual(self.parse(expression)['transport'], 'quic')

    def parse(self, expression, production_ech=False, with_utls=True, with_quic=True):
        h=(BASE/'homeproxy.uc').read_text(); s=(BASE/'update_subscriptions.uc').read_text()
        preamble = PREAMBLE.replace('with_utls:true', 'with_utls:' + str(with_utls).lower())
        preamble = preamble.replace('with_quic:true', 'with_quic:' + str(with_quic).lower())
        ech = ''
        if production_ech:
            ech = h[h.index('export function parseECHConfig'):h.index('export function addECHDNS')].replace('export function', 'function')
            preamble = preamble.replace('function parseECHConfig(v) { return {}; }', '')
        source=preamble+h[h.index('export function decodeBase64Str'):h.index('/* String parser end */')].replace('export function','function')+'\n'+ech+s[s.index('function has_value'):s.index('function main()')]
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'test.uc'; p.write_text(source+'\nprint(sprintf("%J", '+expression+'));')
            r=subprocess.run(['ucode',str(p)],capture_output=True,text=True)
            self.assertEqual(r.returncode,0,r.stderr)
            return json.loads(r.stdout)
    def test_nested_ech_dns_url_preserves_query(self):
        from urllib.parse import quote, unquote
        for scheme, credential in [('trojan', 'secret'), ('vless', '11111111-1111-4111-8111-111111111111')]:
            for server in ('udp://resolver.example:5353', 'https://resolver.example/dns-query?token=a%2Fb'):
                for value in (server, quote(server, safe='')):
                    with self.subTest(scheme=scheme, value=value):
                        link = f'{scheme}://{credential}@example.com:443?security=tls&ech={value}'
                        result = self.parse('parse_uri(' + json.dumps(link) + ')', production_ech=True)
                        self.assertEqual(result['tls_ech_query_server'], unquote(server) if value == server else server)

    def test_encoded_password(self):
        self.assertEqual(self.parse("parse_uri('trojan://p%40ss@example.com:443')")['password'],'p@ss')
    def test_missing_password(self):
        self.assertIsNone(self.parse("parse_uri('trojan://example.com:443')"))
    def test_ports(self):
        for proto in ('https','hy2','hysteria2'):
            for port in ('',':80',':8443'):
                with self.subTest(proto=proto,port=port):
                    n=self.parse("parse_uri('"+proto+"://secret@example.com"+port+"')")
                    self.assertEqual(n['port'],port[1:] or '443')
    def test_paths(self):
        for proto,cred in [('trojan','secret'),('vless','11111111-1111-4111-8111-111111111111')]:
            for transport,key in [('ws','ws_path'),('http','http_path'),('httpupgrade','http_path')]:
                uri=proto+'://'+cred+'@example.com:443?type='+transport+'&path=%2Fapi%3Ftoken%3Da%252Fb'
                self.assertEqual(self.parse('parse_uri('+json.dumps(uri)+')')[key],'/api?token=a%2Fb')
    def test_ws_early_data_only_consumes_numeric_hint(self):
        from urllib.parse import quote
        for path, expected, early in [('/ws?ed=2048', '/ws', '2048'), ('/ws?ed=abc', '/ws?ed=abc', None),
                                      ('/ws?token=x?ed=128', '/ws?token=x?ed=128', None)]:
            with self.subTest(path=path):
                link = 'trojan://secret@example.com:443?type=ws&path=' + quote(path, safe='')
                node = self.parse('parse_uri(' + json.dumps(link) + ')')
                self.assertEqual((node['ws_path'], node.get('websocket_early_data')), (expected, early))

    def test_alpn_decodes_once(self):
        for scheme in ('vless', 'tuic'):
            link = f'{scheme}://11111111-1111-4111-8111-111111111111@example.com:443?security=tls&alpn=h3%2Ctest%252F1'
            with self.subTest(scheme=scheme):
                self.assertEqual(self.parse('parse_uri(' + json.dumps(link) + ')')['tls_alpn'], ['h3', 'test%2F1'])

    def test_hosts_decode_once(self):
        for proto, cred in [('trojan', 'secret'), ('vless', '11111111-1111-4111-8111-111111111111')]:
            for transport, key in [('http', 'http_host'), ('httpupgrade', 'httpupgrade_host'), ('ws', 'ws_host')]:
                for encoded, expected in [('cdn%2Eexample.com', 'cdn.example.com'), ('cdn%252Eexample.com', 'cdn%2Eexample.com')]:
                    with self.subTest(proto=proto, transport=transport, encoded=encoded):
                        uri = f'{proto}://{cred}@example.com:443?type={transport}&host={encoded}'
                        value = self.parse('parse_uri('+json.dumps(uri)+')')[key]
                        self.assertEqual(value, [expected] if key == 'http_host' else expected)
    def test_password_decode_once(self):
        for proto in ('trojan', 'anytls', 'hy2'):
            with self.subTest(proto=proto):
                uri = f'{proto}://p%2540ss@example.com:443'
                self.assertEqual(self.parse('parse_uri('+json.dumps(uri)+')')['password'], 'p%40ss')
    def test_scheme_case(self):
        for scheme in ('socks4a', 'https'):
            for port in ('', ':8443'):
                suffix = '://User:p%40Ss@example.com' + port + '#MixedCase'
                expected = self.parse('parse_uri(' + json.dumps(scheme + suffix) + ')')
                self.assertIsNotNone(expected)
                for variant in (scheme.upper(), 'SOCKS4a' if scheme == 'socks4a' else 'hTtPs'):
                    with self.subTest(scheme=variant, port=port):
                        self.assertEqual(self.parse('parse_uri(' + json.dumps(variant + suffix) + ')'), expected)

    def test_socks4a(self):
        self.assertEqual(self.parse("parse_uri('socks4a://example.com:1080')")['socks_version'],'4a')
    def test_yaml(self):
        block = '''proxies:
  - name: Block Trojan
    type: trojan
    server: example.com
    port: 443
    password: "p: ass # literal"
    network: ws
    ws-opts:
      path: /api
      headers:
        Host: cdn.example.com
'''
        nodes = self.parse('parse_mihomo_yaml('+json.dumps(block)+')')
        self.assertEqual(len(nodes), 1)
        self.assertEqual(nodes[0]['name'], 'Block Trojan')
        self.assertEqual(nodes[0]['password'], 'p: ass # literal')
        self.assertEqual(nodes[0]['ws-opts']['headers']['Host'], 'cdn.example.com')
        parsed = self.parse('parse_uri(parse_mihomo_yaml('+json.dumps(block)+')[0])')
        self.assertEqual(parsed['type'], 'trojan')
        self.assertEqual(parsed['ws_host'], 'cdn.example.com')

        flow = "proxies:\n  - {name: Flow Trojan, type: trojan, server: example.com, port: 443, password: pass, skip-cert-verify: true}\n"
        nodes = self.parse('parse_mihomo_yaml('+json.dumps(flow)+')')
        self.assertEqual(len(nodes), 1)
        self.assertEqual(nodes[0]['name'], 'Flow Trojan')
        self.assertIs(nodes[0]['skip-cert-verify'], True)

    def test_yaml_rejects_anchors_tags_and_multiline_scalars(self):
        for payload in (
            'proxies:\n  - &node {name: x, type: trojan, server: example.com, port: 443, password: p}\n',
            'proxies:\n  - name: !unsafe x\n    type: trojan\n',
            'proxies:\n  - name: x\n    type: trojan\n    password: |\n      secret\n',
        ):
            with self.subTest(payload=payload):
                self.assertIsNone(self.parse('parse_mihomo_yaml('+json.dumps(payload)+')'))

    def test_mihomo_tls_flags_are_explicit(self):
        for kind in ('http', 'vmess', 'vless', 'socks5'):
            for flag, expected in [('TRUE', '1'), ('off', '0'), (False, '0'), ('invalid', None)]:
                with self.subTest(kind=kind, flag=flag):
                    proxy = dict(nodetype='mihomo', type=kind, server='example.com', port=443,
                                 uuid='11111111-1111-4111-8111-111111111111', tls=flag)
                    node = self.parse('parse_uri(' + json.dumps(proxy) + ')')
                    if expected is None or (kind == 'socks5' and expected == '1'):
                        self.assertIsNone(node)
                    else:
                        self.assertEqual(node['tls'], expected)

    def test_mihomo_tls_socks_is_rejected_without_downgrade(self):
        for kind in ('socks', 'socks5', 'socks4', 'socks4a'):
            proxy = {'nodetype': 'mihomo', 'type': kind, 'name': 'secure',
                     'server': 'proxy.example', 'port': 1080, 'tls': True,
                     'username': 'user', 'password': 'secret'}
            with self.subTest(kind=kind):
                self.assertIsNone(self.parse('parse_uri(' + json.dumps(proxy) + ')'))
                proxy['tls'] = False
                self.assertEqual(self.parse('parse_uri(' + json.dumps(proxy) + ')')['type'], 'socks')

    def test_mihomo_smux_maps_supported_fields_without_truthiness(self):
        proxy = {
            'type': 'trojan', 'name': 'smux', 'server': 'example.com',
            'port': 443, 'password': 'secret',
            'smux': {
                'enabled': True, 'protocol': 'smux', 'max-connections': 4,
                'min-streams': 2, 'max-streams': 0, 'padding': True,
                'brutal-opts': {'enabled': True, 'up': '50 Mbps', 'down': '100 Mbps'},
                'statistic': False, 'only-tcp': False,
            },
        }
        node = self.parse('parse_uri({nodetype: "mihomo", ...' + json.dumps(proxy) + '})')
        self.assertEqual(node['multiplex'], '1')
        self.assertEqual(node['multiplex_protocol'], 'smux')
        self.assertEqual(node['multiplex_max_connections'], '4')
        self.assertEqual(node['multiplex_min_streams'], '2')
        self.assertEqual(node['multiplex_max_streams'], '0')
        self.assertEqual(node['multiplex_padding'], '1')
        self.assertEqual(node['multiplex_brutal'], '1')
        self.assertEqual(node['multiplex_brutal_up'], '50')
        self.assertEqual(node['multiplex_brutal_down'], '100')

    def test_mihomo_smux_false_and_invalid_values_fail_closed(self):
        base = {'type': 'trojan', 'name': 'smux', 'server': 'example.com',
                'port': 443, 'password': 'secret'}
        disabled = dict(base, smux={'enabled': False, 'protocol': 'smux', 'padding': False})
        node = self.parse('parse_uri({nodetype: "mihomo", ...' + json.dumps(disabled) + '})')
        self.assertEqual(node['multiplex'], '0')
        self.assertNotIn('multiplex_padding', node)
        for smux in (
            {'enabled': 'true', 'protocol': 'smux'},
            {'enabled': True, 'protocol': 'unknown'},
            {'enabled': True, 'protocol': 'smux', 'max-streams': '4'},
            {'enabled': True, 'protocol': 'smux', 'brutal-opts': {'enabled': 1}},
            {'enabled': True, 'protocol': 'smux', 'only-tcp': True},
        ):
            with self.subTest(smux=smux):
                proxy = dict(base, smux=smux)
                self.assertIsNone(self.parse('parse_uri({nodetype: "mihomo", ...' + json.dumps(proxy) + '})'))

    def test_mihomo_smux_brutal_rates_use_mihomo_units(self):
        base = {'type': 'trojan', 'name': 'smux', 'server': 'example.com',
                'port': 443, 'password': 'secret',
                'smux': {'enabled': True, 'protocol': 'smux',
                         'brutal-opts': {'enabled': True}}}
        for rate, expected in (('50 Mbps', '50'), ('1 Gbps', '1000'),
                               ('125000000 Bps', '1000'), ('50', '50'), (50, '50')):
            with self.subTest(rate=rate):
                proxy = json.loads(json.dumps(base))
                proxy['smux']['brutal-opts']['up'] = rate
                proxy['smux']['brutal-opts']['down'] = rate
                node = self.parse('parse_uri({nodetype: "mihomo", ...' + json.dumps(proxy) + '})')
                self.assertEqual(node['multiplex_brutal_up'], expected)
                self.assertEqual(node['multiplex_brutal_down'], expected)

    def test_smux_overflow_rejected_and_disabled_ignored_for_other_protocols(self):
        for expression in ('mihomo_bandwidth_mbps("999999999999999999999999")',
                           'mihomo_bandwidth_mbps("9223372036854775807 Tbps")',
                           'parse_mihomo_smux({enabled:true,"max-streams":1e30})'):
            with self.subTest(expression=expression):
                self.assertIsNone(self.parse(expression))
        proxy = {'type': 'socks5', 'name': 'disabled', 'server': 'example.com',
                 'port': 1080, 'smux': {'enabled': False}}
        node = self.parse('parse_mihomo_proxy(' + json.dumps(proxy) + ')')
        self.assertIsNotNone(node)
        self.assertNotIn('multiplex', node)
        proxy['smux'].update({'only-tcp': True, 'protocol': 'ignored'})
        self.assertIsNotNone(self.parse('parse_mihomo_proxy(' + json.dumps(proxy) + ')'))

    def test_yaml_empty_flow_sequence_stays_empty(self):
        self.assertEqual(self.parse("yaml_scalar('[]')"), [])

    def test_yaml_empty_flow_mapping_is_rejected_as_proxy(self):
        payload = 'proxies:\n  - {}\n'
        self.assertIsNone(self.parse('parse_mihomo_yaml('+json.dumps(payload)+')'))

    def test_yaml_nested_block_sequence_is_parsed(self):
        payload = '''proxies:
  - name: sequence
    type: trojan
    server: example.com
    port: 443
    password: pass
    alpn:
      - h2
      - http/1.1
'''
        nodes = self.parse('parse_mihomo_yaml('+json.dumps(payload)+')')
        self.assertEqual(nodes[0]['alpn'], ['h2', 'http/1.1'])

    def test_yaml_boolean_before_comment_remains_boolean(self):
        payload = '''proxies:
  - name: boolean
    type: trojan
    server: example.com
    port: 443
    password: pass
    skip-cert-verify: true # intentional
'''
        nodes = self.parse('parse_mihomo_yaml('+json.dumps(payload)+')')
        self.assertIs(nodes[0]['skip-cert-verify'], True)

    def test_unavailable_main_node_falls_back(self):
        source = (BASE/'homeproxy.uc').read_text()
        start = source.index('export function normalizeList')
        end = source.index('export function strToBool')
        functions = source[start:end].replace('export function', 'function')
        preamble = '''
function isEmpty(v) { return v === null || v === ''; }
const values = { 'config.main_node': 'removed', good: 'node' };
const uci = {
  get: (config, section, option) => values[option ? section + '.' + option : section] || null,
  get_first: (config, section) => section === 'node' ? 'good' : null,
  foreach: () => null,
  set: (config, section, option, value) => values[section + '.' + option] = value,
  delete: (config, section, option) => delete values[section + '.' + option]
};
'''
        invocation = '''
const result = reconcileUrltestNodes(uci, 'homeproxy');
print(sprintf('%J', { result, main_node: values['config.main_node'] }));
'''
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'test.uc'; p.write_text(preamble + functions + invocation)
            r = subprocess.run(['ucode', str(p)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            output = json.loads(r.stdout)
        self.assertTrue(output['result']['changed'])
        self.assertEqual(output['main_node'], 'good')
