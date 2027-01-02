# SPDX-License-Identifier: GPL-2.0-or-later
"""Execute the shipped RPC with real libuci and private configuration files."""
from contextlib import chdir
import fcntl
import json
import os
from pathlib import Path
import socket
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
        (p / 'usr/share/prplmesh').mkdir(parents=True)
        (p / 'usr/share/prplmesh/easymesh-6g').touch()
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
        if method in ('confirm', 'rollback', 'disable', 'pair') and 'transaction' not in args:
            name = 'pending' if method in ('confirm', 'rollback') else 'active'
            journal = self.root / 'etc/easymesh' / name
            if journal.exists():
                args['transaction'] = json.loads(journal.read_text()).get('transaction', '')
        result = subprocess.run(['ucode', str(self.program), 'call', method],
                                input=json.dumps(args), text=True, capture_output=True, timeout=5, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)
        if result.stderr: self.fail(result.stderr)
        return json.loads(result.stdout)

    def test_channel_follows_only_on_wireless_uplink(self):
        args, text = self.homes()
        text = text.replace('band 5g','band 5g\n option channel 36').replace('band 2g','band 2g\n option channel 11')
        self.wifi.write_text(text)
        for role, policy in [('agent','wireless'),('agent','auto'),('agent','wired'),('controller','auto')]:
            params = dict(args, role=role, policy=policy)
            result = self.rpc('preview', **params)
            self.assertTrue(result['ok'], result)
            follow = role == 'agent' and policy != 'wired'
            self.assertEqual(result['plan'].get('follow'), follow)
            self.assertEqual(self.wifi.read_text(),text)
            self.assertTrue(self.rpc('apply', **params)['ok'])
            applied = self.wifi.read_text()
            self.assertIn("option channel '11'",applied)
            self.assertIn("option channel 'auto'" if follow else "option channel '36'",applied)
            self.assertTrue(self.rpc('rollback')['ok'])
            self.assertEqual(self.wifi.read_text(),text)
        limited = text.replace('band 5g', 'band 5g\n list scan_list 5180')
        self.wifi.write_text(limited)
        self.assertEqual(self.rpc('preview', **dict(args,role='agent',policy='wireless')).get('error'),'restricted')
        self.assertTrue(self.rpc('preview', **dict(args,role='agent',policy='wired'))['ok'])
        self.assertEqual(self.wifi.read_text(),limited)

    def test_protection_offer(self):
        net = self.root / 'etc/config/network'
        state = self.root / 'sys/class/net/br-lan/bridge/stp_state'
        state.write_text('0\n')
        base = net.read_text()
        bridge = "config device\n option name br-lan\n option type bridge\n list ports lan1\n"
        for name in ['', 'lan_dev']:
            text = base + bridge.replace('config device', 'config device '+name)
            net.write_text(text)
            data = self.rpc('status')
            self.assertTrue(data.get('stpSection'), data)
            if name: self.assertEqual(data['stpSection'],name)
            self.assertEqual(self.rpc('preview',**self.args)['error'],'stp')
            self.assertEqual(net.read_text(),text)
        for extra in ['',bridge+bridge,bridge+' option stp 1\n',bridge+' option vlan_filtering 1\n',
                      bridge+'config bridge-vlan\n option device br-lan\n',bridge.replace('type bridge','type 8021q')]:
            net.write_text(base + extra)
            self.assertFalse(self.rpc('status').get('stpSection'),extra)
        net.write_text(base+bridge)
        state.unlink()
        self.assertFalse(self.rpc('status').get('stpSection'))
        state.write_text('1\n')
        self.assertFalse(self.rpc('status').get('stpSection'))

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

    def test_stale_browser_action(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        old = self.rpc('status').get('transaction', '')
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        for action in ['rollback', 'confirm']:
            self.assertEqual(self.rpc(action, transaction=old).get('error'), 'changed')
        current = self.rpc('status')['transaction']
        self.assertTrue(current and current != old)
        self.assertEqual(self.rpc('rollback', transaction='').get('error'), 'changed')
        pending = self.root / 'etc/easymesh/pending'
        pending.rename(pending.with_name('active'))
        for action in ['pair', 'disable']:
            self.assertEqual(self.rpc(action, transaction=old).get('error'), 'changed')
        self.assertTrue(self.rpc('disable', transaction=current)['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_legacy_restore(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        journal = self.root / 'etc/easymesh/pending'
        saved = json.loads(journal.read_text())
        saved.pop('transaction', None)
        journal.write_text(json.dumps(saved))
        self.assertTrue(self.rpc('rollback', transaction='')['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_recovery_lock_contention(self):
        with (self.root / 'var/run/easymesh.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.rpc('preview', **self.args).get('error'), 'busy')
            result = subprocess.run(['ucode', str(self.program), 'tick'], timeout=3)
            self.assertEqual(result.returncode, 1)

    def test_active_controller_skips_unused_inventory(self):
        self.assertTrue(self.rpc('apply', **dict(self.args, role='controller'))['ok'])
        self.program.write_text(self.program.read_text().replace(
            "fs.lsdir(members)", "die('unexpected port scan')"))
        status = self.rpc('status')
        self.assertTrue(status['ok'], status)
        self.assertEqual(status['ports'], [])
        self.assertTrue(status['bridge'])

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

    def test_interrupted_stage_is_private(self):
        stage = self.root / 'var/run/easymesh-stage/delta'
        stage.mkdir(parents=True)
        (stage / 'wireless').write_text("wireless.radio0.disabled='1'\n")
        (stage / 'prplmesh').write_text("prplmesh.config.gateway='1'\nprplmesh.config.old='stale'\n")
        self.assertFalse(self.rpc('status')['radios'][0]['disabled'])
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        self.assertNotIn('stale', self.engine.read_text())
        self.assertNotIn('disabled', self.wifi.read_text())
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), self.orig)

    def test_stage_failure_cleans_deltas(self):
        self.program.write_text(self.program.read_text().replace('check(c.commit(name));',
            "check(c.save(name)); die('io');"))
        self.assertEqual(self.rpc('preview', **self.args).get('error'), 'io')
        stage = self.root / 'var/run/easymesh-stage'
        self.assertFalse(any(p.is_file() for p in stage.rglob('*')))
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
            (self.root / ('sys/class/net/br-lan/brif/' + name + '/state')).write_text('3\n')
        code = self.program.read_text().replace("fs.stat(run + 'hostapd/' + name)?.type == 'socket'", 'true')
        code = code.replace('return null; let p = fs.popen(',
            r"return 'Connected to xx\nfreq: 5745\nsignal: -55 dBm\n'; let p = fs.popen(")
        self.program.write_text(code)
        info = self.rpc('status')['state']
        self.assertEqual(info.get('frequency'),5745)
        self.assertTrue(info['controller'] and info['associated'] and info['bridged'], info)
        self.assertFalse(info['ready'])
        self.program.write_text(code.replace('signal: -55', r'4addr: on\nsignal: -55'))
        path = self.root / 'sys/class/net/br-lan/brif/wlan0-sta/state'
        path.write_text('4\n')
        self.assertEqual(self.rpc('confirm').get('error'),'offline')
        path.write_text('3\n')
        good = self.program.read_text()
        self.program.write_text(good.replace('5745', '6135'))
        self.assertEqual(self.rpc('confirm').get('error'), 'offline')
        # SSIDs can contain the same words as iw's link and interface fields.
        for fake in ['freq: 5745', '4addr: on', 'signal: -30 dBm']:
            with self.subTest(ssid=fake):
                sample = good.replace('Connected to xx', r'Connected to xx\n\tSSID: ' + fake)
                if fake.startswith('freq'):
                    sample = sample.replace(r'\nfreq: 5745', r'\n\tfreq: 6135')
                if fake.startswith('4addr'):
                    sample = sample.replace(r'\n4addr: on', r'\n\t4addr: off')
                self.program.write_text(sample)
                reading = self.rpc('status')['state']
                self.assertEqual(reading['signal'], -55)
                self.assertEqual(reading['ready'], fake.startswith('signal'))
                if not reading['ready']:
                    self.assertEqual(self.rpc('confirm').get('error'), 'offline')
        self.program.write_text(good)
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

    def test_runtime_overrides_block_generation(self):
        overrides = self.root / 'var/run/uci'
        overrides.mkdir()
        for name in ('wireless', 'prplmesh', 'network', 'dhcp'):
            path = overrides / name
            path.write_text('# runtime config\n')
            self.assertEqual(self.rpc('preview', **self.args).get('error'), 'conflict', name)
            self.assertEqual(path.read_text(), '# runtime config\n')
            path.unlink()
        self.assertTrue(self.rpc('preview', **self.args)['ok'])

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

    def test_status_scans_sessions_once(self):
        session = self.root / 'var/run/rpcd/uci-user'
        session.mkdir(parents=True)
        (session / 'network').touch()
        code = self.program.read_text().replace('function clean() {', """function clean() {
    let scans = 0;
    function glob(path) {
        if (++scans > 1) die('repeated session scan');
        return fs.glob(path);
    }""")
        self.program.write_text(code.replace('fs.glob(run +', 'glob(run +'))
        self.assertFalse(self.rpc('status')['blocked'])
        (session / 'dhcp').mkdir()
        self.assertEqual(self.rpc('status')['issue'], 'conflict')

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

    def test_prepare_only_simple_secondary(self):
        lan = self.root / 'etc/config/network'
        dhcp = self.root / 'etc/config/dhcp'
        net = ('config interface lan\n option device br-lan\n option proto static\n'
               ' option ipaddr 192.168.1.1\n option netmask 255.255.255.0\n')
        pool = 'config dhcp lan\n option interface lan\n option ra server\n option dhcpv6 server\n'
        lan.write_text(net)
        dhcp.write_text(pool)
        self.assertEqual(self.rpc('status').get('prepare'), '192.168.1.1')
        self.assertEqual(self.rpc('preview', **self.args)['error'], 'dhcp')
        bridge = 'config device\n option name br-lan\n option type bridge\n'
        for bad in [net + bridge * 2, net.replace('interface lan', 'device lan'),
                    net.replace('static','dhcp'),net.replace('255.255.255.0','255.255.0.0'),
                    net.replace('192.168.1.1','203.0.113.1'), net+' option gateway 192.168.1.9\n',
                    net+'config bridge-vlan\n option device br-lan\n']:
            lan.write_text(bad)
            self.assertFalse(self.rpc('status').get('prepare'))
        lan.write_text(net)
        for bad in [pool.replace('ra server','ra relay'),pool.replace('dhcp lan','dhcp home'),
                    pool+'config dhcp guest\n option interface lan\n',pool+' option master 1\n']:
            dhcp.write_text(bad)
            self.assertFalse(self.rpc('status').get('prepare'))
        self.assertEqual(lan.read_text(),net)
        self.assertEqual(dhcp.read_text(),bad)
        dhcp.write_text(pool.replace('server','disabled') + ' option ignore 1\n option dhcpv4 disabled\n option ndp disabled\n')
        self.assertTrue(self.rpc('status').get('prepared'))

    def test_skip_guidance_for_filtered_bridge(self):
        (self.root / 'etc/config/dhcp').write_text('config dhcp lan\n option interface lan\n')
        lan = self.root / 'etc/config/network'
        lan.write_text(lan.read_text() + ' option proto static\n option ipaddr 192.168.1.1/24\n'
                       'config device\n option type bridge\n option name br-lan\n option vlan_filtering 1\n')
        self.assertFalse(self.rpc('status').get('prepare'))

    def test_stock_single_cidr(self):
        net = self.root / 'etc/config/network'
        (self.root / 'etc/config/dhcp').write_text('config dhcp lan\n option interface lan\n')
        prefix = 'config interface lan\n option device br-lan\n option proto static\n'
        for kind in ['list', 'option']:
            net.write_text(prefix + f' {kind} ipaddr 192.168.1.1/24\n')
            self.assertEqual(self.rpc('status').get('prepare'), '192.168.1.1')
        for item in ['list ipaddr 192.168.1.1/24\n list ipaddr 192.168.3.1/24', 'list ipaddr 192.168.1.1/16',
                     'option ipaddr 192.168.1.1/24\n option netmask 255.255.0.0']:
            net.write_text(prefix + ' ' + item + '\n')
            self.assertFalse(self.rpc('status').get('prepare'))

    def test_setup_reads_wifi_interfaces_once(self):
        self.homes()
        self.program.write_text(self.program.read_text().replace("let radios = [], ports = []", "let count = 0, radios = [], ports = []").replace(
            "c.foreach('wireless', 'wifi-iface', w => {", "c.foreach('wireless', 'wifi-iface', w => { if (++count > 2) die('io');", 1))
        data = self.rpc('status')
        self.assertTrue(data['ok'], data)
        self.assertEqual(len(data['radios']), 2)

    def test_reuse_skips_guest_and_custom(self):
        args, original = self.homes()
        for extra in [' option disabled 1', ' option ifname custom0', ' option isolate 1',
                      ' option macfilter allow', ' option network guest', ' option encryption sae']:
            self.wifi.write_text(original + extra + '\n')
            self.assertFalse(self.rpc('status')['radios'][1]['reusable'], extra)
            self.assertFalse(self.rpc('preview', **args)['ok'], extra)

    def test_immortalwrt_stock(self):
        text = self.orig.split('config wifi-iface visitor')[0].replace(' option band 5g', ' option band 5g\n option disabled 1')
        text += 'config wifi-iface default_radio0\n option device radio0\n option mode ap\n option network lan\n option encryption none\n option ssid ImmortalWrt\n'
        self.wifi.write_text(text)
        self.assertFalse(self.rpc('preview', **dict(self.args, take=True))['ok'])
        self.assertTrue(self.rpc('preview', **dict(self.args, take=True, enable=True))['ok'])

    def test_stock_radios_require_consent(self):
        original = self.orig.split('config wifi-iface visitor')[0].replace(' option band 5g', ' option band 5g\n option disabled 1')
        original += 'config wifi-iface default_radio0\n option device radio0\n option mode ap\n option network lan\n option encryption none\n option ssid OpenWrt\n'
        self.wifi.write_text(original)
        self.assertFalse(self.rpc('preview', **dict(self.args, take=True))['ok'])
        args = dict(self.args, enable=True, take=True)
        self.assertTrue(self.rpc('apply', **args)['ok'])
        self.assertIn("option disabled '0'", self.wifi.read_text())
        self.assertNotIn("option encryption 'none'", self.wifi.read_text())
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), original)
        for bad in [original.replace('default_radio0','custom'),original.replace('OpenWrt','MyWiFi'),
                    original.replace('network lan','network guest'),original+' option isolate 1\n']:
            self.wifi.write_text(bad)
            self.assertFalse(self.rpc('preview', **args)['ok'])

    def homes(self, same=False):
        config = self.orig.split('config wifi-iface visitor')[0]
        for i, name in enumerate(['Main', 'Main' if same else 'Devices']):
            key = 'firstKey' if same or not i else 'secondKey'
            config += (f'config wifi-iface home{i}\n option mode ap\n option network lan\n'
                       f' option device radio{i}\n option ssid {name}\n option key {key}\n'
                       ' option encryption psk2+ccmp\n option wmm 1\n')
        self.wifi.write_text(config)
        return dict(self.args, role='controller', second='radio1', take=True, reuse=True,
                    ssid='', key=''), config

    def six(self, ssid='Main'):
        args, original = self.homes(True)
        original += ("config wifi-device radio6\n option type mac80211\n option band 6g\n option channel 37\n"
                     "config wifi-iface home6\n option device radio6\n option network lan\n option mode ap\n"
                     f" option ssid {ssid}\n option key firstKey\n option encryption sae\n option ieee80211w 2\n")
        self.wifi.write_text(original)
        return dict(args, third='radio6'), original

    def test_old_backend(self):
        args, _ = self.six()
        (self.root / 'usr/share/prplmesh/easymesh-6g').unlink()
        self.assertEqual(self.rpc('preview', **args).get('error'), 'radio')
        self.assertTrue(self.rpc('preview', **dict(args, third=''))['ok'])

    def test_tri_band(self):
        args, original = self.six()
        radios = self.rpc('status')['radios']
        self.assertEqual([r['band'] for r in radios], ['5g', '2g', '6g'])
        self.assertTrue(radios[2]['reusable'])
        v = self.rpc('preview', **args)
        self.assertEqual(v['plan']['networks'], ['Main'] * 3)
        self.assertNotIn('firstKey', json.dumps(v))
        self.assertTrue(self.rpc('apply', **args)['ok'])
        mesh = self.engine.read_text()
        self.assertIn("option mandatory_interfaces 'wlan0,wlan1,wlan2'", mesh)
        self.assertEqual(mesh.count('config bss_profile'), 2)
        self.assertIn("option bands '5g 2g'", mesh)
        self.assertIn("option bands '6g'", mesh)
        self.assertIn("option encryption 'sae'", mesh)
        six = self.wifi.read_text().split("config wifi-iface 'home6'")[1]
        for setting in ["encryption 'sae'", "ieee80211w '2'", "sae_pwe '1'", "multi_ap '3'", "wps_pushbutton '0'"]:
            self.assertIn(setting, six)
        self.assertNotIn('multi_ap_backhaul_key', six)
        self.assertIn("option channel '37'", self.wifi.read_text())
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), original)

    def test_six_backhaul(self):
        args, original = self.six()
        for policy in ['wireless', 'auto', 'wired']:
            request = dict(args, role='agent', policy=policy, radio='radio6', third='radio0')
            self.assertTrue(self.rpc('apply', **request)['ok'])
            mesh, wifi = self.engine.read_text(), self.wifi.read_text()
            self.assertIn("option mode_enabled 'WPA3-Personal'", mesh)
            self.assertIn("option backhaul_band '6GHz'", mesh)
            if policy == 'wired':
                self.assertNotIn('wlan0-sta', wifi)
                self.assertIn("option channel '37'", wifi)
            else:
                self.assertIn("option channel 'auto'", wifi)
                sta = wifi.split("config wifi-iface 'em_sta'")[1]
                for setting in ["device 'radio6'", "encryption 'sae'", "ieee80211w '2'", "sae_pwe '1'", "multi_ap_backhaul_sta '1'"]:
                    self.assertIn(setting, sta)
            self.assertTrue(self.rpc('rollback')['ok'])
            self.assertEqual(self.wifi.read_text(), original)
        self.assertTrue(self.rpc('apply', **dict(args, radio='radio6', second='', third=''))['ok'])
        (self.root / 'etc/easymesh/pending').rename(self.root / 'etc/easymesh/active')
        self.assertEqual(self.rpc('pair').get('error'), 'unsupported')

    def test_six_roaming_backhaul(self):
        args, original = self.six()
        for role in ['controller', 'agent']:
            request = dict(args, role=role, policy='wireless', radio='radio6', third='radio0', roaming=True)
            self.assertTrue(self.rpc('apply', **request)['ok'])
            mesh, wifi = self.engine.read_text(), self.wifi.read_text()
            for flag in ['ieee80211k', 'rrm_neighbor_report', 'rrm_beacon_report', 'bss_transition']:
                self.assertEqual(wifi.count(f"option {flag} '1'"), 3)
            for flag in ['client_11k_roaming', 'client_roaming', 'band_steering']:
                self.assertIn(f"option {flag} '1'", mesh)
            self.assertEqual(wifi.count("option mode 'ap'"), 3)
            self.assertEqual(mesh.count('option sta_iface'), int(role == 'agent'))
            self.assertIn("option backhaul_band '6GHz'", mesh)
            self.assertIn("option mode_enabled 'WPA3-Personal'", mesh)
            if role == 'agent':
                self.assertIn("option sta_iface 'wlan0-sta'", mesh.split("config wifi-device 'radio1'")[0])
                self.assertIn("option device 'radio6'", wifi.split("config wifi-iface 'em_sta'")[1])
            self.assertTrue(self.rpc('rollback')['ok'])
            self.assertEqual(self.wifi.read_text(), original)

    def test_backhaul_recovery(self):
        patch = (ENGINE / 'patches/600-6ghz.patch').read_text()
        recovery = patch.partition('+++ b/agent/src/beerocks/slave/tasks/controller_connectivity_task.cpp')[2].split('\n--- a/')[0]
        self.assertIn('-                db->device_conf.back_radio.ssid = it->credentials.front().ssid;', recovery)
        self.assertIn('-                    wsc_to_bwl_authentication(it->credentials.front().auth_type);', recovery)
        self.assertIn('radio->back.iface_name.empty()', recovery)
        self.assertIn('selected_iface_name = radio->back.iface_name;', recovery)

    def test_six_confirm(self):
        args, original = self.six()
        args.update(role='agent', radio='radio6', third='radio0', policy='wireless')
        self.assertTrue(self.rpc('apply', **args)['ok'])
        (self.root / 'var/run/easymesh.state').write_text('123 1 1 wireless 02:01:02:03:04:05 wlan0-sta\n')
        (self.root / 'proc/123').mkdir(parents=True)
        (self.root / 'proc/123/exe').symlink_to('/usr/libexec/prplmesh/bin/beerocks_agent')
        for name in ['wlan0','wlan1','wlan2','wlan0-sta']:
            port = self.root / 'sys/class/net/br-lan/brif' / name
            port.mkdir()
            (port / 'state').write_text('3\n')
        code = self.program.read_text().replace("fs.stat(run + 'hostapd/' + name)?.type == 'socket'", 'true')
        code = code.replace('return null; let p = fs.popen(',
            r"return 'Connected to xx\nfreq: 6135\n4addr: on\n'; let p = fs.popen(")
        for freq in ['5745','2412','6130','']:
            self.program.write_text(code.replace('6135', freq))
            self.assertEqual(self.rpc('confirm').get('error'), 'offline')
        self.program.write_text(code)
        third = self.root / 'sys/class/net/br-lan/brif/wlan2/state'
        third.write_text('4\n')
        self.assertEqual(self.rpc('confirm').get('error'), 'offline')
        third.write_text('3\n')
        self.assertTrue(self.rpc('confirm')['ok'])
        self.assertTrue(self.rpc('disable')['ok'])
        self.assertEqual(self.wifi.read_text(), original)

    def test_tri_split(self):
        args, original = self.six('Six')
        args.update(reuse=False, split=True, ssid='Five', key='firstKey', ssid2='Two', key2='secondKey',
                    ssid3='Six', key3='thirdKey')
        for bad, reason in [({'third':'radio1'}, 'radio'), ({'second':''}, 'credentials'),
                            ({'ssid3':'Two'}, 'duplicate'), ({'key3':''}, 'credentials'), ({'third':''}, 'credentials')]:
            self.assertEqual(self.rpc('preview', **dict(args, **bad)).get('error'), reason)
        self.assertTrue(self.rpc('apply', **args)['ok'])
        self.assertEqual(self.engine.read_text().count('config bss_profile'), 3)
        self.assertEqual(self.rpc('status')['plan']['networks'], ['Five','Two','Six'])
        self.assertNotIn('thirdKey', json.dumps(self.rpc('status')))
        self.assertTrue(self.rpc('rollback')['ok'])
        for bad in [original.replace('encryption sae', 'encryption psk2'), original.replace('home6', 'em_ap2').replace('mode ap','mode sta'),
                    original + ' option network guest\n', original + ' option ieee80211w 0\n']:
            self.wifi.write_text(bad)
            self.assertEqual(self.rpc('preview', **args).get('error'), 'radio')
        self.wifi.write_text(original.split('config wifi-iface home6')[0])
        self.assertTrue(self.rpc('apply', **dict(self.args, role='controller', radio='radio6'))['ok'])
        self.assertIn("option encryption 'sae'", self.wifi.read_text())

    def test_live_channels(self):
        self.homes(True)
        # Join by named AP, not by order, SSID or phy number. Never return netifd config.
        devices = {f'radio{i}': {'up': True, 'interfaces': [
            {'section': f'home{i}', 'ifname': f'phy3-ap{i}', 'config': {'key': 'private-key'}}]} for i in (0, 1)}
        dump = ('phy#3\n\tInterface phy3-ap1\n\t\ttype AP\n\t\tchannel 11 (2462 MHz), width: 20 MHz, center1: 2462 MHz\n'
                '\tInterface phy3-ap0\n\t\ttype AP\n\t\tchannel 149 (5745 MHz), width: 80 MHz, center1: 5775 MHz\n')
        code = self.program.read_text().replace('function capture(cmd) {', """function capture(cmd) {
            if (cmd == 'ubus -t 1 call network.wireless status') return fs.readfile(ROOT + '/net');
            if (cmd == 'timeout 1 iw dev') return fs.readfile(ROOT + '/iw');""")
        self.program.write_text(code)

        def readings(output=dump, net=None):
            (self.root / 'net').write_text(json.dumps(devices) if net is None else net)
            (self.root / 'iw').write_text(output)
            result = self.rpc('status')
            self.assertTrue(result['ok'])
            self.assertNotIn('private-key', json.dumps(result))
            return result.get('channels', {})

        both = {'radio0': {'channel': 149, 'width': '80'}, 'radio1': {'channel': 11, 'width': '20'}}
        self.assertEqual(readings(), both)
        self.six()
        devices['radio6'] = {'up': True, 'interfaces': [{'section':'home6','ifname':'phy3-ap6'}]}
        six = dump+'\tInterface phy3-ap6\n\t\ttype AP\n\t\tchannel 37 (6135 MHz), width: 320 MHz\n'
        self.assertEqual(readings(six), {**both, 'radio6':{'channel':37, 'width':'320'}})
        self.assertNotIn('radio6', readings(six.replace('6135', '5185')))
        self.assertNotIn('radio6', readings(six.replace('37 (6135', '36 (6130')))
        self.assertEqual(readings(six.replace('37 (6135', '2 (5935'))['radio6']['channel'], 2)
        del devices['radio6']
        self.assertEqual(readings(dump.replace('80 MHz', '80+80 MHz'))['radio0']['width'], '80+80')
        self.assertEqual(readings(dump.replace('20 MHz', '20 MHz (no HT)'))['radio1'], both['radio1'])
        self.assertEqual(readings(dump.replace('80 MHz', 'unknown'))['radio0'], {'channel': 149})
        self.assertNotIn('radio0', readings(dump.replace('5745', '6695')))
        self.assertNotIn('radio0', readings(dump.replace('type AP', 'type managed')))
        self.assertEqual(readings(net='{'), {})
        self.assertEqual(readings(''), {})
        devices['radio0']['interfaces'][0]['section'] = 'guest'
        devices['radio1']['up'] = False
        self.assertEqual(readings(), {})

    def test_reuse_local_aps(self):
        args, original = self.homes()
        status = self.rpc('status')
        self.assertTrue(all(r.get('reusable') for r in status['radios']))
        self.assertEqual(self.rpc('preview', **dict(args, take=False)).get('error'), 'take')
        preview = self.rpc('preview', **args)
        self.assertTrue(preview['ok'], preview)
        self.assertEqual(preview['plan']['networks'], ['Main', 'Devices'])
        self.assertEqual(self.wifi.read_text(), original)
        self.assertTrue(self.rpc('apply', **args, revision=preview['revision'])['ok'])
        for private in ['firstKey', 'secondKey']:
            self.assertNotIn(private, json.dumps([status, preview, self.rpc('status')]))
        wifi, engine = self.wifi.read_text(), self.engine.read_text()
        self.assertEqual(wifi.count("option encryption 'psk2+ccmp'"), 2)
        self.assertEqual(wifi.count("option wmm '1'"), 2)
        self.assertEqual(engine.count('config bss_profile'), 2)
        self.assertIn("option band_steering '0'", engine)
        for i, (name, key, band) in enumerate([('Main', 'firstKey', '5g'), ('Devices', 'secondKey', '2g')]):
            block = wifi.split(f"config wifi-iface 'home{i}'")[1].split('config ')[0]
            self.assertIn(f"option ssid '{name}'", block)
            self.assertIn(f"option key '{key}'", block)
            profile = engine.split('config bss_profile')[i+1]
            for option, value in [('ssid',name), ('key',key), ('bands',band)]:
                self.assertIn(f"option {option} '{value}'", profile)
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), original)

    def test_same_and_single_network(self):
        args, original = self.homes(True)
        self.assertTrue(self.rpc('apply', **args)['ok'])
        self.assertIn("option bands '5g 2g'", self.engine.read_text())
        self.assertEqual(self.engine.read_text().count('config bss_profile'), 1)
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertTrue(self.rpc('apply', **dict(args, second=''))['ok'])
        self.assertEqual(self.wifi.read_text().count("option multi_ap '3'"), 1)
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), original)

    def test_reuse_rejects_ambiguous_and_stale(self):
        args, original = self.homes()
        prior = self.rpc('preview', **args)
        self.assertTrue(prior['ok'], prior)
        self.wifi.write_text(original.replace('secondKey', 'otherKey'))
        self.assertEqual(self.rpc('apply', **args, revision=prior['revision']).get('error'), 'changed')
        for bad in [original.replace('psk2+ccmp', 'none'), original.replace('secondKey', 'short'),
                    original.replace('Devices', 'Main'), original.split('config wifi-iface home1')[0]]:
            self.wifi.write_text(bad)
            self.assertFalse(self.rpc('apply', **args)['ok'])
            self.assertEqual(self.wifi.read_text(), bad)
        self.wifi.write_text(original)
        for extra in [dict(ssid='Injected'),dict(key='unexpected'),dict(split=True),dict(key2='unexpected')]:
            self.assertFalse(self.rpc('preview', **dict(args, **extra))['ok'])

    def test_explicit_profiles_even_with_older_defaults(self):
        old = self.engine.read_text().replace("option use_explicit_bss_profiles '1'", "option use_explicit_bss_profiles '0'")
        self.engine.write_text(old)
        self.assertTrue(self.rpc('apply', **dict(self.args, role='controller'))['ok'])
        self.assertIn("option use_explicit_bss_profiles '1'", self.engine.read_text())
        self.assertNotIn('Visitors', self.engine.read_text())
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.engine.read_text(), old)

    def test_share_primary_without_export(self):
        args, original = self.homes()
        args.update(unify=True)
        self.assertTrue(self.rpc('apply', **args)['ok'])
        self.assertEqual(self.wifi.read_text().count("option ssid 'Main'"), 2)
        self.assertNotIn('secondKey', self.engine.read_text())
        self.assertTrue(self.rpc('rollback')['ok'])
        self.assertEqual(self.wifi.read_text(), original)
        for bad in [dict(reuse=False), dict(second='')]:
            self.assertFalse(self.rpc('preview', **dict(args, **bad))['ok'])

    def test_split_agent(self):
        self.wifi.write_text(self.orig.split('config wifi-iface visitor')[0])
        args = dict(self.args, second='radio1', split=True, ssid2='Other', key2='otherPass')
        for bad in [dict(second=''),dict(ssid2='Home'),dict(key2='bad'),dict(split=False)]:
            self.assertFalse(self.rpc('preview', **dict(args, **bad))['ok'])
        self.assertTrue(self.rpc('apply', **args)['ok'])
        wifi = self.wifi.read_text()
        self.assertIn("option ssid 'Other'", wifi)
        sta = wifi.split("config wifi-iface 'em_sta'")[1]
        self.assertIn("option ssid 'Home'", sta)
        self.assertNotIn('otherPass', sta)
        self.assertNotIn('otherPass', json.dumps(self.rpc('status')))
        self.assertTrue(self.rpc('rollback')['ok'])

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

    def test_running_agent_checks_only_its_uplink(self):
        self.assertTrue(self.rpc('apply', **self.args)['ok'])
        self.program.write_text(self.program.read_text().replace(
            "fs.lsdir(members)", "die('unexpected port scan')"))
        self.assertFalse(self.rpc('status')['blocked'])
        net = self.root / 'etc/config/network'
        original = net.read_text()
        net.write_text(original + 'config interface other\n option device eth2\n list ifname lan1.10\n')
        self.assertEqual(self.rpc('status')['issue'], 'port')
        self.assertEqual(self.rpc('confirm')['error'], 'port')
        net.write_text(original)
        (self.root / 'sys/class/net/br-lan/brif/lan1').rmdir()
        self.assertEqual(self.rpc('status')['issue'], 'port')
        self.assertEqual(self.rpc('confirm')['error'], 'port')
        self.assertTrue(self.rpc('rollback')['ok'])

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
        (net / 'br-lan/brif/wlan0/state').write_text('3\n')
        port = net / 'br-lan/brif/lan1/state'
        port.write_text('3\n')
        (net / 'lan1/carrier').write_text('1\n')
        code = self.program.read_text().replace("fs.stat(run + 'hostapd/' + name)?.type == 'socket'", 'true')
        code = code.replace('function capture(cmd) {', "function capture(cmd) { if (index(cmd, 'iw ') == 0) die('io');")
        self.program.write_text(code)
        self.assertTrue(self.rpc('status')['state']['ready'])
        for state in ['0','1','2','4','bad']:
            port.write_text(state+'\n')
            self.assertFalse(self.rpc('status')['state']['ready'],state)
            self.assertEqual(self.rpc('confirm').get('error'),'offline')
        port.write_text('3\n')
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

    def test_reserved_port_lists(self):
        net = self.root / 'etc/config/network'
        base = net.read_text() + 'config interface other\n'
        for field in ['device', 'ifname']:
            net.write_text(base + f' list {field} eth2\n list {field} lan1.10\n')
            self.assertNotIn('lan1', self.rpc('status')['ports'], field)
            self.assertEqual(self.rpc('preview', **self.args).get('error'), 'port')
        for fields in ['option device eth2\n option ifname lan1.10', 'list device lan1.10\n list ifname eth2']:
            net.write_text(base + ' ' + fields + '\n')
            self.assertEqual(self.rpc('preview', **self.args).get('error'), 'port')
        net.write_text(base + ' list ifname eth2\n')
        self.assertTrue(self.rpc('preview', **self.args)['ok'])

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

    def test_prplmesh_rc_common_reports_start_failure(self):
        source = Path(os.environ['OPENWRT_SOURCE'])
        rc = source / 'package/base-files/files/etc/rc.common'
        procd = source / 'package/system/procd/files/procd.sh'
        jshn = Path(os.environ['OPENWRT_TOOLS']) / 'share/libubox/jshn.sh'
        for name in ('lib/functions', 'usr/share/libubox', 'var/lock', 'bin'):
            (self.root / name).mkdir(parents=True)
        (self.root / 'lib/functions.sh').write_text(r'''
list_contains() { eval "local list=\${$1}"; case " $list " in *" $2 "*) return 0;; *) return 1;; esac; }
uci_get() { printf '%s\n' "$4"; }
config_load() {
    [ "$1" = prplmesh ] && [ "$FAULT" != read ] || return 1
    CONFIG_config_enabled="$ENABLED"
    CONFIG_config_management_mode=Multi-AP-Controller-and-Agent
    CONFIG_config_mandatory_interfaces=wlan0,wlan1
}
config_get() { eval "export -n $1=\${CONFIG_${2}_${3}}"; }
''')
        (self.root / 'lib/functions/service.sh').touch()
        (self.root / 'lib/functions/procd.sh').symlink_to(procd)
        (self.root / 'usr/share/libubox/jshn.sh').symlink_to(jshn)
        ubus = self.root / 'ubus'
        ubus.write_text('''#!/bin/sh
case "$1:$2:$3" in
call:service:delete)
    printf '%s\\n' "$4"
    [ "$FAULT" = no-service ] && exit 4
    [ "$FAULT" != ubus ] || exit 7 ;;
call:service:list)
    if [ "$FAULT" = no-service ]; then printf '{}\\n'; else printf '{"prplmesh":{}}\\n'; fi ;;
call:service:set)
    printf '%s\\n' "$4"
    [ "$FAULT" != ubus ] || exit 7 ;;
*) exit 2 ;;
esac
''')
        ubus.chmod(0o755)
        for program in ('beerocks_controller', 'beerocks_agent', 'ieee1905_transport'):
            dummy = self.root / 'bin' / program
            dummy.write_text('#!/bin/sh\nexit 99\n')
            dummy.chmod(0o755)
        src = (ENGINE / 'files/prplmesh.init').read_text()
        init = self.root / 'prplmesh'
        init.write_text(src.replace('PRPLMESH_DIR=/usr/libexec/prplmesh', 'PRPLMESH_DIR="$IPKG_INSTROOT"'))
        for act in ('start', 'reload'):
            for fault, enabled in [('', '1'), ('ubus', '1'), ('missing', '1'), ('', '0'), ('read', '1'), ('', 'invalid')]:
                with self.subTest(action=act, fault=fault, enabled=enabled):
                    (self.root / 'bin/beerocks_agent').chmod(0o644 if fault == 'missing' else 0o755)
                    run = subprocess.run(['busybox', 'ash', str(rc), str(init), act],
                                         env=dict(os.environ, IPKG_INSTROOT=str(self.root), FAULT=fault,
                                                  ENABLED=enabled, PATH=str(self.root) + ':' + os.environ['PATH']),
                                         capture_output=True, text=True, timeout=10)
                    if fault in ('missing', 'read') or enabled == 'invalid':
                        self.assertNotEqual(run.returncode, 0, run.stderr)
                        self.assertEqual(run.stdout, '', 'preparation failure must not replace the service')
                    else:
                        self.assertEqual(run.returncode, 7 if fault == 'ubus' else 0, run.stderr)
                        request = json.loads(run.stdout)
                        self.assertEqual(set(request['instances']), {'agent', 'controller', 'transport'} if enabled == '1' else set())
                        self.assertEqual(len(request['triggers']), 3)
        for act, fault, status in [('stop', '', 0), ('stop', 'ubus', 7), ('stop', 'no-service', 0),
                                   ('restart', 'ubus', 7), ('restart', '', 0)]:
            with self.subTest(action=act, fault=fault):
                run = subprocess.run(['busybox', 'ash', str(rc), str(init), act],
                                     env=dict(os.environ, IPKG_INSTROOT=str(self.root), FAULT=fault, ENABLED='1',
                                              PATH=str(self.root) + ':' + os.environ['PATH']),
                                     capture_output=True, text=True, timeout=10)
                self.assertEqual(run.returncode, status, run.stderr)
                requests = [json.loads(line) for line in run.stdout.splitlines()]
                self.assertEqual(requests[0], {'name': 'prplmesh'})
                if act == 'restart' and status == 0:
                    self.assertEqual(set(requests[1]['instances']), {'agent', 'controller', 'transport'})
                else:
                    self.assertEqual(len(requests), 1, 'do not start after an unconfirmed stop')

    def test_startup_config_reads(self):
        script = (ENGINE / 'files/prplmesh.init').read_text()
        wait = script.split('register_process agent /bin/sh -c ', 1)[1].split('service_triggers()', 1)[0]
        self.assertNotIn('uci -q', wait)
        self.assertNotIn('seq 1 30', wait)
        self.assertIn('prplmesh-agent "$aps" "$sta"', wait)

    def test_agent_waits_only_for_required_sockets(self):
        script = (ENGINE / 'files/prplmesh.init').read_text()
        harness = r'''
config_load() { :; }
config_get() { eval "$1=\${${3}_value}"; }
enabled_value=1 management_mode_value=Multi-AP-Agent mandatory_interfaces_value=wlan0
station_value=wlan0-sta backhaul_wire_discovery_mode_value=$1
register_process() {
    [ "$1" = agent ] || return 0
    shift
    "$@"
}
export PRPLMESH_DIR=$2
prepare_instances
'''
        (self.root / 'bin').mkdir()
        for name, result in [('beerocks_agent', 0), ('ieee1905_transport', 1)]:
            exe = self.root / 'bin' / name
            exe.write_text(f'#!/bin/sh\nexit {result}\n')
            exe.chmod(0o755)
        script = script.replace('/var/run/', './').replace('/sys/class/net/', './')
        script = script.replace('sleep 2', 'exit 42')

        def check(mode, result):
            run = subprocess.run(['busybox', 'ash', '-c', script + harness, 'test', mode, self.root],
                                 cwd=self.root, timeout=3)
            self.assertEqual(run.returncode, result, mode)

        check('StaticList', 42)
        def add_socket(path):
            # Relative paths keep socket names short even with a long TMPDIR.
            with chdir(self.root), socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
                Path(path).parent.mkdir()
                sock.bind(path)

        add_socket('hostapd/wlan0')
        check('StaticList', 42)  # An AP alone must not drop the future backup STA.
        (self.root / 'wlan0-sta').mkdir()
        check('StaticList', 0)
        check('WirelessOnly', 42)
        add_socket('wpa_supplicant/wlan0-sta')
        check('WirelessOnly', 0)

    def test_client_sweep_and_control_timeout(self):
        stock = (ENGINE / 'patches/100-stock-openwrt.patch').read_text()
        for mac, check in [('sta_mac', 'if (!associated)'),
                           ('m_prev_client_mac', 'if (text.find("connected_time=")')]:
            with self.subTest(mac=mac):
                self.assertLess(stock.index(check), stock.index(f'm_handled_clients.insert({mac})'))
        request = stock.split('+int wpa_ctrl_request(', 2)[2].split('+static int wpa_ctrl_attach_helper', 1)[0]
        setup, loop = request.split('for (;;)', 1)
        self.assertIn('clock_gettime(CLOCK_MONOTONIC, &deadline)', setup)
        self.assertIn('deadline.tv_sec - now.tv_sec', loop)
        self.assertIn('send(ctrl->s, cmd, cmd_len, MSG_DONTWAIT)', request)
        self.assertIn('recv(ctrl->s, reply, *reply_len, MSG_DONTWAIT)', request)

    def test_recipe(self):
        self.assertIn('PKG_BUILD_DIR:=$(BUILD_DIR)/prplMesh-$(PKG_VERSION)', (ENGINE / 'Makefile').read_text())
        self.assertIn('ucode-mod-digest', (PACKAGE / 'Makefile').read_text())

    def test_backend(self):
        patches = ''.join(path.read_text() for path in sorted((ENGINE / 'patches').glob('*.patch')))
        additions = '\n'.join(line[1:] for line in patches.splitlines() if line.startswith('+'))
        for value in ['WirelessOnly', 'easymesh.state', 'selected_iface_name', 'controller_connected',
                      'SCAN TYPE=ONLY', 'SCAN_RESULTS', 'multi_ap_backhaul_sta', 'NL80211_ATTR_4ADDR',
                      'wan_monitor::ELinkState::eDown', 'get_4addr_mode()', 'SELECT_NETWORK',
                      'sta_wlan_hal->attach(false)', 'wpa_ctrl_event->connect_step()',
                      '"ATTACH", 6, MSG_DONTWAIT', 'if (attach_expired())',
                      'std::free(err_buf)', 'uci_free_context(ctx)', 'WiFiSec::WPA3_PSK',
                      'requested_band == eFreqType::FREQ_6G', 'WSC_AUTH_SAE', '"sae_pwe", "1"',
                      '"GET_NETWORK " + id + " ieee80211w"', 'NL80211_CHAN_WIDTH_320',
                      'channels_table[2] = {{beerocks::BANDWIDTH_20, {2, {2, 2}}}}',
                      'beerocks::BANDWIDTH_320_1', 'beerocks::BANDWIDTH_320_2',
                      'resolve_320mhz(if_info.channel, if_info.frequency_center1)',
                      'resolve_320mhz(channel, center_freq)']:
            with self.subTest(contract=value):
                self.assertTrue(value in additions, value)


if __name__ == '__main__':
    unittest.main()
