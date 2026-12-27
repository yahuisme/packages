"""Complete production server generator; native ucode/fs, private UCI/paths.

Optional SING_BOX_CHECK validates outputs with a verified official core. No
listeners, remote peers, host service or certificate issuance are started.
"""
import json
import os
from pathlib import Path
import subprocess
import unittest

from client_generator_fixture import ClientGenerator, SCRIPTS


class ServerGeneration(unittest.TestCase):
    def test_protocols_and_transports(self):
        with ClientGenerator() as fixture:
            cert, key = fixture.root / 'cert.pem', fixture.root / 'key.pem'
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                            '-keyout', str(key), '-out', str(cert), '-subj',
                            '/CN=fixture.invalid', '-days', '1'],
                           capture_output=True, check=True, timeout=15)
            protocols = ['anytls', 'http', 'hysteria', 'hysteria2', 'naive', 'mixed',
                         'shadowsocks', 'socks', 'trojan', 'tuic', 'vless', 'vmess']
            cases = [(protocol, '') for protocol in protocols]
            cases += [('vmess', transport) for transport in ['grpc', 'http', 'httpupgrade', 'ws', 'quic']]
            variants = [(*case, '20', '30') for case in cases]
            variants += [('hysteria2', '', up, down) for up, down in [('', ''), ('0', ''), ('', '0'), ('0', '0')]]
            variants += [('hysteria', '', '20', '0'), ('hysteria2', '', '20', '0.5')]
            variants.append(('vless', 'http', '20', '30'))
            for protocol, transport, up, down in variants:
                with self.subTest(protocol=protocol, transport=transport, up=up, down=down):
                    server = {'.type': 'server', '.name': 'fixture', 'enabled': '1',
                              'type': protocol, 'address': '127.0.0.1', 'port': '15443',
                              'password': 'fixture-password',
                              'uuid': '11111111-1111-4111-8111-111111111111',
                              'hysteria_ignore_client_bandwidth': '1',
                              'hysteria_obfs_password': 'retained-obfs-secret',
                              'hysteria_masquerade': 'https://fixture.invalid/',
                              'shadowsocks_encrypt_method': 'aes-128-gcm', 'tls': '1',
                              'tls_cert_path': str(cert), 'tls_key_path': str(key),
                              'transport': transport, 'grpc_servicename': 'fixture',
                              'http_path': '/fixture', 'ws_path': '/fixture'}
                    if transport in ('http', 'grpc'):
                        server.update(http_idle_timeout='45', http_ping_timeout='7',
                                      tls='0' if protocol == 'vless' else '1')
                    if up:
                        server['hysteria_up_mbps'] = up
                    if down:
                        server['hysteria_down_mbps'] = down
                    data = {'server': {'.type': 'homeproxy', 'log_level': 'warn'}, 'fixture': server}
                    uci = fixture.root / 'server-uci.uc'
                    uci.write_text('const data=' + json.dumps(data) + ''';
export function cursor() { return {
    load: () => true,
    get: (c, s, o) => o ? data[s]?.[o] : data[s]?.['.type'],
    foreach: (c, t, cb) => { for (let k, v in data) if (v['.type'] === t) cb(v); }
}; };
''')
                    source = (SCRIPTS / 'generate_server.uc').read_text()
                    source = source.replace("from 'uci'", 'from ' + json.dumps(str(uci)))
                    source = source.replace("from 'homeproxy'", 'from ' + json.dumps(str(fixture.root / 'homeproxy.uc')))
                    script = fixture.root / 'server.uc'
                    script.write_text(source)
                    result = subprocess.run(['ucode', str(script)], capture_output=True, text=True, timeout=15)
                    if (protocol == 'hysteria' and down == '0') or down == '0.5':
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn('Invalid Hysteria bandwidth', result.stderr)
                        continue
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stderr, '')
                    target = fixture.run / 'sing-box-s.json.new'
                    config = json.loads(target.read_text())
                    self.assertEqual(len(config['inbounds']), 1)
                    inbound = config['inbounds'][0]
                    self.assertEqual(inbound['type'], protocol)
                    self.assertEqual(inbound['listen_port'], 15443)
                    if protocol == 'hysteria2':
                        self.assertEqual(inbound['masquerade'], server['hysteria_masquerade'])
                        if up or down:
                            self.assertNotIn('ignore_client_bandwidth', inbound)
                        else:
                            self.assertIs(inbound['ignore_client_bandwidth'], True)
                    else:
                        self.assertNotIn('masquerade', inbound)
                    if transport:
                        self.assertEqual(inbound['transport']['type'], transport)
                    if transport in ('http', 'grpc'):
                        self.assertEqual(inbound['transport'].get('idle_timeout'),
                                         '45s' if server['tls'] == '1' or transport == 'grpc' else None)
                        self.assertEqual(inbound['transport'].get('ping_timeout'),
                                         '7s' if transport == 'grpc' else None)
                    if os.environ.get('SING_BOX_CHECK'):
                        subprocess.run([os.environ['SING_BOX_CHECK'], 'check', '-c', str(target)],
                                       capture_output=True, text=True, check=True, timeout=15)


if __name__ == '__main__':
    unittest.main()
