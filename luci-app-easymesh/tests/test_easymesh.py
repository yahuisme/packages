# SPDX-License-Identifier: GPL-2.0-or-later
"""Execute the shipped RPC with real libuci and private configuration files."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

PACKAGE = Path(__file__).resolve().parents[1]
RPC = PACKAGE / 'root/usr/libexec/rpcd/luci.easymesh'
ENGINE = PACKAGE.parent / 'prplmesh-easymesh'
PASSWORD = "trial 'wifi' 2027"


class EasyMesh(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = p = Path(self.tmp.name)
        for name in ['etc/config', 'etc/easymesh', 'tmp/.uci', 'var/run',
                     'sys/class/net/br-lan/brif/lan1', 'sys/class/net/br-lan/bridge']:
            (p / name).mkdir(parents=True, exist_ok=True)
        self.wifi = p / 'etc/config/wireless'
        self.orig = """config wifi-device radio0
 option type mac80211
 option band 5g
config wifi-device radio1
 option band 2g
 option type mac80211
config wifi-iface visitor
 option device radio1
 option network guest
 option mode ap
 option ssid Visitors
"""
        self.wifi.write_text(self.orig)
        self.engine = p / 'etc/config/prplmesh'
        self.engine.write_text((ENGINE / 'files/prplmesh.config').read_text())
        (p / 'etc/config/network').write_text('config interface lan\n option device br-lan\n')
        (p / 'etc/config/dhcp').write_text('config dhcp lan\n option interface lan\n option ignore 1\n')
        (p / 'sys/class/net/br-lan/bridge/stp_state').write_text('1\n')
        self.args = dict(role='agent', policy='auto', port='lan1', radio='radio0',
                         ssid='Home', key=PASSWORD, roaming=True, take=False)
        self.program = p / 'rpc.uc'
        text = RPC.read_text().replace("const ROOT = '';", 'const ROOT = '+json.dumps(str(p))+';')
        self.assertIn(str(p), text)
        # Substitute only external commands. UCI, locks and journal I/O stay real.
        start = text.index('return system(')
        text = text[:start] + 'return true;' + text[text.index(';', start) + 1:]
        guard = json.dumps({'easymesh': {'instances': {'recovery': {'running': True}}}}, separators=(',', ':'))
        text = text.replace('let p = fs.popen(',
            "if (index(cmd, 'ubus ') == 0 && !fs.access(ROOT + '/no-recovery')) return '" + guard +
            "'; return null; let p = fs.popen(")
        self.assertNotIn("system(", text)
        self.program.write_text(text)

    def rpc(self, method, **args):
        if method == 'apply' and 'revision' not in args:
            result = self.rpc('preview', **args)
            if not result['ok']:
                return result
            args['revision'] = result.get('revision', '')
        result = subprocess.run(['ucode', str(self.program), 'call', method],
                                input=json.dumps(args), text=True, capture_output=True, timeout=5, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)
        if result.stderr: self.fail(result.stderr)
        return json.loads(result.stdout)

    def test_roles_and_undo(self):
        for role, policy in [('controller', 'auto'), ('agent', 'wired'),
                             ('agent', 'wireless'), ('agent', 'auto')]:
            args = dict(self.args, role=role, policy=policy)
            self.assertTrue((v := self.rpc('preview', **args))['ok'], v)
            self.assertEqual(self.wifi.read_text(), self.orig)
            self.assertTrue(self.rpc('apply', **args)['ok'])
            self.assertIn("option multi_ap '3'", self.wifi.read_text())
            self.assertEqual('wlan0-sta' in self.wifi.read_text(), role == 'agent' and policy != 'wired')
            self.assertIn('Visitors', self.wifi.read_text())
            self.assertFalse(self.rpc('confirm')['ok'])
            self.assertTrue(self.rpc('rollback')['ok'])
            self.assertEqual(self.wifi.read_text(), self.orig)

    def test_denied(self):
        for bad in [dict(role='root'), dict(port='wan'), dict(key='short'), dict(ssid='a'*33),
                    dict(radio='radio1', take=True), dict(policy='other'), dict(radio='radio9')]:
            self.assertFalse(self.rpc('apply', **dict(self.args, **bad))['ok'])
        (self.root / 'tmp/.uci/wireless').write_text('pending')
        self.assertFalse(self.rpc('apply', **self.args)['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_guard(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        self.assertTrue(self.rpc('status')['pending'])
        self.assertFalse(self.rpc('apply', **self.args)['ok'])
        self.wifi.write_text(self.wifi.read_text().replace('Home', 'Edited'))
        self.assertFalse(self.rpc('rollback')['ok'])
        self.assertIn('Edited', self.wifi.read_text())

    def test_deadline_and_reboot(self):
        for reason in ['until', 'boot']:
            self.assertTrue(self.rpc('apply', **self.args)['ok'])
            session = self.root / 'var/run/rpcd/uci-admin'
            session.mkdir(parents=True, exist_ok=True)
            (session / 'network').touch()
            pending = self.root / 'etc/easymesh/pending'
            self.assertEqual(pending.stat().st_mode & 0o777, 0o600)
            tx = json.loads(pending.read_text())
            tx[reason] = 0
            pending.write_text(json.dumps(tx))
            self.assertEqual(self.rpc('confirm').get('error'), 'expired')
            subprocess.run(['ucode', str(self.program), 'tick'], check=True, timeout=3)
            self.assertFalse(pending.exists())
            self.assertEqual(self.wifi.read_text(), self.orig)

    def test_restart_failure(self):
        code = self.program.read_text().replace('function invoke(args) {\n\treturn true;',
            "function invoke(args) {\n\treturn args[0] != '/etc/init.d/prplmesh' || args[1] != 'start';")
        self.program.write_text(code)
        self.assertEqual(self.rpc('apply', **self.args).get('error'), 'service')
        self.assertEqual(self.wifi.read_text(), self.orig)
        self.assertFalse(self.rpc('status')['pending'])

    def test_ownership(self):
        self.wifi.write_text(self.orig + "config wifi-iface private\n option mode ap\n option network lan\n option device radio0\n option ssid Original\n")
        prior = self.wifi.read_text()
        self.assertEqual(self.rpc('apply', **self.args)['error'], 'take')
        self.assertTrue(self.rpc('apply', **dict(self.args, take=True))['ok'])
        self.assertFalse(self.rpc('status')['state']['ready'])
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), prior)

    def test_controls(self):
        for value in ['x\nq', 'x\x00q', '"', ' ', 'a'*33]:
            self.assertEqual(self.rpc('preview', **dict(self.args, ssid=value)).get('error'), 'credentials')
        (self.root / 'etc/config/dhcp').write_text('config dhcp lan\n option interface lan\n')
        self.assertEqual(self.rpc('apply', **self.args).get('error'), 'dhcp')
        self.assertTrue(self.rpc('preview', **dict(self.args, role='controller', ssid='家中网络'))['ok'])

    def test_telemetry_and_disable(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        state = self.root / 'var/run/easymesh.state'
        state.write_text('123 1 1 wireless 02:01:02:03:04:05 wlan0-sta\n')
        (self.root / 'proc/123').mkdir(parents=True)
        (self.root / 'proc/123/exe').symlink_to('/usr/libexec/prplmesh/bin/beerocks_agent')
        for name in ['wlan0', 'wlan0-sta']:
            (self.root / ('sys/class/net/br-lan/brif/' + name)).mkdir()
        code = self.program.read_text().replace("fs.stat(run + 'hostapd/' + name)?.type == 'socket'", 'true')
        code = code.replace('return null; let p = fs.popen(',
            r"return 'Connected to xx\nsignal: -55 dBm\n'; let p = fs.popen(")
        self.program.write_text(code)
        info = self.rpc('status')['state']
        self.assertTrue(info['controller'] and info['associated'] and info['bridged'], info)
        self.assertFalse(info['ready'])
        self.program.write_text(code.replace('signal: -55', r'4addr: on\nsignal: -55'))
        session = self.root / 'var/run/rpcd/uci-admin'
        session.mkdir(parents=True)
        (session / 'dhcp').touch()
        self.assertTrue(self.rpc('confirm')['ok'])
        self.assertTrue(self.rpc('status')['active'])
        os.utime(state, (1, 1))
        self.assertFalse(self.rpc('status')['state']['ready'])
        self.assertTrue(self.rpc('disable')['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_stale_preview(self):
        prior = self.rpc('preview', **self.args)
        self.assertTrue(prior.get('revision'))
        self.wifi.write_text(self.orig + '# administrator edit\n')
        self.assertEqual(self.rpc('apply', **self.args, revision=prior['revision']).get('error'), 'changed')
        self.assertEqual(self.wifi.read_text(), self.orig + '# administrator edit\n')
        self.assertEqual(self.rpc('apply', **self.args, revision='').get('error'), 'changed')

    def test_rollback_service_unavailable(self):
        (self.root / 'no-recovery').touch()
        self.assertEqual(self.rpc('apply', **self.args).get('error'), 'service')
        self.assertEqual(self.wifi.read_text(), self.orig)
        self.assertFalse(self.rpc('status')['pending'])

    def test_rpcd_guard(self):
        for path in ['uci-trial', 'snapshot-files', 'snapshot-delta']:
            directory = self.root / 'var/run/rpcd' / path
            directory.mkdir(parents=True)
            diff = directory / 'wireless'
            diff.write_text('unconfirmed')
            self.assertEqual(self.rpc('preview', **self.args).get('error'), 'conflict')
            if path.startswith('snapshot-'):
                diff.write_text('')
                self.assertEqual(self.rpc('preview', **self.args).get('error'), 'conflict')
            diff.unlink()

    def test_rpcd_committed_delta(self):
        session = self.root / 'var/run/rpcd/uci-admin'
        session.mkdir(parents=True)
        change = session / 'dhcp'
        script = """import { cursor } from 'uci';
let c = cursor(ARGV[0], ARGV[1]);
if (!c.set('dhcp', 'lan', 'dhcpv4', 'disabled') || !c.save('dhcp')) exit(1);
if (ARGV[2] == 'commit' && !c.commit('dhcp')) exit(2);"""
        for action in ['save', 'commit']:
            subprocess.run(['ucode', '-e', script, str(self.root / 'etc/config'), str(session), action],
                           check=True, timeout=3)
            if action == 'save':
                self.assertGreater(change.stat().st_size, 0)
                self.assertEqual(self.rpc('preview', **self.args).get('error'), 'conflict')
        self.assertEqual(change.stat().st_size, 0)
        preview = self.rpc('preview', **self.args)
        self.assertTrue(preview['ok'], preview)
        self.assertTrue(self.rpc('apply', **self.args, revision=preview['revision'])['ok'])
        other = self.root / 'var/run/rpcd/uci-other/wireless'
        other.parent.mkdir()
        other.write_text('pending')
        self.assertEqual(self.rpc('rollback').get('error'), 'conflict')
        self.assertTrue(self.rpc('status')['pending'])
        other.write_text('')
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_topology(self):
        reply = ('Name: main, Type: GW (1), State: Connected (2), MAC: 02:01:02:03:04:05, IP: 192.168.1.1\n'
                 'Name: <tag>, Type: IRE (2), State: Connected (2), MAC: 02:02:02:03:04:05, IP: 192.168.1.2, '
                 'Parent Bridge: 02:01:02:03:04:05\n')
        text = self.program.read_text().replace('return null; let p = fs.popen(',
            'return ' + json.dumps(reply + reply) + '; let p = fs.popen(')
        self.program.write_text(text)
        nodes = self.rpc('topology')['nodes']
        self.assertEqual(len(nodes), 2)
        self.assertEqual(nodes[1]['parent'], nodes[0]['mac'])
        self.assertNotIn('<tag>', str(nodes))

    def test_two_radios(self):
        self.wifi.write_text(self.orig.split('config wifi-iface visitor')[0])
        self.assertTrue(self.rpc('apply', **self.args, second='radio1')['ok'])
        self.assertIn("option mandatory_interfaces 'wlan0,wlan1'", self.engine.read_text())
        self.assertEqual(self.engine.read_text().count('option sta_iface'), 1)
        self.assertEqual(self.wifi.read_text().count("option mode 'ap'"), 2)
        self.assertTrue(self.rpc('rollback')['ok'])

    def test_failed_guard_response(self):
        self.program.write_text(self.program.read_text().replace('"running":true', '"running":false'))
        self.assertEqual(self.rpc('apply', **self.args).get('error'), 'service')
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_takeover_boundaries(self):
        for extra in [' option macfilter allow', ' option ieee80211w 2', ' option vlan_id 25',
                      ' option encryption sae', ' option auth_server 192.168.1.3']:
            self.wifi.write_text(self.orig + 'config wifi-iface home\n option device radio0\n'
                                 ' option mode ap\n option network lan\n' + extra + '\n')
            self.assertEqual(self.rpc('preview', **dict(self.args, take=True)).get('error'), 'radio', extra)

    def test_status_cost_and_wired_readiness(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        self.assertEqual(self.rpc('status')['radios'], [])
        state = self.root / 'var/run/easymesh.state'
        state.write_text('123 1 1 wired 02:01:02:03:04:05 lan1\n')
        (self.root / 'proc/123').mkdir(parents=True)
        (self.root / 'proc/123/exe').symlink_to('/usr/libexec/prplmesh/bin/beerocks_agent')
        net = self.root / 'sys/class/net'
        (net / 'br-lan/brif/wlan0').mkdir()
        (net / 'lan1').mkdir()
        (net / 'lan1/carrier').write_text('1\n')
        code = self.program.read_text().replace("fs.stat(run + 'hostapd/' + name)?.type == 'socket'", 'true')
        code = code.replace('function capture(cmd) {', "function capture(cmd) { if (index(cmd, 'iw ') == 0) die('io');")
        self.program.write_text(code)
        self.assertTrue(self.rpc('status')['state']['ready'])
        (net / 'br-lan/brif/wlan0-sta').mkdir()
        self.assertFalse(self.rpc('status')['state']['ready'])
        self.assertEqual(self.rpc('confirm').get('error'), 'offline')
        (net / 'br-lan/brif/wlan0-sta').rmdir()
        (net / 'lan1/carrier').write_text('0\n')
        self.assertFalse(self.rpc('status')['state']['ready'])

    def test_unsafe_uplink_and_disabled_service(self):
        (self.root / 'sys/class/net/br-lan/brif/eth0').mkdir()
        (self.root / 'etc/config/network').write_text(
            'config interface lan\n option device br-lan\nconfig interface wan\n option device eth0\n')
        self.assertNotIn('eth0', self.rpc('status')['ports'])
        self.assertEqual(self.rpc('preview', **dict(self.args, port='eth0')).get('error'), 'port')
        (self.root / 'etc/config/dhcp').write_text('config dhcp lan\n option interface lan\n option ignore 1\n option ra relay\n')
        self.assertEqual(self.rpc('preview', **self.args).get('error'), 'dhcp')

    def test_changed_prerequisites(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        (self.root / 'sys/class/net/br-lan/bridge/stp_state').write_text('0\n')
        self.assertEqual(self.rpc('status').get('issue'), 'stp')
        self.assertEqual(self.rpc('confirm').get('error'), 'stp')
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_pair_guard(self):
        self.assertTrue(self.rpc('apply', **dict(self.args, role='controller'))['ok'])
        (self.root / 'etc/easymesh/pending').rename(self.root / 'etc/easymesh/active')
        (self.root / 'tmp/.uci/wireless').write_text('pending')
        self.assertEqual(self.rpc('pair').get('error'), 'conflict')

    def test_startup_config_reads(self):
        script = (ENGINE / 'files/prplmesh.init').read_text()
        wait = script.split('register_process agent /bin/sh -c ', 1)[1].split('service_triggers()', 1)[0]
        self.assertNotIn('uci -q', wait)
        self.assertNotIn('seq 1 30', wait)
        self.assertIn('prplmesh-agent "$aps" "$sta"', wait)

    def test_recipe(self):
        self.assertIn('PKG_BUILD_DIR:=$(BUILD_DIR)/prplMesh-$(PKG_VERSION)', (ENGINE / 'Makefile').read_text())
        self.assertIn('ucode-mod-digest', (PACKAGE / 'Makefile').read_text())

    def test_backend(self):
        patches = ''.join(path.read_text() for path in sorted((ENGINE / 'patches').glob('*.patch')))
        additions = '\n'.join(line[1:] for line in patches.splitlines() if line.startswith('+'))
        for value in ['WirelessOnly', 'easymesh.state', 'selected_iface_name', 'controller_connected',
                      'SCAN TYPE=ONLY', 'SCAN_RESULTS', 'multi_ap_backhaul_sta', 'NL80211_ATTR_4ADDR',
                      'wan_monitor::ELinkState::eDown', 'get_4addr_mode()', 'SELECT_NETWORK']:
            with self.subTest(contract=value):
                self.assertTrue(value in additions, value)


if __name__ == '__main__':
    unittest.main()
