"""Loopback-only TCP DNS and core-local NTP using generated detours."""
import json
import os
from pathlib import Path
import runpy
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time
from typing import cast

from client_generator_fixture import ClientGenerator
from dns_runtime_fixture import query, question_end


class TCPWitness(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, tag, answer):
        self.tag, self.answer, self.calls = tag, answer, []
        super().__init__(('127.0.0.1', 0), TCPDNS)


class ResolverWitness(socketserver.ThreadingUDPServer):
    daemon_threads = True
    tag = 'default'

    def __init__(self):
        self.calls = []
        super().__init__(('127.0.0.1', 0), NTPResolver)


class TCPDNS(socketserver.StreamRequestHandler):
    def handle(self):
        server = cast(TCPWitness, self.server)
        while True:
            size = self.rfile.read(2)
            if len(size) != 2:
                return
            request = self.rfile.read(struct.unpack('!H', size)[0])
            name, end = question_end(request)
            server.calls.append(name)
            answer = (request[:2] + struct.pack('!HHHHH', 0x8180, 1, 1, 0, 0)
                      + request[12:end] + b'\xc0\x0c'
                      + struct.pack('!HHIH', 1, 1, 60, 4)
                      + socket.inet_aton(server.answer))
            self.wfile.write(struct.pack('!H', len(answer)) + answer)


class NTPResolver(socketserver.BaseRequestHandler):
    def handle(self):
        request, sock = self.request
        name, end = question_end(request)
        cast(ResolverWitness, self.server).calls.append(name)
        answer = (request[:2] + struct.pack('!HHHHH', 0x8180, 1, 1, 0, 0)
                  + request[12:end] + b'\xc0\x0c' + struct.pack('!HHIH', 1, 1, 60, 4)
                  + socket.inet_aton('127.0.0.1'))
        sock.sendto(answer, self.client_address)


def run(binary, parent):
    common = runpy.run_path(str(Path(__file__).with_name('ntp-bootstrap-runtime.py')))
    report = common['isolated_namespace'](parent)
    version = subprocess.check_output([binary, 'version'], text=True, timeout=5).splitlines()[0]
    assert version == 'sing-box version ' + os.environ.get('DNS_RUNTIME_VERSION', '1.14.4'), version
    report.update(version=version, cases=[])
    main = TCPWitness('main', '203.0.113.20')
    china = TCPWitness('china', '192.0.2.20')
    default = ResolverWitness()
    ntp = common['Witness'](0, 'ntp')
    for server in (main, china, default, ntp):
        threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for mode in ('global', 'bypass_mainland_china'):
            with ClientGenerator() as fixture:
                fixture.sections['config'].update(routing_mode=mode,
                    dns_server=f'tcp://127.0.0.1:{main.server_address[1]}',
                    china_dns_server=f'tcp://127.0.0.1:{china.server_address[1]}')
                fixture.sections['node1']['type'] = 'direct'
                fixture.sections['infra']['ntp_server'] = 'clock.test'
                fixture.sections['other'] = {'.type': 'node', 'type': 'direct', 'label': 'other'}
                fixture.sections['route_other'] = {'.type': 'domain_route', 'node': 'other',
                                                    'domain_list': 'diversion.test'}
                cfg = fixture.generate()
                cfg['log'] = {'level': 'debug'}
                cfg.pop('experimental', None)
                cfg['inbounds'] = [{'type': 'direct', 'tag': 'dns-in',
                                    'listen': '127.0.0.1', 'listen_port': 15300}]
                cfg['route']['auto_detect_interface'] = False
                cfg['route']['default_interface'] = 'lo'
                for item in cfg['route'].get('rule_set', []):
                    if item['tag'] in ('geosite-cn', 'geoip-cn'):
                        tag = item['tag']
                        rules = ({'domain_suffix': ['known-cn.test']} if tag == 'geosite-cn' else
                                 {'ip_cidr': ['198.51.100.0/24']})
                        item.clear()
                        item.update(tag=tag, type='inline', rules=[rules])
                cfg['dns']['servers'][0].update(server='127.0.0.1', server_port=default.server_address[1])
                assert cfg['ntp'].get('write_to_system', False) is False
                cfg['ntp']['server_port'] = ntp.server_address[1]
                path = fixture.root / 'runtime.json'
                path.write_text(json.dumps(cfg))
                ntp_before, default_before = len(ntp.calls), len(default.calls)
                with (fixture.root / 'core.log').open('w+') as log:
                    core = subprocess.Popen([binary, 'run', '-c', str(path)], stdout=log, stderr=log)
                    try:
                        common['wait_ready'](core)
                        servers = (main, china, default)
                        for domain, answer, upstream in [('ordinary.test', main.answer, 'main'),
                            ('diversion.test', main.answer, 'main'),
                            ('known-cn.test', main.answer if mode == 'global' else china.answer,
                             'main' if mode == 'global' else 'china')]:
                            # TCP DNS can emit independent connection probes. Count
                            # only this question, not all adjacent TCP transactions.
                            before = [s.calls.count(domain) for s in servers]
                            row = query(domain, core, servers)
                            row['upstreams'] = [s.tag for s, count in zip(servers, before)
                                                if s.calls.count(domain) > count]
                            assert (row['address'], row['upstreams']) == (answer, [upstream]), row
                            report['cases'].append(dict(row, mode=mode))
                        end = time.monotonic() + 5
                        while len(ntp.calls) == ntp_before and time.monotonic() < end:
                            time.sleep(.02)
                        assert len(ntp.calls) > ntp_before, 'built-in NTP did not send a loopback query'
                        assert default.calls[default_before:] == ['clock.test'], default.calls
                        assert len(bytes.fromhex(ntp.calls[ntp_before])) == 48
                        log.seek(0)
                        assert 'ntp: updated time:' in log.read(), 'core did not accept the NTP reply'
                        report['cases'].append({'mode': mode, 'ntp_dns': 'default', 'ntp_bytes': 48,
                                                'core_accepted_reply': True})
                    except Exception as exc:
                        log.seek(0)
                        raise AssertionError(f'{mode}: {exc}\n{log.read()}') from exc
                    finally:
                        common['stop'](core)
    finally:
        for server in (main, china, default, ntp):
            server.shutdown()
            server.server_close()
    return report


if __name__ == '__main__':
    print(json.dumps(run(sys.argv[1], sys.argv[2]), sort_keys=True))
