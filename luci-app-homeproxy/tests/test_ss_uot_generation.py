import unittest
from pathlib import Path

from client_generator_fixture import ClientGenerator


class ShadowsocksUotGeneration(unittest.TestCase):
    def test_retained_stream_options_follow_active_selectors_in_client_and_probe(self):
        from test_mihomo_bandwidth import latency_config
        with ClientGenerator() as fixture:
            node = fixture.sections['node1']
            node.update(type='shadowsocks', shadowsocks_encrypt_method='aes-128-gcm', password='fixture',
                        multiplex='1', multiplex_max_streams='9')
            def outputs():
                for cfg in (fixture.generate(), latency_config(fixture, [node])):
                    yield next(o for o in cfg['outbounds'] if o['type'] == node['type'])
            node['shadowsocks_plugin_opts'] = 'obfs=http'
            for plugin in ('obfs-local', ''):
                with self.subTest(plugin=plugin):
                    node['shadowsocks_plugin'] = plugin
                    for out in outputs():
                        self.assertEqual(out.get('plugin_opts'), 'obfs=http' if plugin else None)
            for key in ('multiplex_max_connections', 'multiplex_min_streams'):
                for value in ('3', '0', ''):
                    with self.subTest(key=key, value=value):
                        node[key] = value
                        for out in outputs():
                            mux = out['multiplex']
                            self.assertEqual(mux.get(key.removeprefix('multiplex_')), 3 if value == '3' else None)
                            self.assertEqual(mux.get('max_streams'), None if value == '3' else 9)
            node.update(type='tuic', uuid='11111111-1111-4111-8111-111111111111', tls='1', tuic_udp_over_stream='1')
            for mode in ('native', 'quic', ''):
                with self.subTest(mode=mode):
                    node['tuic_udp_relay_mode'] = mode
                    for out in outputs():
                        self.assertEqual(out.get('udp_relay_mode'), mode or None)
                        self.assertEqual(out.get('udp_over_stream'), None if mode else True)
            node.update(type='hysteria2', hysteria_hop_interval='45', hysteria_hop_interval_max='60')
            for ports in (['5000:5010'], []):
                with self.subTest(ports=ports):
                    node['hysteria_hopping_port'] = ports
                    for out in outputs():
                        self.assertEqual(out.get('hop_interval'), '45s' if ports else None)
                        self.assertEqual(out.get('hop_interval_max'), '60s' if ports else None)

    def test_retained_settings_follow_protocol_version_in_client_and_probe(self):
        from test_mihomo_bandwidth import latency_config
        with ClientGenerator() as fixture:
            node = fixture.sections['node1']
            node.update(password='fixture', tls='1', tls_sni='example.org', tls_utls='chrome',
                        tls_ech='1', tls_ech_query_server='udp://1.1.1.1', tls_reality='1',
                        tls_reality_public_key='AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
                        uuid='11111111-1111-4111-8111-111111111111')
            for protocol, version, password, ech in [
                ('vless', '', False, False), ('anytls', '', True, False),
                ('shadowtls', '1', False, False), ('shadowtls', '2', True, True),
                ('shadowtls', '3', True, False), ('http', '', True, True),
                ('socks', '4', False, False), ('socks', '4a', False, False), ('socks', '5', True, False)
            ]:
                with self.subTest(protocol=protocol, version=version):
                    node.update(type=protocol, shadowtls_version=version, socks_version=version)
                    for cfg in (fixture.generate(), latency_config(fixture, [node])):
                        out = next(o for o in cfg['outbounds'] if o['type'] == protocol)
                        self.assertEqual('ech' in out.get('tls', {}), ech)
                        self.assertEqual(any(s['tag'].startswith('ech-dns-') for s in cfg['dns']['servers']), ech)
                        self.assertEqual('password' in out, password)
            node.update(type='http', tls_insecure='1', tls_self_sign='1',
                        tls_cert_path=str(fixture.root / 'inactive.pem'))
            for cfg in (fixture.generate(), latency_config(fixture, [node])):
                out = next(o for o in cfg['outbounds'] if o['type'] == 'http')
                self.assertNotIn('certificate_path', out['tls'])
                self.assertTrue(out['tls']['insecure'])

    def test_http_timeouts_follow_tls_in_client_and_probe(self):
        from test_mihomo_bandwidth import latency_config
        with ClientGenerator() as fixture:
            node = fixture.sections['node1']
            node.update(type='trojan', password='fixture', http_idle_timeout='45', http_ping_timeout='7')
            for transport, tls in [('http', '1'), ('http', '0'), ('grpc', '0')]:
                node.update(transport=transport, tls=tls)
                for source, cfg in [('client', fixture.generate()), ('probe', latency_config(fixture, [node]))]:
                    with self.subTest(source=source, transport=transport, tls=tls):
                        out = next(o for o in cfg['outbounds'] if o['type'] == 'trojan')
                        expected = {'type': transport}
                        if tls == '1' or transport == 'grpc':
                            expected.update(idle_timeout='45s', ping_timeout='7s')
                        self.assertEqual(out['transport'], expected)

    def test_multiplex_suppresses_stale_uot(self):
        with ClientGenerator() as fixture:
            fixture.sections['node1'].update({
                'type': 'shadowsocks', 'shadowsocks_encrypt_method': 'aes-128-gcm',
                'password': 'fixture-only', 'udp_over_tcp': '1',
                'udp_over_tcp_version': '2', 'multiplex': '1',
            })
            config = fixture.generate()
            outbound = next(o for o in config['outbounds'] if o['type'] == 'shadowsocks')
            self.assertNotIn('udp_over_tcp', outbound)
            self.assertTrue(outbound['multiplex']['enabled'])

    def test_uot_and_multiplex_matrix(self):
        for uot in ('0', '1'):
            for mux in ('0', '1'):
                for version in ('1', '2'):
                    with self.subTest(uot=uot, mux=mux, version=version), ClientGenerator() as fixture:
                        fixture.sections['node1'].update({
                            'type': 'shadowsocks', 'shadowsocks_encrypt_method': 'aes-128-gcm',
                            'password': 'fixture-only', 'udp_over_tcp': uot,
                            'udp_over_tcp_version': version, 'multiplex': mux,
                        })
                        config = fixture.generate()
                        outbound = next(o for o in config['outbounds'] if o['type'] == 'shadowsocks')
                        self.assertEqual('multiplex' in outbound, mux == '1')
                        if uot == '1' and mux == '0':
                            self.assertEqual(outbound['udp_over_tcp'], {'enabled': True, 'version': int(version)})
                        else:
                            self.assertNotIn('udp_over_tcp', outbound)

    def test_retained_simple_obfs_name_is_resolved_by_the_outbound_builder(self):
        with ClientGenerator() as fixture:
            node = fixture.sections['node1']
            node.update(type='shadowsocks', shadowsocks_encrypt_method='aes-128-gcm',
                        password='fixture-only', shadowsocks_plugin='simple-obfs',
                        shadowsocks_plugin_opts='obfs=http;obfs-host=cdn.example')
            outbound = next(o for o in fixture.generate()['outbounds'] if o['type'] == 'shadowsocks')
            self.assertEqual(outbound['plugin'], 'obfs-local')
            self.assertEqual(outbound['plugin_opts'], node['shadowsocks_plugin_opts'])
            self.assertEqual(node['shadowsocks_plugin'], 'simple-obfs', 'generation never rewrites UCI')

    def test_shadowsocks_emits_udp_over_tcp_true_and_false(self):
        source = Path(__file__).parents[1] / 'root/etc/homeproxy/scripts/homeproxy.uc'
        text = source.read_text()
        start = text.index("case 'shadowsocks':")
        end = text.index("case 'shadowtls':", start)
        branch = text[start:end]
        self.assertIn("outbound.udp_over_tcp", branch)
        self.assertIn("enabled: true", branch)
        self.assertIn("udp_over_tcp_version", branch)
        self.assertIn(" : null", branch)

if __name__ == '__main__': unittest.main()
