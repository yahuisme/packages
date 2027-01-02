"""Execute real generator/probe builders; no proxy, services or host writes."""
import base64
import json
import os
import struct
import subprocess
import unittest

from client_generator_fixture import APP, ClientGenerator, probe_config_body

# Structurally valid ECHConfigList (X25519/HKDF-SHA256/AES-128-GCM).
# Only parsing/schema is tested, never an ECH handshake or private key.
_ech = b'\x01\x00\x20' + struct.pack('!H', 32) + bytes(range(32)) + b'\x00\x04\x00\x01\x00\x01\x00\x0dcover.example\x00\x00'
_ech = b'\xfe\x0d' + struct.pack('!H', len(_ech)) + _ech
ECH_PEM = ['-----BEGIN ECH CONFIGS-----', base64.b64encode(struct.pack('!H', len(_ech)) + _ech).decode(), '-----END ECH CONFIGS-----']


class IPv6Policy(unittest.TestCase):
    def test_explicit_dns_literals_obey_active_family_policy(self):
        for field, tag in [('dns_server', 'main-dns'), ('china_dns_server', 'china-dns')]:
            for address in ('2001:db8::53', '[2001:db8::53]', 'udp://[2001:db8::53]:5353',
                            'https://[2001:db8::53]/dns-query', 'tcp://192.0.2.53', 'https://dns.example/dns-query'):
                ipv6 = '2001:db8' in address
                for switch in ('0', '1'):
                    with self.subTest(field=field, address=address, switch=switch), ClientGenerator() as f:
                        f.sections['config'].update(ipv6_support=switch, **{field: address})
                        before = json.dumps(f.sections, sort_keys=True)
                        if switch == '0' and ipv6:
                            with self.assertRaisesRegex(AssertionError, 'IPv6 DNS server requires IPv6 support'):
                                f.generate()
                            self.assertFalse((f.run / 'sing-box-c.json.new').exists())
                        else:
                            config = f.generate()
                            server = next(s for s in config['dns']['servers'] if s['tag'] == tag)
                            self.assertEqual(server['server'], '2001:db8::53' if ipv6 else
                                             ('dns.example' if 'dns.example' in address else '192.0.2.53'))
                        self.assertEqual(json.dumps(f.sections, sort_keys=True), before)
        # Hidden China DNS in global mode and both DNS fields without a main
        # node are inactive settings, not grounds to reject an otherwise valid config.
        for options in ({'routing_mode': 'global', 'china_dns_server': 'udp://[2001:db8::53]'},
                        {'main_node': 'nil', 'dns_server': 'tcp://[2001:db8::53]',
                         'china_dns_server': 'udp://[2001:db8::53]'}):
            with self.subTest(inactive=options), ClientGenerator() as f:
                f.sections['config'].update(options)
                self.assertFalse(any('2001:db8' in s.get('server', '') for s in f.generate()['dns']['servers']))

    def test_ech_dns_literals_match_client_and_probe_family_policy(self):
        config_body = probe_config_body()
        for switch in ('0', '1'):
            for address in ('udp://[2001:db8::54]:5353', 'https://[2001:db8::54]/dns-query',
                            'udp://192.0.2.54', 'https://dns.example/dns-query'):
                for inactive in ('', 'tls', 'tls_ech', 'tls_ech_config', 'tls_ech_config_path', 'unused-node', 'no-tls-protocol'):
                    with self.subTest(switch=switch, address=address, inactive=inactive), ClientGenerator() as f:
                        f.sections['config']['ipv6_support'] = switch
                        node = f.sections['node1']
                        node.update(type='vless', uuid='11111111-1111-4111-8111-111111111111', tls='1',
                                    tls_sni='ech.example', tls_ech='1', tls_ech_query_server=address)
                        if inactive in ('tls', 'tls_ech'):
                            node[inactive] = '0'
                        elif inactive == 'tls_ech_config':
                            node[inactive] = ECH_PEM
                        elif inactive == 'tls_ech_config_path':
                            node[inactive] = str(f.root / 'retained-ech.pem')
                            (f.root / 'retained-ech.pem').write_text('\n'.join(ECH_PEM) + '\n')
                        if inactive == 'unused-node':
                            f.sections['config']['main_node'] = 'nil'
                        if inactive == 'no-tls-protocol':
                            node.update(type='socks', socks_version='5')
                        before = json.dumps(f.sections, sort_keys=True)
                        rejected = switch == '0' and '2001:db8' in address and not inactive
                        if rejected:
                            with self.assertRaisesRegex(AssertionError, 'IPv6 DNS server requires IPv6 support'):
                                f.generate()
                        else:
                            config = f.generate()
                            servers = [s for s in config['dns']['servers'] if s['tag'].startswith('ech-dns-')]
                            self.assertEqual(len(servers), 0 if inactive else 1)
                            if servers:
                                self.assertNotIn('[', servers[0]['server'])
                        self.assertEqual(json.dumps(f.sections, sort_keys=True), before)
                        # Execute production latency config try/catch and file write;
                        # no session allocator, core or controller process runs.
                        target = f.root / 'probe.json'
                        script = f.root / 'probe-family.uc'
                        script.write_text("import {writefile} from 'fs';import {removeBlankAttrs,renderOutbound,addECHDNS,shellQuote} from " +
                            json.dumps(str(f.root / 'homeproxy.uc')) + ';\nconst entries=' +
                            ('[]' if inactive == 'unused-node' else '[{section:' + json.dumps(node) + '}]') +
                            ',controller_port=19090,dns_strategy=' + json.dumps('prefer_ipv6' if switch == '1' else 'ipv4_only') +
                            ',session_dir=' + json.dumps(str(f.root / 'unused-session')) + ',config_path=' + json.dumps(str(target)) + ';\n' +
                            'for (let e in entries) e.outbound = renderOutbound(e.section);\n' +
                            'const formatResult=(node,state,ms,error)=>({error}),error_codes={invalid_outbound:"invalid_outbound"};\n' +
                            'function build(){' + config_body + '\nreturn null;}print(sprintf("%J",build()));')
                        run = subprocess.run(['ucode', str(script)], capture_output=True, text=True, timeout=15)
                        self.assertEqual(run.returncode, 0, run.stderr)
                        if rejected:
                            self.assertIn('IPv6 DNS server requires IPv6 support', json.loads(run.stdout)['error'])
                            self.assertFalse(target.exists())
                        else:
                            self.assertIsNone(json.loads(run.stdout))
                            probe = json.loads(target.read_text())
                            servers = [s for s in probe['dns']['servers'] if s['tag'].startswith('ech-dns-')]
                            self.assertEqual(len(servers), 0 if inactive else 1)
                            if servers:
                                self.assertNotIn('[', servers[0]['server'])
                            if os.environ.get('SING_BOX_CHECK'):
                                checked = subprocess.run([os.environ['SING_BOX_CHECK'], 'check', '-c', str(target)],
                                                         capture_output=True, text=True, timeout=15)
                                self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)

    def test_latency_batch_rejects_only_bad_ech_and_reports_dns_conflicts(self):
        rpc = (APP / 'root/usr/share/rpcd/ucode/luci.homeproxy').read_text()
        method = rpc[rpc.index('node_latency_test: {'):rpc.index('log_read: {')]
        # Keep request/slot handling, builder, lock, config and queue. Replace
        # port allocation, process and network boundaries; never launch a core.
        start = method.index('const port_output =')
        stop = method.index('const controller_port =', start)
        method = method[:start] + "const port_output='19090';\n" + method[stop:]
        start = method.index('const launchProbeRuntime =')
        stop = method.index('let requested_nodes =', start)
        method = method[:start] + """
            const launchProbeRuntime = meta => { launched++; return !fail; };
            const waitControllerReady = () => true, cleanupProbeRuntime = () => {};
            const probeDelays = (meta, entries) => {
                for (let entry in entries) {
                    push(queue, entry.node);
                    entry.result = formatResult(entry.node, 'ok', 23, null);
                }
            };
        """ + method[stop:]
        with ClientGenerator() as f:
            plain = f.sections['node1']
            ech = dict(plain, type='vless', uuid='11111111-1111-4111-8111-111111111111', tls='1',
                       tls_sni='ech.example', tls_ech='1', tls_ech_query_server='udp://192.0.2.54')
            nodes = {'plain': plain, 'bad': dict(ech, tls_ech_query_server='udp://[2001:db8::54]:5353'),
                     'first': ech, 'conflict': dict(ech, tls_ech_query_server='udp://192.0.2.55'),
                     'same': ech, 'last': plain}
            script = f.root / 'batch.uc'
            script.write_text("import {open,writefile,readfile,popen} from 'fs';\n"
                "import {renderOutbound,renderEndpoint,removeBlankAttrs,addECHDNS,shellQuote,RUN_DIR} from " +
                json.dumps(str(f.root / 'homeproxy.uc')) + ';\nconst nodes=' + json.dumps(nodes) + """;
const cursor=()=>({load:()=>true,get:()=>null,get_all:(c,id)=>nodes[id]});
const fail=ARGV[0]==='fail', queue=[];
let launched=0;
const makeTempDir=()=>RUN_DIR+'/latency-test';
const rpc={""" + method + """};
const result=rpc.node_latency_test.call({args:{nodes:json(ARGV[1])}});
print(sprintf('%J',{result,queue,launched}));""")
            target = f.run / 'latency-test/sing-box.json'
            for requested, fail in [(['bad'], False), (list(nodes), False), (list(nodes), True)]:
                with self.subTest(requested=requested, fail=fail):
                    target.unlink(missing_ok=True)
                    run = subprocess.run(['ucode', str(script), 'fail' if fail else 'ok', json.dumps(requested)],
                                         capture_output=True, text=True, timeout=15)
                    self.assertEqual(run.returncode, 0, run.stderr)
                    data = json.loads(run.stdout)
                    results = data['result']['results']
                    self.assertEqual([r['node'] for r in results], requested)
                    allowed = [n for n in requested if n not in ('bad', 'conflict')]
                    self.assertEqual(data['queue'], [] if fail else allowed)
                    self.assertEqual(data['launched'], int(bool(allowed)))
                    for row in results:
                        if row['node'] not in allowed:
                            self.assertEqual(row['error']['code'], 'invalid_outbound')
                            self.assertIn('IPv6' if row['node'] == 'bad' else 'Conflicting', row['error']['message'])
                        elif fail:
                            self.assertEqual(row['error']['code'], 'runtime_launch_failed')
                        else:
                            self.assertEqual(row['latency_ms'], 23)
                    if not allowed:
                        self.assertFalse(target.exists())
                        continue
                    config = json.loads(target.read_text())
                    self.assertEqual([o['type'] for o in config['outbounds']],
                                     ['direct'] + [nodes[n]['type'] for n in allowed])
                    self.assertEqual(len(config['dns']['rules']), 1)
                    self.assertEqual([s.get('server') for s in config['dns']['servers']], [None, '192.0.2.54'])

    def test_probe_strategy_obeys_actual_ipv6_switch(self):
        rpc = (APP / 'root/usr/share/rpcd/ucode/luci.homeproxy').read_text()
        policy = rpc[rpc.index('const dns_strategy ='):rpc.index('const reserved_controller_port')]
        config_body = probe_config_body()
        for switch, expected in [('0', 'ipv4_only'), (None, 'ipv4_only'),
                                 ('1', 'prefer_ipv6')]:
            with self.subTest(ipv6=switch), ClientGenerator() as fixture:
                config_path = fixture.root / 'probe.json'
                script = fixture.root / 'probe.uc'
                script.write_text("import {writefile} from 'fs'; "
                    "import {removeBlankAttrs,addECHDNS} from " +
                    json.dumps(str(fixture.root / 'homeproxy.uc')) + ';\n' +
                    'const hpuci={get:()=> ' + json.dumps(switch) + '};\n' + policy +
                    '\nconst entries=[],controller_port=19090,config_path=' +
                    json.dumps(str(config_path)) + ';\n' + config_body)
                subprocess.run(['ucode', str(script)], capture_output=True, text=True,
                               check=True, timeout=15)
                config = json.loads(config_path.read_text())
                self.assertEqual(config['dns']['strategy'], expected)
                self.assertEqual(config['route']['default_domain_resolver']['strategy'], expected)

    def test_bootstrap_candidates_keep_route_metric_and_family_policy(self):
        for enabled, expected in [('0', '192.0.2.20'), ('1', '2001:db8::10')]:
            with self.subTest(ipv6=enabled), ClientGenerator() as fixture:
                fixture.sections['config']['ipv6_support'] = enabled
                statuses = [
                    {'interface': 'policy', 'up': True, 'metric': 0,
                     'route': [{'target': '0.0.0.0', 'mask': 0, 'table': 100}],
                     'dns-server': ['192.0.2.1']},
                    {'interface': 'offline', 'up': False, 'metric': 1,
                     'route': [{'target': '0.0.0.0', 'mask': 0}],
                     'dns-server': ['192.0.2.2']},
                    {'interface': 'first', 'up': True, 'metric': 10,
                     'route': [{'target': '0.0.0.0', 'mask': 0}],
                     'dns-server': ['2001:db8::10']},
                    {'interface': 'second', 'up': True, 'metric': 20,
                     'route': [{'target': '0.0.0.0', 'mask': 0}],
                     'dns-server': ['192.0.2.20']},
                ]
                config = fixture.generate(ubus_data={'interface': statuses})
                server = next(s for s in config['dns']['servers'] if s['tag'] == 'default-dns')
                self.assertEqual(server['server'], expected)

    def test_bootstrap_prefers_explicit_main_table_route_metric(self):
        with ClientGenerator() as fixture:
            statuses = [
                {'interface': 'a', 'up': True, 'metric': 10, 'dns-server': ['192.0.2.10'],
                 'route': [{'target': '0.0.0.0', 'mask': 0, 'metric': 100}]},
                {'interface': 'b', 'up': True, 'metric': 20, 'dns-server': ['192.0.2.20'],
                 'route': [{'target': '0.0.0.0', 'mask': 0, 'table': 254, 'metric': 5}]},
            ]
            config = fixture.generate(ubus_data={'interface': statuses})
            server = next(s for s in config['dns']['servers'] if s['tag'] == 'default-dns')
            self.assertEqual(server['server'], '192.0.2.20')

    def test_disabled_ipv6_selects_ipv4_bootstrap_dns(self):
        for mode, fallback in [('global', '9.9.9.9'),
                               ('bypass_mainland_china', '223.5.5.5')]:
            for addresses, expected in [(['2001:db8::53', '192.0.2.53'], '192.0.2.53'),
                                        (['2001:db8::53'], fallback)]:
                with self.subTest(mode=mode, addresses=addresses), ClientGenerator() as fixture:
                    fixture.sections['config'].update(routing_mode=mode, ipv6_support='0')
                    config = fixture.generate(ubus_data={'interface': [{
                        'interface': 'uplink', 'up': True, 'dns-server': addresses,
                        'route': [{'target': '0.0.0.0', 'mask': 0}],
                    }]})
                    bootstrap = next(s for s in config['dns']['servers']
                                     if s['tag'] == 'default-dns')
                    self.assertEqual(bootstrap['server'], expected)
                    self.assertEqual(config['dns']['strategy'], 'ipv4_only')
                    tun = next(i for i in config['inbounds'] if i['type'] == 'tun')
                    self.assertEqual(tun['address'], ['172.19.0.1/30'])


if __name__ == '__main__':
    unittest.main()
