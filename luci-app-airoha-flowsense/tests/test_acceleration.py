"""Isolated real BusyBox/jshn/UCI tests; every kernel/service path is redirected."""
import json
import os
import re
from contextlib import contextmanager
import fcntl
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
TOOLS = Path(os.environ.get('OPENWRT_TOOLS', '/opt/test-tools/openwrt'))


class AccelerationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = Path(self.tmp.name)
        for p in ('proc/sys/net/bridge', 'sys/class/net/br-lan/bridge', 'sys/kernel/debug/ppe',
                  'etc/sysctl.d', 'etc/config', 'var/run', 'tmp', 'bin', 'delta', 'override'):
            (self.d / p).mkdir(parents=True, exist_ok=True)
        # Exercise embedded applets, not GNU host utilities hidden in PATH.
        busybox = shutil.which('busybox')
        assert busybox, 'BusyBox is required'
        self.busybox = busybox
        for applet in subprocess.check_output([self.busybox, '--list'], text=True).splitlines():
            (self.d / 'bin' / applet).symlink_to(self.busybox)
        # flock is an explicit package dependency, not an assumed ash applet.
        flock = shutil.which('flock')
        assert flock, 'native flock is required'
        (self.d / 'bin/flock').unlink(missing_ok=True)
        (self.d / 'bin/flock').symlink_to(flock)
        self.keys = ['call-iptables', 'call-ip6tables', 'call-arptables', 'filter-vlan-tagged',
                     'filter-pppoe-tagged', 'pass-vlan-input-dev']
        for k in self.keys:
            self.knob(k).write_text('1\n')
        (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text('1\n')
        self.config = self.d / 'etc/config/firewall'
        self.config.write_text("config defaults\n option flow_offloading '1'\n option flow_offloading_hw '1'\n")
        self.conf('11-br-netfilter.conf').write_text(''.join('net.bridge.bridge-nf-' + k + '=0\n' for k in self.keys[:3]))
        self.conf('12-apmode-offload.conf').write_text(''.join('net.bridge.bridge-nf-' + k + '=1\n' for k in self.keys[:3] + ['pass-vlan-input-dev']))
        self.conf('14-vlan-offload.conf').write_text('net.bridge.bridge-nf-filter-vlan-tagged=1\n')
        self.conf('15-pppoe-offload.conf').write_text('net.bridge.bridge-nf-filter-pppoe-tagged=1\n')
        self.hw = self.d / 'hardware'
        self.hw.write_text('1')
        self.script('uci', '#!/bin/sh\ncase "$*" in *" -c "*|-c*) exec ' + str(TOOLS / 'bin/uci') + ' "$@";; esac\nexec ' + str(TOOLS / 'bin/uci') + ' -c ' + str(self.d / 'etc/config') + ' -C ' + str(self.d / 'override') + ' -t ' + str(self.d / 'delta') + ' "$@"\n')
        self.script('nft', '#!/usr/bin/python3\nimport json,os\nfrom pathlib import Path\nif os.getenv("NFT_FAIL"): exit(1)\nprint(json.dumps({"nftables":[{"flowtable":{"family":"inet","table":"fw4","name":"ft","flags":["offload"] if Path("' + str(self.hw) + '").read_text()=="1" else []}}]}))\n')
        self.script('restart', '#!/bin/sh\nprintf restart >> "' + str(self.d / 'restarts') + '"\nif [ "$RESTART_FAIL" = 1 ] && [ ! -e "' + str(self.d / 'failed') + '" ]; then touch "' + str(self.d / 'failed') + '"; exit 1; fi\n[ "$STALE_HW" != 1 ] || exit 0\nuci -q get firewall.@defaults[0].flow_offloading_hw > "' + str(self.hw) + '"\n# strip newline for fixture\ntr -d "\\n" < "' + str(self.hw) + '" > "' + str(self.hw) + '.new"; mv "' + str(self.hw) + '.new" "' + str(self.hw) + '"\n')
        self.env = dict(os.environ, LD_LIBRARY_PATH=str(TOOLS / 'lib'), PATH=str(self.d / 'bin') + ':' + str(TOOLS / 'bin'))
        # Rewrite runtime paths once, before injecting fixture executable paths.
        import re
        source = (ROOT / 'root/usr/libexec/flowsense-acceleration.sh').read_text()
        source = source.replace('/usr/share/libubox/jshn.sh', str(TOOLS / 'share/libubox/jshn.sh'))
        source = source.replace('/etc/init.d/firewall restart', 'fixture_restart')
        source = re.sub(r'/(?:proc|sys|etc|var|tmp)/', lambda m: str(self.d) + m[0], source)
        source = source.replace('fixture_restart', str(self.d / 'bin/restart'))
        rpc = (ROOT / 'root/usr/libexec/rpcd/luci.airoha_flowsense').read_text()
        # BusyBox builds may prefer embedded applets over PATH. Bind commands
        # intercepted by these tests explicitly, preserving their real applets
        # through the private bin symlinks when no fault/counting stub is used.
        rpc = ''.join(name + '() { "' + str(self.d / 'bin' / name) + '" "$@"; }\n'
                      for name in ('awk', 'cat', 'cp', 'date')) + rpc
        rpc = rpc.replace('/usr/libexec/flowsense-common.sh', str(ROOT / 'root/usr/libexec/flowsense-common.sh'))
        rpc = rpc.replace('/usr/libexec/flowsense-acceleration.sh', str(self.d / 'acc.sh'))
        (self.d / 'acc.sh').write_text(source)
        (self.d / 'rpc').write_text(rpc)

    def script(self, name, body):
        p = self.d / 'bin' / name
        p.unlink(missing_ok=True)  # Never overwrite the BusyBox symlink target.
        p.write_text(body)
        p.chmod(0o755)

    def knob(self, name):
        return self.d / 'proc/sys/net/bridge' / ('bridge-nf-' + name)

    def conf(self, name):
        return self.d / 'etc/sysctl.d' / name

    def call(self, method='getAcceleration', payload=None, **env):
        # uhttpd injects the authenticated session into the ubus arguments;
        # rpcd plugin.c forwards the complete object to stdin, without a newline.
        request = dict(payload or {}, ubus_rpc_session='0123456789abcdef0123456789abcdef')
        p = subprocess.run([self.busybox, 'ash', str(self.d / 'rpc'), 'call', method],
                           input=json.dumps(request), text=True, capture_output=True,
                           env=dict(self.env, **env), timeout=15)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def save(self, **values):
        return self.call('setAcceleration', dict(dict.fromkeys(('hardware', 'vlan', 'pppoe', 'ap'), -1), **values))

    def test_hardware_config_accepts_native_firewall_boolean_aliases(self):
        for sw, hw, configured in [('yes','true',True), ('on','1',True), ('off','yes',False),
                                   ('true','no',False), ('yes','false',False), ('invalid','yes',None)]:
            with self.subTest(sw=sw, hw=hw):
                self.config.write_text(f"config defaults\n option flow_offloading '{sw}'\n option flow_offloading_hw '{hw}'\n")
                self.assertIs(self.call()['hardware']['configured'], configured)

    def test_hardware_rule_readback_without_ppe_debugfs(self):
        (self.d / 'sys/kernel/debug/ppe').rmdir()
        before = self.config.read_bytes(), self.config.stat().st_mtime_ns
        self.assertEqual(self.call()['hardware'], dict(supported=None, enabled=True, configured=True))
        self.assertEqual(self.call(NFT_FAIL='1')['hardware'], dict(supported=None, enabled=None, configured=True))
        self.assertEqual((self.config.read_bytes(), self.config.stat().st_mtime_ns), before)
        self.assertFalse((self.d / 'restarts').exists())

    def snapshot(self):
        return {str(p.relative_to(self.d)): p.read_bytes() for base in ('etc', 'proc')
                for p in (self.d / base).rglob('*') if p.is_file()}

    @contextmanager
    def held_lock(self, name):
        # This is a real kernel flock, contending with the handler's native
        # executable on the same inode. Presence alone is never contention.
        with (self.d / ('var/run/flowsense-' + name + '.flock')).open('a') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def assert_lock_available(self, name):
        lock = self.d / ('var/run/flowsense-' + name + '.flock')
        self.assertTrue(lock.is_file())
        result = subprocess.run([str(self.d / 'bin/flock'), '-n', str(lock), 'true'],
                                env=self.env, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)

    def official_inet(self):
        # Source-derived official fw4 boundary, not real nft/kernel execution.
        self.script('nft', '''#!/usr/bin/python3
import json, os, sys
from pathlib import Path
a = sys.argv[1:]
if os.getenv('NFT_FAIL'): exit(1)
if a == ['-j', 'list', 'flowtables']:
    entries = [{'flowtable': {'family': 'inet', 'table': 'fw4', 'name': 'ft'}}] if Path(HARDWARE).read_text().strip() == '1' else []
    print(json.dumps({'nftables': entries}))
else:
    assert a == ['list', 'flowtable', 'inet', 'fw4', 'ft']
    if 'TEXT_REPLY' in os.environ:
        print(os.environ['TEXT_REPLY'])
        exit(0)
    if os.getenv('TEXT_FAIL'): exit(1)
    print('table inet fw4 {\\n flowtable ft {\\n  flags offload;\\n }\\n}')
'''.replace('HARDWARE', repr(str(self.hw))))

    def test_status_reads_runtime_only(self):
        log = self.d / 'configuration-reads'
        for tool in ('awk', 'uci'):
            command = (self.d / 'bin/uci').read_text() if tool == 'uci' else f'exec "{self.busybox}" awk "$@"\n'
            self.script(tool, f'#!/bin/sh\necho {tool} >> "{log}"\n' + command)
        for failure in (False, True):
            if failure:
                (self.d / 'sys/kernel/debug/ppe').rmdir()
                self.knob('filter-pppoe-tagged').unlink()
                self.knob('filter-vlan-tagged').write_text('0\n')
            env = {'NFT_FAIL': '1'} if failure else {}
            full = self.call(**env)
            self.assertEqual(set(log.read_text().split()), {'awk', 'uci'})
            log.unlink()
            expected = {k: dict(enabled=v['enabled'], supported=v['supported']) for k, v in full.items()}
            self.assertEqual(self.call('getAccelerationStatus', **env), expected)
            self.assertFalse(log.exists(), 'status must skip persistent sysctl and firewall configuration')

    def test_acceleration_config_is_scanned_once_per_snapshot(self):
        trace = self.d / 'awk-calls'
        self.script('awk', '#!/bin/sh\nprintf x >> "' + str(trace) + '"\nexec "' + self.busybox + '" awk "$@"\n')
        final = self.d / 'etc/sysctl.conf'
        for filtering in (0, 1):
            (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text(str(filtering))
            for value, expected in (('0', False), ('invalid', None), ('1', True)):
                with self.subTest(filtering=filtering, value=value):
                    self.conf('99-override.conf').write_text('net.bridge.bridge-nf-filter-vlan-tagged=0\n')
                    final.write_text(' net/bridge/bridge-nf-filter-vlan-tagged = ' + value + ' # final override\n')
                    trace.write_text('')
                    before = self.snapshot()
                    result = self.call()
                    self.assertIs(result['vlan']['configured'], expected)
                    self.assertIs(result['ap']['configured'], expected if filtering else True)
                    self.assertIs(result['pppoe']['configured'], True)
                    self.assertEqual(trace.read_text(), 'x', 'one acceleration snapshot must scan sysctl files once')
                    self.assertEqual(self.snapshot(), before)
        # A failed scan must not leak partial output or trigger per-key retries.
        self.script('awk', '#!/bin/sh\nprintf x >> "' + str(trace) + '"\nprintf "filter-vlan-tagged=1\\n"\nexit 1\n')
        trace.write_text('')
        result = self.call()
        for key in ('vlan', 'pppoe', 'ap'):
            self.assertIsNone(result[key]['configured'])
        self.assertEqual(trace.read_text(), 'x')

    def test_sysctl_scan_preserves_filenames_and_ignores_nonfiles(self):
        self.assertIs(self.call()['vlan']['configured'], True)
        directory = self.conf('98-not-a-file.conf')
        directory.mkdir()
        with self.subTest('boot ignores directories'):
            self.assertIs(self.call()['vlan']['configured'], True)
        directory.rmdir()

        override = self.conf('99 local policy.conf')
        override.write_text('net.bridge.bridge-nf-filter-vlan-tagged=0\n')
        before = self.snapshot()
        with self.subTest('boot honors filenames with spaces'):
            result = self.call()
            self.assertIs(result['vlan']['configured'], False)
            self.assertIs(result['ap']['configured'], False)
            self.assertIs(result['pppoe']['configured'], True)
        with self.subTest('Apply uses the same precedence'):
            self.assertEqual(self.save(vlan=1), dict(success=False, error='apply'))
            self.assertEqual(self.snapshot(), before)

        (self.d / 'etc/sysctl.conf').write_text('net.bridge.bridge-nf-filter-vlan-tagged=1\n')
        self.assertIs(self.call()['vlan']['configured'], True)

    def test_status_process_budget(self):
        trace = self.d / 'process.trace'
        for filtering in ('0', '1'):
            (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text(filtering)
            result = subprocess.run([shutil.which('strace'), '-f', '-qq', '-e', 'trace=process', '-o', str(trace),
                                     self.busybox, 'ash', str(self.d / 'rpc'), 'call', 'getAccelerationStatus'],
                                    input='{}', text=True, capture_output=True, env=self.env, timeout=15, check=True)
            self.assertEqual(json.loads(result.stdout), self.call('getAccelerationStatus'))
            children = re.findall(r'\b(?:clone3?|v?fork)\(.*(?:= [1-9]\d*|<unfinished \.\.\.>)', trace.read_text())
            self.assertGreater(len(children), 0)
            print(f'getAccelerationStatus filtering={filtering}: {len(children)} children')
            with self.subTest(filtering=filtering):
                self.assertLessEqual(len(children), 4, 'aggregate bridge bits in the reader shell')

    def test_ap_unknown_takes_priority_over_false(self):
        for first, second in [('0', '?'), ('?', '0'), ('0', '1')]:
            self.knob('call-iptables').write_text(first)
            self.knob('call-ip6tables').write_text(second)
            ap = self.call('getAccelerationStatus')['ap']
            self.assertIs(ap['enabled'], False if second == '1' else None)
        (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text('?')
        self.assertIsNone(self.call('getAccelerationStatus')['ap']['enabled'])

    def test_runtime_snapshot_reads_each_file_once_without_cat(self):
        log = self.d / 'runtime-reads'
        self.script('cat', '#!/bin/sh\nprintf "cat\\n" >> "' + str(log) + '"\nexec "' + self.busybox + '" cat "$@"\n')
        source = (self.d / 'acc.sh').read_text()
        # Instrument shell redirections as well as external commands.
        source = source.replace('acc_bit_file() {', 'acc_bit_file() { printf "read %s\\n" "$1" >> "' + str(log) + '";')
        (self.d / 'acc.sh').write_text(source)
        for filtering in ('0', '1'):
            (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text(filtering + '\n')
            log.write_text('')
            before = self.snapshot()
            result = self.call()
            self.assertTrue(result['ap']['enabled'])
            self.assertEqual(self.snapshot(), before)
            calls = log.read_text().splitlines()
            self.assertNotIn('cat', calls)
            self.assertEqual(len(calls), 7, calls)
            self.assertEqual(len(set(calls)), 7, 'each of six knobs and bridge filtering read once')
        # Every request must observe newly changed, malformed or missing values.
        for value, expected in [('0', False), ('1', True), ('1\n\n', True), ('1\n0\n', None), (' 1\n', None), ('', None)]:
            self.knob('filter-pppoe-tagged').write_text(value)
            self.assertIs(self.call()['pppoe']['enabled'], expected)
        self.knob('filter-pppoe-tagged').unlink()
        self.assertFalse(self.call()['pppoe']['supported'])
        self.assertIsNone(self.call()['pppoe']['enabled'])

    def test_official_inet_only_and_missing_interfaces(self):
        self.official_inet()
        for value in (0, 1, 0, 1):
            self.assertEqual(self.save(hardware=value), {'success': True})
            self.assertIs(self.call()['hardware']['enabled'], bool(value))
            self.assertIs(self.call()['hardware']['configured'], bool(value))
        self.assertIsNone(self.call(TEXT_FAIL='1')['hardware']['enabled'])
        for key in self.keys:
            self.knob(key).unlink()
        for name in ('vlan', 'pppoe', 'ap'):
            self.assertIs(self.call()[name]['supported'], False)
            self.assertIsNone(self.call()[name]['enabled'])
        before = self.snapshot()
        self.assertEqual(self.save(vlan=1), {'success': False, 'error': 'unsupported'})
        self.assertEqual(self.snapshot(), before)

    def native_bridge(self):
        # Native fw4 boundary model, not a kernel or full-render fixture.
        self.script('nft', '''#!/usr/bin/python3
import json, os, sys
from pathlib import Path
if os.getenv('NFT_FAIL'): exit(1)
state = Path(HARDWARE).read_text().strip()
a = sys.argv[1:]
if a == ['-j', 'list', 'flowtables']:
    tables = [('inet', 'ft'), ('bridge', 'fb')] if state == '1' else []
    if os.getenv('STALE_BRIDGE') and state == '0': tables = [('bridge', 'fb')]
    print(json.dumps({'nftables': [{'flowtable': {'family': f, 'table': 'fw4', 'name': n}} for f, n in tables]}))
else:
    assert a in (['list', 'flowtable', 'inet', 'fw4', 'ft'], ['list', 'flowtable', 'bridge', 'fw4', 'fb'])
    if os.getenv('TEXT_FAIL'): exit(1)
    print('table %s fw4 {' % a[2])
    print(' flowtable %s {' % a[4])
    print('  flags offload;')
    print(' }')
    print('}')
'''.replace('HARDWARE', repr(str(self.hw))))
        self.script('restart', '''#!/bin/sh
printf 'firewall\n' >> "EVENTS"
if [ "$RESTART_FAIL" = always ]; then exit 1; fi
if [ "$RESTART_FAIL" = 1 ] && [ ! -e "FAILED" ]; then touch "FAILED"; exit 1; fi
sw=$(uci -q get firewall.@defaults[0].flow_offloading)
hw=$(uci -q get firewall.@defaults[0].flow_offloading_hw)
value=0
[ "$sw:$hw" != 1:1 ] || value=1
printf %s "$value" > "HARDWARE"
'''.replace('EVENTS', str(self.d / 'events')).replace('FAILED', str(self.d / 'failed')).replace('HARDWARE', str(self.hw)))

    def test_native_bridge_enable_disable_and_cleanup(self):
        self.native_bridge()
        for value in (0, 1, 0):
            self.assertEqual(self.save(hardware=value), {'success': True})
            state = self.call()['hardware']
            self.assertIs(state['enabled'], bool(value))
            self.assertIs(state['configured'], bool(value))
            for key in ('flow_offloading', 'flow_offloading_hw'):
                self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), 'get',
                    'firewall.@defaults[0].' + key], env=self.env).strip(), str(value).encode())
            tables = json.loads(subprocess.check_output([str(self.d / 'bin/nft'), '-j', 'list', 'flowtables'], env=self.env))
            self.assertEqual([x['flowtable']['name'] for x in tables['nftables']], ['ft', 'fb'] if value else [])
        self.assertEqual((self.d / 'events').read_text().splitlines(), ['firewall'] * 3)

    def test_native_bridge_firewall_failure_and_rollback(self):
        self.native_bridge()
        before = self.snapshot()
        for mode, error in (('1', 'apply'), ('always', 'rollback')):
            with self.subTest(mode=mode):
                result = self.call('setAcceleration', dict(hardware=0, vlan=-1, pppoe=-1, ap=-1), RESTART_FAIL=mode)
                self.assertEqual(result, {'success': False, 'error': error})
                self.assertEqual(self.snapshot(), before)
                self.assertEqual(self.hw.read_text(), '1')

    def test_native_bridge_stale_table_rejects_disable(self):
        self.native_bridge()
        before = self.snapshot()
        result = self.call('setAcceleration', dict(hardware=0, vlan=-1, pppoe=-1, ap=-1), STALE_BRIDGE='1')
        self.assertEqual(result, {'success': False, 'error': 'apply'})
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.hw.read_text(), '1')
        self.assertEqual((self.d / 'events').read_text().splitlines(), ['firewall'] * 2)

    def test_native_bridge_noop_sysctl_only_and_unknown(self):
        self.native_bridge()
        self.assertEqual(self.save(hardware=1), {'success': True})
        self.assertEqual(self.save(pppoe=0), {'success': True})
        self.assertFalse((self.d / 'events').exists())
        self.assertIsNone(self.call(TEXT_FAIL='1')['hardware']['enabled'])

    def test_w1700k_bridge_family_readback(self):
        self.script('nft', '#!/usr/bin/python3\nimport json,os,sys\nfrom pathlib import Path\nassert sys.argv[1:] == ["-j","list","flowtables"]\nif os.getenv("NFT_FAIL"): exit(1)\nprint(json.dumps({"nftables":[{"flowtable":{"family":"bridge","table":"fw4","name":"fb","flags":["offload"] if Path("' + str(self.hw) + '").read_text()=="1" else []}}]}))\n')
        self.assertTrue(self.call()['hardware']['enabled'])
        for value in (0, 1):
            self.assertEqual(self.save(hardware=value), {'success': True})
            self.assertIs(self.call()['hardware']['enabled'], bool(value))
        self.assertIsNone(self.call(NFT_FAIL='1')['hardware']['enabled'])

    def test_real_w1700k_nft_json_omits_flags(self):
        fixture = ROOT / 'tests/fixtures/w1700k-nft-1.1.6-flowtables.json'
        script = '''#!/usr/bin/python3
import os,sys
from pathlib import Path
a=sys.argv[1:]
if a == ['-j','list','flowtables']:
    print(Path(FIXTURE).read_text())
else:
    assert a in (['list','flowtable','inet','fw4','ft'], ['list','flowtable','bridge','fw4','br_offload'])
    if os.getenv('TEXT_FAIL'): exit(1)
    print('table %s fw4 {' % a[2])
    print(' flowtable %s {' % a[4])
    print('  hook ingress priority filter;')
    if Path(HARDWARE).read_text() == '1': print('  flags offload;')
    print(' }')
    print('}')
'''
        self.script('nft', script.replace('FIXTURE', repr(str(fixture))).replace('HARDWARE', repr(str(self.hw))))
        self.assertTrue(self.call()['hardware']['enabled'])
        for value in (0, 1):
            self.assertEqual(self.save(hardware=value), {'success': True})
            self.assertIs(self.call()['hardware']['enabled'], bool(value))
        self.assertIsNone(self.call(TEXT_FAIL='1')['hardware']['enabled'])

        # A failed parser may emit a plausible bit before exiting nonzero.
        for output, code in (('0', 1), ('1', 1), ('', 0), ('bad', 0)):
            with self.subTest(output=output, code=code):
                self.script('awk', f'#!/bin/sh\ncat >/dev/null\nprintf "{output}"\nexit {code}\n')
                self.assertIsNone(self.call('getAccelerationStatus')['hardware']['enabled'])
        self.script('awk', f'#!/bin/sh\nexec "{self.busybox}" awk "$@"\n')
        self.assertIs(self.call('getAccelerationStatus')['hardware']['enabled'], True)

    def test_incomplete_flowtable_readback_is_not_off(self):
        self.official_inet()
        self.assertTrue(self.call('getAccelerationStatus')['hardware']['enabled'])
        before = self.snapshot()
        for reply in ('', 'table inet fw4 {\n flowtable ft {\n  flags offload;',
                      'table inet fw4 {\n flowtable other {\n }\n}'):
            with self.subTest(reply=reply):
                self.assertIsNone(self.call('getAccelerationStatus', TEXT_REPLY=reply)['hardware']['enabled'])
                self.assertIsNone(self.call(TEXT_REPLY=reply)['hardware']['enabled'])
                payload = dict(hardware=0, vlan=-1, pppoe=-1, ap=-1)
                self.assertEqual(self.call('setAcceleration', payload, TEXT_REPLY=reply),
                                 {'success': False, 'error': 'read'})
                self.assertEqual(self.snapshot(), before)
                self.assertFalse((self.d / 'restarts').exists())

    def test_hardware_ruleset_scope(self):
        for entries, expected in [([], False),
                ([{'family': 'bridge', 'table': 'other', 'flags': ['offload']}], False),
                ([{'family': 'inet', 'table': 'fw4', 'flags': []},
                  {'family': 'bridge', 'table': 'fw4', 'flags': ['offload']}], True)]:
            data = json.dumps({'nftables': [{'flowtable': e} for e in entries]})
            self.script('nft', "#!/bin/sh\nprintf '%s' '" + data + "'\n")
            self.assertIs(self.call()['hardware']['enabled'], expected)

    def test_read_and_both_directions(self):
        self.assertEqual(self.call(), {k: dict(supported=True, enabled=True, configured=True)
                                      for k in ('hardware', 'vlan', 'pppoe', 'ap')})
        for v in (0, 1):
            self.assertEqual(self.save(hardware=v, vlan=v, pppoe=v, ap=v), {'success': True})
            for state in self.call().values():
                self.assertIs(state['enabled'], bool(v))
                self.assertIs(state['configured'], bool(v))
        self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), 'changes', 'firewall'], env=self.env), b'')

    def write_stamps(self):
        return {str(p.relative_to(self.d)): p.stat().st_mtime_ns
                for base in ('etc', 'proc') for p in (self.d / base).rglob('*') if p.is_file()}

    def test_full_payload_noop_has_no_writes_or_restart(self):
        before, stamps = self.snapshot(), self.write_stamps()
        self.assertEqual(self.save(hardware=1, vlan=1, pppoe=1, ap=1), {'success': True})
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.write_stamps(), stamps)
        self.assertFalse((self.d / 'restarts').exists())

    def test_full_payload_vlan_only_does_not_restart_or_rewrite_others(self):
        self.assertTrue(self.save(ap=0)['success'])
        for value in (0, 1):
            stamps = self.write_stamps()
            self.assertEqual(self.save(hardware=1, vlan=value, pppoe=1, ap=0), {'success': True})
            changed = {p for p, stamp in self.write_stamps().items() if stamps.get(p) != stamp}
            self.assertEqual(changed, {'etc/sysctl.d/14-vlan-offload.conf',
                                       'proc/sys/net/bridge/bridge-nf-filter-vlan-tagged'})
            self.assertFalse((self.d / 'restarts').exists())
            self.assertIs(self.call()['vlan']['configured'], bool(value))
            self.assertIs(self.call()['vlan']['enabled'], bool(value))

    def test_staged_offload_is_not_committed_and_noop_still_rejects_pending(self):
        before = self.snapshot()
        uci = str(self.d / 'bin/uci')
        subprocess.check_call([uci, 'set', 'firewall.@defaults[0].flow_offloading_hw=0'], env=self.env)
        staged = subprocess.check_output([uci, 'changes', 'firewall'], env=self.env)
        self.assertEqual(subprocess.check_output([uci, 'get', 'firewall.@defaults[0].flow_offloading_hw'], env=self.env), b'0\n')
        self.assertIs(self.call()['hardware']['configured'], True)
        self.assertEqual(self.save(hardware=1, vlan=1, pppoe=1, ap=1),
                         {'success': False, 'error': 'pending_changes'})
        self.assertEqual(subprocess.check_output([uci, 'changes', 'firewall'], env=self.env), staged)
        self.assertEqual(self.snapshot(), before)
        self.assertFalse((self.d / 'restarts').exists())

    def test_unchanged_hardware_request_reads_committed_firewall_once(self):
        reads = self.d / 'committed-reads'
        wrapper = (self.d / 'bin/uci').read_text()
        self.script('uci', wrapper.replace('#!/bin/sh\n',
            '#!/bin/sh\ncase "$*" in *"show firewall.@defaults[0]") printf "show\\n" >> "' + str(reads) + '";;\n'
            '*"get firewall.@defaults[0].flow_offloading"|*"get firewall.@defaults[0].flow_offloading_hw") '
            'printf "get\\n" >> "' + str(reads) + '";; esac\n', 1))
        before, stamps = self.snapshot(), self.write_stamps()
        self.assertEqual(self.save(hardware=1), {'success': True})
        self.assertFalse((self.d / 'restarts').exists())
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.write_stamps(), stamps)
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])
        self.assertEqual(reads.read_text().splitlines(), ['show'])

    def test_offload_uses_one_committed_generation(self):
        self.config.write_text("config defaults\n option flow_offloading '1'\n option flow_offloading_hw '0'\n")
        replacement = self.d / 'replacement'
        replacement.write_text("config defaults\n option flow_offloading '0'\n option flow_offloading_hw '1'\n")
        wrapper = self.d / 'bin/uci'
        original = self.d / 'bin/real-uci'
        wrapper.rename(original)
        self.script('uci', f'''#!/bin/sh
case "$*" in *"get firewall.@defaults[0].flow_offloading_hw") mv "{replacement}" "{self.config}";; esac
exec "{original}" "$@"
''')
        self.assertIs(self.call()['hardware']['configured'], False, 'neither generation enables both flags')

    def test_offload_rejects_multiline_flags_before_writing(self):
        for key in ('flow_offloading', 'flow_offloading_hw'):
            with self.subTest(key=key):
                self.config.write_text("config defaults\n" + ''.join(
                    " option %s '%s'\n" % (name, '1\n' if name == key else '1')
                    for name in ('flow_offloading', 'flow_offloading_hw')))
                self.assertIsNone(self.call()['hardware']['configured'])
                self.assertEqual(self.save(hardware=1), {'success': False, 'error': 'read'})
                self.assertFalse((self.d / 'restarts').exists())

    def test_committed_getter_ignores_uci_override(self):
        before = self.config.read_bytes()
        (self.d / 'override/firewall').write_text("config defaults\n option flow_offloading '0'\n option flow_offloading_hw '0'\n")
        self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), 'get',
                         'firewall.@defaults[0].flow_offloading_hw'], env=self.env), b'0\n')
        self.assertIs(self.call()['hardware']['configured'], True)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_failed_committed_snapshot_stays_unknown(self):
        wrapper = (self.d / 'bin/uci').read_text()
        before, stamps = self.snapshot(), self.write_stamps()
        # Even valid bytes on stdout do not make a failed read trustworthy.
        self.script('uci', wrapper.replace('#!/bin/sh\n',
            '#!/bin/sh\ncase "$*" in *"show firewall.@defaults[0]") '
            '"' + str(TOOLS / 'bin/uci') + '" "$@"; exit 1;; esac\n', 1))
        self.assertIsNone(self.call()['hardware']['configured'])
        self.assertIs(self.call()['hardware']['enabled'], True)
        for value in (0, 1):
            self.assertEqual(self.save(hardware=value), {'success': False, 'error': 'read'})
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.write_stamps(), stamps)
        self.assertFalse((self.d / 'restarts').exists())
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])
        self.script('uci', wrapper)
        self.assertIs(self.call()['hardware']['configured'], True)

    def test_committed_offload_defaults_require_successful_section_read(self):
        for sw, hw, expected in ((None, None, False), (None, '1', False),
                                 ('1', None, False), ('0', '1', False),
                                 ('1', '0', False), ('1', '1', True),
                                 # Real UCI drops empty-string options on load.
                                 ('', '1', False), ('1', '11', None)):
            with self.subTest(sw=sw, hw=hw):
                self.config.write_text('config defaults\n' + ''.join(
                    " option %s '%s'\n" % (key, value)
                    for key, value in (('flow_offloading', sw), ('flow_offloading_hw', hw))
                    if value is not None))
                before, stamps = self.snapshot(), self.write_stamps()
                self.assertIs(self.call()['hardware']['configured'], expected)
                self.assertEqual(self.snapshot(), before)
                self.assertEqual(self.write_stamps(), stamps)
                self.assertEqual(list((self.d / 'tmp').iterdir()), [])
        self.config.write_text('config defaults\n')
        wrapper = (self.d / 'bin/uci').read_text()
        self.script('uci', wrapper.replace('#!/bin/sh\n',
            '#!/bin/sh\ncase "$*" in *"show firewall.@defaults[0]") exit 1;; esac\n', 1))
        self.assertIsNone(self.call()['hardware']['configured'])
        self.assertEqual(self.save(hardware=0), {'success': False, 'error': 'read'})
        self.assertFalse((self.d / 'restarts').exists())
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_multiline_option_cannot_supply_missing_firewall_keys(self):
        for options, expected in (("", False), (" option flow_offloading '1'\n option flow_offloading_hw '1'\n", True)):
            with self.subTest(options=options):
                self.config.write_text("config defaults 'main'\n"
                    " option note \"contains an apostrophe (')\n"
                    "firewall.main.flow_offloading=1\nfirewall.main.flow_offloading_hw=1\nend\"\n" + options)
                self.assertIs(self.call()['hardware']['configured'], expected)

    def test_vlan_enable_preserves_explicit_ap_off(self):
        # AP is off solely because VLAN is off, although its other knobs are on.
        self.knob('filter-vlan-tagged').write_text('0\n')
        self.conf('14-vlan-offload.conf').write_text('net.bridge.bridge-nf-filter-vlan-tagged=0\n')
        self.assertIs(self.call()['ap']['enabled'], False)
        self.assertEqual(self.save(hardware=1, vlan=1, pppoe=1, ap=0), {'success': True})
        self.assertIs(self.call()['ap']['enabled'], False)
        self.assertIs(self.call()['ap']['configured'], False)
        self.assertIs(self.call()['vlan']['enabled'], True)
        self.assertFalse((self.d / 'restarts').exists())

    def test_matching_runtime_still_repairs_persistence(self):
        self.config.write_text("config defaults\n option flow_offloading '0'\n option flow_offloading_hw '0'\n")
        self.conf('15-pppoe-offload.conf').write_text('net.bridge.bridge-nf-filter-pppoe-tagged=0\n')
        self.assertEqual(self.save(hardware=1, pppoe=1), {'success': True})
        self.assertTrue((self.d / 'restarts').exists())
        self.assertIs(self.call()['hardware']['configured'], True)
        self.assertIs(self.call()['pppoe']['configured'], True)

    def test_matching_persistence_still_repairs_runtime(self):
        self.hw.write_text('0')
        self.knob('filter-pppoe-tagged').write_text('0\n')
        self.assertEqual(self.save(hardware=1, pppoe=1), {'success': True})
        self.assertTrue((self.d / 'restarts').exists())
        self.assertIs(self.call()['hardware']['enabled'], True)
        self.assertIs(self.call()['pppoe']['enabled'], True)

    def test_validation_before_writes(self):
        before = self.snapshot()
        for value in ('1', True, None, 2, -2, 1.0, {}, []):
            self.assertEqual(self.save(pppoe=value)['error'], 'invalid')
            self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.call('setAcceleration', {'hardware': 1})['error'], 'invalid')

    def test_ap_vlan_conflicts_and_independence(self):
        before = self.snapshot()
        self.assertEqual(self.save(vlan=0)['error'], 'ap_requires_vlan')
        self.assertEqual(self.save(vlan=0, ap=1)['error'], 'ap_requires_vlan')
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(self.save(ap=0)['success'])
        self.assertTrue(self.call()['vlan']['enabled'])
        self.assertTrue(self.save(vlan=0)['success'])
        self.assertEqual(self.save(ap=1)['error'], 'ap_requires_vlan')
        self.assertTrue(self.save(ap=1, vlan=1)['success'])

    def test_missing_files_defaults_unknown_runtime(self):
        for f in ('12-apmode-offload.conf', '14-vlan-offload.conf', '15-pppoe-offload.conf'):
            self.conf(f).unlink()
        state = self.call()
        for k in ('ap', 'vlan', 'pppoe'):
            self.assertTrue(state[k]['supported'])
            self.assertFalse(state[k]['configured'])
        self.assertTrue(self.save(ap=1, vlan=1, pppoe=1)['success'])
        self.knob('filter-pppoe-tagged').unlink()
        self.assertFalse(self.call()['pppoe']['supported'])
        self.assertIsNone(self.call()['pppoe']['enabled'])
        before = self.snapshot()
        self.assertEqual(self.save(hardware=0, pppoe=0)['error'], 'unsupported')
        self.assertEqual(self.snapshot(), before)
        self.assertIsNone(self.call(NFT_FAIL='1')['hardware']['enabled'])

    def test_pending_uci_untouched(self):
        subprocess.check_call([str(self.d / 'bin/uci'), 'set', 'firewall.@defaults[0].input=DROP'], env=self.env)
        staged = subprocess.check_output([str(self.d / 'bin/uci'), 'changes', 'firewall'], env=self.env)
        before = self.snapshot()
        self.assertEqual(self.save(hardware=0, vlan=0, ap=0)['error'], 'pending_changes')
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), 'changes', 'firewall'], env=self.env), staged)
        self.assertFalse((self.d / 'restarts').exists())

    def test_restart_and_runtime_readback_rollback(self):
        before = self.snapshot()
        for env in ({'RESTART_FAIL': '1'}, {'STALE_HW': '1'}):
            result = self.call('setAcceleration', dict(hardware=0, vlan=0, pppoe=0, ap=0), **env)
            self.assertEqual(result, {'success': False, 'error': 'apply'})
            self.assertEqual(self.snapshot(), before)
            self.assertTrue(self.call()['hardware']['enabled'])

    def test_persistence_override_rejected_and_rolled_back(self):
        self.conf('99-custom.conf').write_text('net.bridge.bridge-nf-filter-pppoe-tagged=1\n')
        before = self.snapshot()
        self.assertEqual(self.save(pppoe=0), {'success': False, 'error': 'apply'})
        self.assertEqual(self.snapshot(), before)

    def test_write_failure_rolls_back_files_and_sysctls(self):
        before = self.snapshot()
        source = (self.d / 'acc.sh').read_text()
        writes = self.d / 'runtime-writes'
        source = source.replace('acc_put() {', f'''acc_put() {{
            printf '%s\\n' "$1:$2" >> "{writes}"
            if [ "$1:$2" = call-ip6tables:0 ]; then
                printf '0\\n' > "{self.knob('call-ip6tables')}"
                return 1
            fi
        ''')
        (self.d / 'acc.sh').write_text(source)
        self.assertEqual(self.save(hardware=0, vlan=0, pppoe=0, ap=0), {'success': False, 'error': 'apply'})
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(self.call()['hardware']['enabled'])
        self.assertEqual(writes.read_text().splitlines(), [
            'call-iptables:0', 'call-ip6tables:0', 'call-iptables:1', 'call-ip6tables:1',
        ], 'rollback must restore even the partial failed write without touching unattempted knobs')

    def test_every_preparation_write_fails_before_live_mutation(self):
        import re
        source = (self.d / 'acc.sh').read_text()
        pattern = r'(?m)^(\s*)printf (.+?)( >>? )(\"\$tmp/(?:want|new|old)/[^\"]+\")([^\n]*)$'
        # Include the optional legacy VLAN copy to exercise every write site:
        # thirteen desired/persistent writes and six runtime snapshots.
        with self.conf('12-apmode-offload.conf').open('a') as out:
            out.write('net.bridge.bridge-nf-filter-vlan-tagged=1\n')
        sites = list(re.finditer(pattern, source))
        self.assertEqual(len(sites), 10)
        def fault(match):
            indent, args, redir, target, suffix = match.groups()
            return (indent + 'prepare_index=$((prepare_index + 1)); prepare_target=' + target + '\n' +
                    indent + 'if [ "$prepare_index" = "$FAIL_AT" ] && [ "$FAIL_KIND" = open ]; then touch "$FAULT_MARKER"; rm -f "$prepare_target"; mkdir "$prepare_target"; fi\n' +
                    indent + 'prepare_printf ' + args + redir + target + suffix)
        instrumented = re.sub(pattern, fault, source)
        instrumented = '''prepare_printf() {
    if [ "$prepare_index" = "$FAIL_AT" ]; then
        touch "$FAULT_MARKER"
        case "$FAIL_KIND" in
            printf) command printf '%s' x > /dev/full; return $?;;
            short) command printf x; command printf '%s' remainder > /dev/full; return $?;;
        esac
    fi
    command printf "$@"
}
''' + instrumented
        instrumented = instrumented.replace('acc_apply() {', 'acc_apply() { touch "' + str(self.d / 'live-mutation') + '";')
        (self.d / 'acc.sh').write_text(instrumented)
        before, stamps = self.snapshot(), self.write_stamps()
        for kind in ('open', 'printf', 'short'):
            for index in range(1, 20):
                with self.subTest(kind=kind, index=index):
                    # Keep cases independent even on an unsafe baseline: a
                    # previous mutation must not normalize later writes away.
                    for rel, data in before.items():
                        path = self.d / rel
                        path.write_bytes(data)
                        os.utime(path, ns=(stamps[rel], stamps[rel]))
                    self.hw.write_text('1')
                    for name in ('restarts', 'live-mutation'):
                        (self.d / name).unlink(missing_ok=True)
                    marker = self.d / 'fault-observed'
                    marker.unlink(missing_ok=True)
                    result = self.call('setAcceleration', dict(hardware=0, vlan=0, pppoe=0, ap=0),
                                       FAIL_AT=str(index), FAIL_KIND=kind, FAULT_MARKER=str(marker))
                    self.assertEqual(result, dict(success=False, error='prepare'))
                    self.assertTrue(marker.exists(), 'fault must execute')
                    self.assertEqual(self.snapshot(), before)
                    self.assertEqual(self.write_stamps(), stamps)
                    self.assertFalse((self.d / 'restarts').exists())
                    self.assertFalse((self.d / 'live-mutation').exists(), 'incomplete preparation must never enter acc_apply')
                    self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_dangling_sysctl_link_rejected_before_publication(self):
        path = self.conf('15-pppoe-offload.conf')
        path.unlink()
        target = self.d / 'missing'
        path.symlink_to(target)
        before = self.snapshot()
        self.assertEqual(self.save(hardware=0, pppoe=0), {'success': False, 'error': 'prepare'})
        self.assertFalse(target.exists())
        self.assertTrue(path.is_symlink())
        self.assertFalse((self.d / 'restarts').exists())
        self.assertEqual(self.snapshot(), before)

    def test_persistence_write_failure(self):
        before = self.snapshot()
        cp = shutil.which('cp')
        assert cp
        marker = self.d / 'copy-failed'
        rollback_log = self.d / 'rollback-copies'
        self.script('cp', f'''#!/bin/sh
case "$*" in
    *"/new/15-pppoe-offload.conf"*) printf 'partial copy\\n' > "$2"; touch "{marker}"; exit 1;;
    *"/old/"*" {self.d}/etc/sysctl.d/"*) printf '%s\\n' "$3" >> "{rollback_log}";;
esac
exec {cp} "$@"
''')
        self.assertEqual(self.save(pppoe=0), {'success': False, 'error': 'apply'})
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(marker.exists())
        self.assertEqual(rollback_log.read_text().splitlines(), [str(self.conf('15-pppoe-offload.conf'))],
                         'restore the partially written file without republishing untouched AP/VLAN files')

    def test_private_uci_failure_and_failed_rollback(self):
        before = self.snapshot()
        source = (self.d / 'acc.sh').read_text()
        (self.d / 'acc.sh').write_text(source.replace('acc_private() {', 'acc_private() { return 1;'))
        self.assertEqual(self.save(hardware=0), {'success': False, 'error': 'apply'})
        self.assertEqual(self.snapshot(), before)
        self.assertFalse((self.d / 'restarts').exists())
        (self.d / 'acc.sh').write_text(source)
        self.script('restart', '#!/bin/sh\nexit 1\n')
        self.assertEqual(self.save(hardware=0), {'success': False, 'error': 'rollback'})
        self.assertEqual(self.snapshot(), before)

    def test_absent_original_files_restored(self):
        self.conf('15-pppoe-offload.conf').unlink()
        self.conf('99-custom.conf').write_text('net.bridge.bridge-nf-filter-pppoe-tagged=1\n')
        before = self.snapshot()
        self.assertEqual(self.save(pppoe=0), {'success': False, 'error': 'apply'})
        self.assertEqual(self.snapshot(), before)

    def test_busy_malformed_nft_and_empty_ppe(self):
        with self.held_lock('acceleration'):
            self.assertEqual(self.save(hardware=0)['error'], 'busy')
        self.assertTrue(self.call()['hardware']['enabled'])  # no PPE entries required
        self.script('nft', '#!/bin/sh\nprintf "{}"\n')
        self.assertIsNone(self.call()['hardware']['enabled'])

    def test_ap_only_neither_copies_nor_resets_independent_vlan(self):
        config = self.conf('12-apmode-offload.conf')
        separate = self.conf('14-vlan-offload.conf')
        self.knob('filter-vlan-tagged').write_text('0\n')
        self.assertEqual(self.save(ap=0), {'success': True})
        self.assertNotIn('filter-vlan-tagged', config.read_text(), 'AP does not acquire a separate VLAN assignment')
        self.assertEqual(self.knob('filter-vlan-tagged').read_text(), '0\n')
        separate.unlink()
        legacy = 'net/bridge/bridge-nf-filter-vlan-tagged = 1 # legacy\n'
        with config.open('a') as out:
            out.write(legacy)
        self.assertEqual(self.save(ap=1, vlan=1), {'success': True})
        self.assertEqual(self.save(ap=0), {'success': True})
        self.assertIn(legacy, config.read_text())
        self.assertIs(self.call()['vlan']['configured'], True)

    def test_non_filtering_ap_preserves_optional_pass(self):
        key = 'pass-vlan-input-dev'
        self.knob(key).unlink()
        filtering = self.d / 'sys/class/net/br-lan/bridge/vlan_filtering'
        filtering.write_text('invalid')
        self.assertIsNone(self.call()['ap']['supported'], 'an optional missing knob with unknown filtering is not proof of no AP support')
        filtering.write_text('0')
        self.assertTrue(self.call()['ap']['supported'])
        for value in (0, 1):
            self.assertEqual(self.save(ap=value), {'success': True})
            self.assertFalse(self.knob(key).exists())
            self.assertIn('bridge-nf-pass-vlan-input-dev=1', self.conf('12-apmode-offload.conf').read_text())
            self.assertEqual(self.call()['ap'], dict(supported=True, enabled=bool(value), configured=bool(value)))
        self.knob(key).write_text('0\n')
        self.assertEqual(self.save(ap=0), {'success': True})
        self.assertEqual(self.knob(key).read_text(), '0\n', 'do not reset independent runtime drift')

    def test_set_config_scans_once_per_phase(self):
        trace = self.d / 'scans'
        self.script('awk', '#!/bin/sh\ncase "$2" in keys=*) printf x >> "' + str(trace) + '";; esac\nexec "' + self.busybox + '" awk "$@"\n')
        self.assertTrue(self.save(ap=1, vlan=1, pppoe=1)['success'])
        self.assertEqual(trace.read_text(), 'x')
        trace.write_text('')
        self.assertTrue(self.save(ap=0, vlan=0, pppoe=0)['success'])
        self.assertEqual(trace.read_text(), 'xx')

    def test_non_vlan_ap_does_not_disable_vlan(self):
        (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text('0\n')
        for v in (0, 1):
            self.assertTrue(self.save(ap=v)['success'])
            self.assertTrue(self.call()['vlan']['enabled'])
            self.assertIs(self.call()['ap']['enabled'], bool(v))

    def test_browser_payload_from_hardware_off_bridge_on(self):
        # This is a controlled fixture, not evidence of the screenshot's
        # device state. Exercise each edit with the full browser payload.
        self.config.write_text("config defaults\n option flow_offloading '0'\n option flow_offloading_hw '0'\n")
        self.hw.write_text('0')
        baseline = dict(hardware=0, vlan=1, pppoe=1, ap=1)
        for edits in (dict(hardware=1), dict(pppoe=0), dict(ap=0), dict(vlan=0, ap=0)):
            with self.subTest(edits=edits):
                requested = dict(baseline, **edits)
                self.assertEqual(self.save(**requested), {'success': True})
                state = self.call()
                for key, value in requested.items():
                    self.assertIs(state[key]['enabled'], bool(value))
                    self.assertIs(state[key]['configured'], bool(value))
                self.assertEqual(self.save(**baseline), {'success': True})
        self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), 'changes', 'firewall'], env=self.env), b'')

    def test_unreadable_bridge_state_does_not_block_independent_settings(self):
        (self.d / 'sys/class/net/br-lan/bridge/vlan_filtering').write_text('invalid')
        self.assertTrue(self.save(hardware=0)['success'])
        self.assertTrue(self.save(pppoe=0)['success'])
        state = self.call()
        self.assertIs(state['hardware']['enabled'], False)
        self.assertIs(state['pppoe']['enabled'], False)
        self.assertEqual(self.save(vlan=0)['error'], 'read')
        self.assertEqual(self.save(ap=0)['error'], 'read')

    def test_each_acceleration_key_is_independent(self):
        baseline = dict(hardware=0, vlan=1, pppoe=1, ap=0)
        self.config.write_text("config defaults\n option flow_offloading '0'\n option flow_offloading_hw '0'\n")
        self.hw.write_text('0')
        for key in baseline:
            with self.subTest(key=key):
                requested = dict(baseline)
                requested[key] = 1 - requested[key]
                self.assertEqual(self.save(**requested), {'success': True})
                state = self.call()
                self.assertIs(state[key]['configured'], bool(requested[key]))
                for other in baseline:
                    self.assertIs(state[other]['configured'], bool(requested[other]))

    def test_unknown_settings_rejected_and_direct_call_works(self):
        before, stamps = self.snapshot(), self.write_stamps()
        for extra in ({'unexpected': 1}, {'hardware_extra': 1}):
            self.assertEqual(self.save(**extra), {'success': False, 'error': 'invalid'})
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.write_stamps(), stamps)
        self.assertFalse((self.d / 'restarts').exists())
        # Direct local ubus callers do not carry HTTP session metadata.
        payload = dict.fromkeys(('hardware', 'vlan', 'pppoe', 'ap'), 0)
        result = subprocess.run([self.busybox, 'ash', str(self.d / 'rpc'), 'call', 'setAcceleration'],
                                input=json.dumps(payload), text=True, capture_output=True,
                                env=self.env, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'success': True})
        for state in self.call().values():
            self.assertIs(state['enabled'], False)
            self.assertIs(state['configured'], False)

    def test_acl_and_discovery(self):
        acl = json.loads((ROOT / 'root/usr/share/rpcd/acl.d/luci-app-airoha-flowsense.json').read_text())['luci-app-airoha-flowsense']
        self.assertIn('getAcceleration', acl['read']['ubus']['luci.airoha_flowsense'])
        self.assertIn('getAccelerationStatus', acl['read']['ubus']['luci.airoha_flowsense'])
        self.assertIn('setAcceleration', acl['write']['ubus']['luci.airoha_flowsense'])
        methods = json.loads(subprocess.check_output([self.busybox, 'ash', str(self.d / 'rpc'), 'list'], env=self.env))
        self.assertEqual(methods['getAccelerationStatus'], {})
        self.assertEqual(methods['setAcceleration'], dict.fromkeys(('hardware', 'vlan', 'pppoe', 'ap'), 'int'))


if __name__ == '__main__':
    unittest.main()
