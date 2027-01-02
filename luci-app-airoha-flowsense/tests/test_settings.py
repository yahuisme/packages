"""Real BusyBox/jshn/UCI, redirected persistent storage and harmless services."""
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import test_acceleration as fixture
ROOT, TOOLS = fixture.ROOT, fixture.TOOLS
import unittest


class SettingsTest(unittest.TestCase):
    # Populated by the shared acceleration fixture's setUp().
    d: Path
    busybox: str
    env: dict
    script = fixture.AccelerationTest.script
    knob = fixture.AccelerationTest.knob
    conf = fixture.AccelerationTest.conf
    call = fixture.AccelerationTest.call
    snapshot = fixture.AccelerationTest.snapshot
    held_lock = fixture.AccelerationTest.held_lock
    assert_lock_available = fixture.AccelerationTest.assert_lock_available
    def setUp(self):
        fixture.AccelerationTest.setUp(self)
        (self.d / 'bin/jsonfilter').symlink_to(TOOLS / 'bin/jsonpath')
        (self.d / 'etc/config/npu-monitor').write_text("config jitter\n option target 'example.com'\n option enabled '1'\n")
        self.script('monitor_restart', '#!/bin/sh\nprintf restart >> "' + str(self.d / 'monitor-restarts') + '"\n[ "$MONITOR_FAIL" != 1 ]\n')
        # Default service boundary follows the fixture configuration. The
        # rc.common integration below replaces it with independently held state.
        self.script('ubus', '''#!/bin/sh
MONITOR_PROC=__FIXTURE_PROC__
[ "$*" = '-t 1 call service list {"name":"npu-jitter"}' ] || exit 1
if [ "$(uci -q get npu-monitor.@jitter[0].enabled)" = 0 ]; then
    printf '{}'
else
    target=$(uci -q get npu-monitor.@jitter[0].target) || exit 1
    mkdir -p "$MONITOR_PROC/$$"
    printf '%s\\0' /bin/sh /usr/libexec/npu-jitter-daemon "$target" > "$MONITOR_PROC/$$/cmdline"
    printf '{"npu-jitter":{"instances":{"instance1":{"running":true,"pid":%s,"command":["/usr/libexec/npu-jitter-daemon","%s"]}}}}' "$$" "$target"
fi
'''.replace('__FIXTURE_PROC__', repr(str(self.d / 'proc'))))
        source = (ROOT / 'root/usr/libexec/flowsense-settings.sh').read_text().replace('/usr/share/libubox/jshn.sh', str(TOOLS / 'share/libubox/jshn.sh')).replace('/etc/flowsense', str(self.d / 'etc/flowsense'))
        (self.d / 'settings.sh').write_text(source)
        rpc = (self.d / 'rpc').read_text().replace('/usr/share/libubox/jshn.sh', str(TOOLS / 'share/libubox/jshn.sh')).replace('/usr/libexec/flowsense-settings.sh', str(self.d / 'settings.sh')).replace('/etc/init.d/npu-jitter restart', str(self.d / 'bin/monitor_restart'))
        common = ROOT / 'root/usr/libexec/flowsense-common.sh'
        private = self.d / 'common.sh'
        private.write_text(common.read_text().replace('/etc/config', str(self.d / 'etc/config'))
                           .replace('/tmp/flowsense-committed', str(self.d / 'tmp/flowsense-committed')))
        rpc = rpc.replace(str(common), str(private))
        for prefix in ('/var/run/flowsense-settings.flock', '/var/run/npu-jitter.json', '/sys/class/net/*', '/proc/uptime', '/proc/$pid/cmdline'):
            rpc = rpc.replace(prefix, str(self.d) + prefix)
        self.env['MONITOR_PROC'] = str(self.d / 'proc')
        (self.d / 'proc/uptime').write_text('100.0 0\n')
        (self.d / 'rpc').write_text(rpc)

    def wait_for_gate(self, marker):
        for _ in range(500):
            if marker.exists() and marker.read_text().strip():
                return int(marker.read_text().strip())
            time.sleep(.01)
        self.fail('private native-tool boundary was not reached: ' + str(marker))

    def start_rpc(self, method, payload):
        process = subprocess.Popen([self.busybox, 'ash', str(self.d / 'rpc'), 'call', method],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, env=self.env,
                                   start_new_session=True)
        assert process.stdin is not None
        process.stdin.write(json.dumps(payload))
        process.stdin.close()
        process.stdin = None
        return process

    def stop_rpc(self, process):
        # Includes the native-tool children, even when the outer shell exited.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.communicate(timeout=10)

    def test_settings_owner_sigkill_allows_future_writes(self):
        # Stop a real restart after lock acquisition. Killing the entire owned
        # group closes every inherited descriptor; no stale-lock cleanup occurs.
        marker = self.d / 'restart-entered'
        self.script('monitor_restart', '#!' + self.busybox + ' ash\n'
                    'printf "%s\\n" "$PPID" > "' + str(marker) + '"\n'
                    'while :; do sleep .01; done\n')
        process = self.start_rpc('setMonitor', dict(target='killed.example', enabled=0))
        try:
            self.wait_for_gate(marker)
        finally:
            self.stop_rpc(process)
        self.assertEqual(process.returncode, -signal.SIGKILL)
        self.script('monitor_restart', '#!/bin/sh\nexit 0\n')
        payload = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='retry.example', enabled=1)
        for method, data in (('setMonitor', dict(target='direct.example', enabled=0)),
                             ('saveSettings', payload), ('applySettings', {})):
            with self.subTest(method=method):
                self.assertTrue(self.call(method, data)['success'],
                                'ownerless settings lock must not leave ' + method + ' busy')

    def test_acceleration_owner_sigkill_allows_future_writes(self):
        # Harmless nft read is reached before preparation or live writes.
        marker = self.d / 'nft-entered'
        self.script('nft', '#!' + self.busybox + ' ash\n'
                    'printf "%s\\n" "$PPID" > "' + str(marker) + '"\n'
                    'while :; do sleep .01; done\n')
        before = self.snapshot()
        process = self.start_rpc('setAcceleration', dict(hardware=0, vlan=-1, pppoe=-1, ap=-1))
        try:
            self.wait_for_gate(marker)
        finally:
            self.stop_rpc(process)
        self.assertEqual(process.returncode, -signal.SIGKILL)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.call('setAcceleration', dict(hardware=-1, vlan=-1, pppoe=0, ap=-1)),
                         dict(success=True), 'ownerless acceleration lock must not leave retry busy')

    def test_monitor_owner_death_retains_lock_until_native_child_closes(self):
        owner, child, release = (self.d / name for name in ('monitor-owner', 'monitor-child', 'monitor-release'))
        self.script('monitor_restart', '#!' + self.busybox + ' ash\n'
                    'printf "%s\\n" "$PPID" > "' + str(owner) + '"\n'
                    'printf "%s\\n" "$$" > "' + str(child) + '"\n'
                    'while [ ! -e "' + str(release) + '" ]; do sleep .01; done\n')
        process = self.start_rpc('setMonitor', dict(target='killed.example', enabled=0))
        try:
            owner_pid, child_pid = self.wait_for_gate(owner), self.wait_for_gate(child)
            lock = self.d / 'var/run/flowsense-settings.flock'
            inode = lock.stat().st_ino
            for pid in (owner_pid, child_pid):
                self.assertEqual(os.readlink('/proc/%s/fd/9' % pid), str(lock))
            os.kill(owner_pid, signal.SIGKILL)
            self.wait_for_process_exit(owner_pid)
            for method, data in (('setMonitor', dict(target='blocked.example', enabled=1)),
                                 ('saveSettings', dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1,
                                                       target='staged.example', enabled=1)),
                                 ('applySettings', {})):
                self.assertEqual(self.call(method, data), dict(success=False, error='busy'), method)
                self.assertEqual(lock.stat().st_ino, inode)
            release.touch()
            self.wait_for_process_exit(child_pid)
            process.communicate(timeout=10)
            self.assert_lock_available('settings')
            self.assertEqual(lock.stat().st_ino, inode)
            self.script('monitor_restart', '#!/bin/sh\nexit 0\n')
            self.assertTrue(self.call('setMonitor', dict(target='retry.example', enabled=1))['success'])
        finally:
            release.touch()
            self.stop_rpc(process)

    def test_nested_apply_keeps_both_locks_until_inherited_child_closes(self):
        payload = dict(hardware=0, vlan=-1, pppoe=-1, ap=-1, target='', enabled=-1)
        self.assertTrue(self.call('saveSettings', payload)['success'])
        owner, child, release = (self.d / name for name in ('owner', 'child', 'release'))
        self.script('restart', '#!' + self.busybox + ' ash\n'
                    'printf "%s\\n" "$PPID" > "' + str(owner) + '"\n'
                    'printf "%s\\n" "$$" > "' + str(child) + '"\n'
                    'while [ ! -e "' + str(release) + '" ]; do sleep .01; done\n')
        process = self.start_rpc('applySettings', dict(expected=json.dumps(payload)))
        try:
            owner_pid, child_pid = self.wait_for_gate(owner), self.wait_for_gate(child)
            # The nested transaction must not replace the enclosing fd 9.
            for descriptor, name in ((8, 'acceleration'), (9, 'settings')):
                expected = str(self.d / ('var/run/flowsense-' + name + '.flock'))
                self.assertEqual(os.readlink('/proc/%s/fd/%s' % (owner_pid, descriptor)), expected)
                self.assertEqual(os.readlink('/proc/%s/fd/%s' % (child_pid, descriptor)), expected)
            locks = {name: (self.d / ('var/run/flowsense-' + name + '.flock')).stat().st_ino
                     for name in ('settings', 'acceleration')}
            for killed in (False, True):
                if killed:
                    os.kill(owner_pid, signal.SIGKILL)
                    # Wait for the actual lock owner, not merely the RPC pipe.
                    self.wait_for_process_exit(owner_pid)
                with self.subTest(owner_killed=killed):
                    for method, data in (('setMonitor', dict(target='blocked.example', enabled=0)),
                                         ('saveSettings', payload), ('applySettings', {}),
                                         ('setAcceleration', dict(hardware=-1, vlan=-1, pppoe=0, ap=-1))):
                        self.assertEqual(self.call(method, data), dict(success=False, error='busy'), method)
                    self.assertTrue(self.call('getSettings')['success'], 'getter stays read-only and unlocked')
                    for name, inode in locks.items():
                        self.assertEqual((self.d / ('var/run/flowsense-' + name + '.flock')).stat().st_ino, inode)
            release.touch()
            self.wait_for_process_exit(child_pid)
            process.communicate(timeout=10)
            for name in locks:
                self.assert_lock_available(name)
                self.assertEqual((self.d / ('var/run/flowsense-' + name + '.flock')).stat().st_ino, locks[name])
            self.assertTrue(self.call('saveSettings', payload)['success'])
            self.assertEqual(self.call('setAcceleration', dict(hardware=-1, vlan=-1, pppoe=0, ap=-1)), dict(success=True))
        finally:
            release.touch()
            self.stop_rpc(process)

    def wait_for_process_exit(self, pid):
        for _ in range(500):
            try:
                state = Path('/proc/%s/stat' % pid).read_text().split(') ', 1)[1].split()[0]
            except FileNotFoundError:
                return
            if state == 'Z':
                return
            time.sleep(.01)
        self.fail('owned native-tool process did not exit: %s' % pid)

    def test_lock_failures_fail_closed_and_legacy_directories_do_not_block(self):
        payload = dict(hardware=-1, vlan=-1, pppoe=0, ap=-1, target='retry.example', enabled=0)
        methods = (('setMonitor', dict(target='direct.example', enabled=0)),
                   ('saveSettings', payload), ('applySettings', {}),
                   ('setAcceleration', dict(hardware=-1, vlan=-1, pppoe=0, ap=-1)))
        before = self.snapshot()
        stamps = {path: (self.d / path).stat().st_mtime_ns for path in before}
        flock = self.d / 'bin/flock'
        executable = flock.resolve()
        for failure in ('missing', 'failed', 'open'):
            with self.subTest(failure=failure):
                if failure == 'missing':
                    flock.unlink()
                elif failure == 'failed':
                    self.script('flock', '#!/bin/sh\nexit 1\n')
                else:
                    for name in ('settings', 'acceleration'):
                        lock = self.d / ('var/run/flowsense-' + name + '.flock')
                        lock.unlink(missing_ok=True)
                        lock.mkdir()
                try:
                    for method, data in methods:
                        self.assertEqual(self.call(method, data), dict(success=False, error='busy'), method)
                    self.assertEqual(self.snapshot(), before)
                    self.assertEqual({path: (self.d / path).stat().st_mtime_ns for path in before}, stamps)
                    self.assertFalse((self.d / 'restarts').exists())
                    self.assertFalse((self.d / 'monitor-restarts').exists())
                    self.assertTrue(self.call('getSettings')['success'])
                finally:
                    if failure == 'open':
                        for name in ('settings', 'acceleration'):
                            (self.d / ('var/run/flowsense-' + name + '.flock')).rmdir()
                    else:
                        flock.unlink(missing_ok=True)
                        flock.symlink_to(executable)
        for name in ('settings', 'acceleration'):
            (self.d / ('var/run/flowsense-' + name + '.lock')).mkdir()
        for method, data in methods:
            self.assertTrue(self.call(method, data)['success'], method)
        for name in ('settings', 'acceleration'):
            self.assertTrue((self.d / ('var/run/flowsense-' + name + '.lock')).is_dir())
            self.assert_lock_available(name)
        self.assertIn('+flock', (ROOT / 'Makefile').read_text())

    def test_settings_returns_committed_monitor_without_telemetry(self):
        rpc = (self.d / 'rpc').read_text()
        marker = self.d / 'telemetry-called'
        boundary = '\ncase "$1:$2" in'
        self.assertEqual(rpc.count(boundary), 1)
        rpc = rpc.replace(boundary, '\n' + '\n'.join(
            name + '() { printf called >> "' + str(marker) + '"; printf null; }'
            for name in ('get_overview', 'get_jitter', 'get_interfaces')) + boundary)
        (self.d / 'rpc').write_text(rpc)
        before = self.snapshot()
        result = self.call('getSettings')
        self.assertEqual(result, dict(success=True, pending=None,
                                     monitor=dict(target='example.com', enabled=True)))
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(marker.exists(), 'settings must not collect overview telemetry')
        payload = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='pending.example', enabled=0)
        self.assertTrue(self.call('saveSettings', payload)['success'])
        result = self.call('getSettings')
        self.assertEqual(result['pending'], payload)
        self.assertEqual(result['monitor'], dict(target='example.com', enabled=True))
        self.assertTrue(self.call('setMonitor', dict(target='fresh.example', enabled=0))['success'])
        self.assertEqual(self.call('getSettings')['monitor'], dict(target='fresh.example', enabled=False))
        self.assertFalse(marker.exists())

    def test_settings_pending_errors_retain_independent_monitor_and_read_lock_behavior(self):
        directory = self.d / 'etc/flowsense'
        directory.mkdir()
        pending = directory / 'pending.json'
        before = (self.d / 'etc/config/npu-monitor').read_bytes()
        with self.held_lock('settings'):
            self.assertEqual(self.call('getSettings'), dict(success=True, pending=None,
                monitor=dict(target='example.com', enabled=True)))
            pending.write_text('{broken')
            self.assertEqual(self.call('getSettings'), dict(success=False, error='invalid',
                monitor=dict(target='example.com', enabled=True)))
            pending.unlink()
            pending.symlink_to(self.d / 'etc/config/npu-monitor')
            self.assertEqual(self.call('getSettings'), dict(success=False, error='storage',
                monitor=dict(target='example.com', enabled=True)))
            self.assertTrue(pending.is_symlink())
            pending.unlink()
            directory.rmdir()
            directory.symlink_to(self.d / 'etc/config', target_is_directory=True)
            self.assertEqual(self.call('getSettings'), dict(success=False, error='storage',
                monitor=dict(target='example.com', enabled=True)))
            self.assertTrue(directory.is_symlink())

        self.assertEqual((self.d / 'etc/config/npu-monitor').read_bytes(), before)
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_direct_monitor_shares_settings_lock(self):
        before = (self.d / 'etc/config/npu-monitor').read_bytes()
        with self.held_lock('settings'):
            self.assertEqual(self.call('setMonitor', dict(target='direct.example', enabled=0)), dict(success=False, error='busy'))
            self.assertEqual((self.d / 'etc/config/npu-monitor').read_bytes(), before)
        self.assertTrue(self.call('setMonitor', dict(target='direct.example', enabled=0))['success'])
        self.assert_lock_available('settings')

    def test_pending_io_failure_does_not_verify_or_apply_read_bytes(self):
        payload = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='pending.example', enabled=0)
        monitor = dict(target='example.com', enabled=True)
        self.assertEqual(self.call('saveSettings', payload), dict(success=True))
        self.assertEqual(self.call('getSettings'), dict(success=True, pending=payload, monitor=monitor))
        before = self.snapshot()
        marker = self.d / 'pending-read-failure'
        # Even if the read returns complete-looking JSON before an I/O failure,
        # neither readback nor Apply may trust the bytes.
        self.script('cat', f'''#!/bin/sh
"{self.busybox}" cat "$@" || exit "$?"
case "$1" in
 "{self.d}/etc/flowsense/pending.json") printf x >> "{marker}"; exit 1;;
esac
''')
        with self.subTest(method='getSettings'):
            self.assertEqual(self.call('getSettings'), dict(success=False, error='storage', monitor=monitor))
        with self.subTest(method='applySettings'):
            self.assertEqual(self.call('applySettings', dict(expected=json.dumps(payload))),
                             dict(success=False, error='storage'))
        self.assertEqual(marker.read_text(), 'xx')
        self.assertEqual(self.snapshot(), before)
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assert_lock_available('settings')

        (self.d / 'bin/cat').unlink()
        (self.d / 'bin/cat').symlink_to(self.busybox)
        self.assertTrue(self.call('applySettings', dict(expected=json.dumps(payload)))['success'])
        self.assertEqual(self.call('getSettings'), dict(success=True, pending=None,
                                                        monitor=dict(target='pending.example', enabled=False)))

    def test_monitor_failed_restart_cannot_overwrite_concurrent_writer(self):
        import time
        entered, release = self.d / 'entered', self.d / 'release'
        self.script('monitor_restart', '#!/bin/sh\nif [ ! -e "' + str(entered) + '" ]; then touch "' + str(entered) + '"; while [ ! -e "' + str(release) + '" ]; do sleep .01; done; exit 1; fi\nexit 0\n')
        a = subprocess.Popen([self.busybox, 'ash', str(self.d / 'rpc'), 'call', 'setMonitor'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.env)
        a.stdin.write(json.dumps(dict(target='a.example', enabled=0))); a.stdin.close(); a.stdin = None
        try:
            for _ in range(500):
                if entered.exists(): break
                time.sleep(.01)
            self.assertTrue(entered.exists())
            b = self.call('setMonitor', dict(target='b.example', enabled=1))
            self.assertEqual(self.call('applySettings'), dict(success=False, error='busy'))
            self.assertEqual(self.call('saveSettings', dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='staged.example', enabled=1)), dict(success=False, error='busy'))
        finally:
            release.touch()
            stdout, stderr = a.communicate(timeout=15)
        self.assertEqual(b, dict(success=False, error='busy'))
        self.assertEqual(json.loads(stdout), dict(success=False, error='apply'), stderr)
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='example.com', enabled=True))
        self.assertTrue(self.call('setMonitor', dict(target='b.example', enabled=1))['success'])
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='b.example', enabled=True))

    def test_confirmed_apply_refresh_recovery_native_real_uci(self):
        import os
        result = subprocess.run(['node', str(ROOT / 'tests/test_refresh_recovery.js')],
                                env=dict(os.environ, MONITOR_RPC=str(self.d / 'rpc'),
                                         MONITOR_BUSYBOX=self.busybox, MONITOR_PATH=self.env['PATH']),
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('PASS 4 confirmed Apply refresh warning/read-only recovery cases with real BusyBox/jshn/UCI', result.stdout)
        self.assertIn('PASS newly verified Save survives old completion mask and read-only refresh\n', result.stdout)
        self.assertIn('PASS newly verified Save survives old completion mask and read-only refresh Chinese\n', result.stdout)
        self.assertIn('PASS lost Save/Apply replies never overwrite newer pending settings\n', result.stdout)
        self.assertIn('PASS lost Save/Apply replies never overwrite newer pending settings Chinese\n', result.stdout)

    def test_vlan_ap_native_form_preserves_intent(self):
        import os
        self.knob('filter-vlan-tagged').write_text('0\n')
        self.conf('14-vlan-offload.conf').write_text('net.bridge.bridge-nf-filter-vlan-tagged=0\n')
        result = subprocess.run(['node', str(ROOT / 'tests/test_coupling.js')],
                                env=dict(os.environ, MONITOR_RPC=str(self.d / 'rpc'),
                                         MONITOR_BUSYBOX=self.busybox,
                                         MONITOR_PATH=self.env['PATH']),
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('PASS real UCI + native LuCI', result.stdout)

    def test_overview_missing_uptime_preserves_other_telemetry(self):
        uptime = self.d / 'proc/uptime'
        for value in (None, '', 'broken\n', '-1.0 0\n', '1e3 0\n'):
            with self.subTest(value=value):
                uptime.unlink(missing_ok=True)
                if value is not None:
                    uptime.write_text(value)
                overview = self.call('getOverview')
                self.assertIsNone(overview['uptime'])
                self.assertEqual(overview['monitor'], dict(target='example.com', enabled=True))
                self.assertIsInstance(overview['interfaces'], list)
        uptime.write_text('105.25 0\n')
        self.assertEqual(self.call('getOverview')['uptime'], 105.25)

    def test_overview_only_reads_monitor_configuration(self):
        wrapper = (self.d / 'bin/uci').read_text()
        log = self.d / 'uci-calls'
        self.script('uci', wrapper.replace('#!/bin/sh\n',
                    '#!/bin/sh\nprintf "%s\\n" "$*" >> "' + str(log) + '"\n', 1))
        result = self.call('getOverview')
        self.assertEqual(set(result), {'timestamp', 'uptime', 'monitor', 'jitter', 'interfaces'})
        calls = log.read_text().splitlines()
        self.assertEqual(len(calls), 3)
        self.assertTrue(all('npu-monitor.@jitter[0]' in call for call in calls), calls)
        self.assertFalse(any('firewall' in call for call in calls), calls)
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_official_inet_saved_apply_readback(self):
        fixture.AccelerationTest.official_inet(self)
        for value in (0, 1):
            before = self.snapshot()
            self.assertTrue(self.stage(hardware=value)['success'])
            self.assertEqual(self.config.read_bytes(), before['etc/config/firewall'])
            self.assertIs(self.call()['hardware']['enabled'], not bool(value))
            self.assertTrue(self.call('applySettings')['success'])
            self.assertIs(self.call()['hardware']['enabled'], bool(value))
            self.assertIs(self.call()['hardware']['configured'], bool(value))
            self.assertIsNone(self.call('getSettings')['pending'])

    def test_monitor_getter_ignores_staged_delta_and_override(self):
        config = self.d / 'etc/config/npu-monitor'
        before = (config.read_bytes(), config.stat().st_mtime_ns)
        for setting in ('target=unsaved.example', 'enabled=0'):
            subprocess.run([str(self.d / 'bin/uci'), 'set', 'npu-monitor.@jitter[0].' + setting],
                           env=self.env, check=True)
        delta = (self.d / 'delta/npu-monitor').read_bytes()
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='example.com', enabled=True))
        self.assertEqual(self.call('getSettings')['monitor'], dict(target='example.com', enabled=True))
        (self.d / 'override/npu-monitor').write_text("config jitter\n option target 'override.example'\n option enabled '0'\n")
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='example.com', enabled=True))
        self.assertEqual(self.call('getSettings')['monitor'], dict(target='example.com', enabled=True))
        self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), before)
        self.assertEqual((self.d / 'delta/npu-monitor').read_bytes(), delta)
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_monitor_shipped_default_real_form_save_apply_reset(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_bytes((ROOT / 'root/etc/config/npu-monitor').read_bytes())
        before = (config.read_bytes(), config.stat().st_mtime_ns)
        # A normal first visit must not change the shipped configuration.
        monitor = self.call('getOverview')['monitor']
        self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), before)
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.run_monitor_form(dict(target='223.5.5.5', enabled=True))
        self.assertEqual(monitor, dict(target='223.5.5.5', enabled=True))
        self.assertNotEqual(config.read_bytes(), before[0])  # only the explicit Apply commits
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='saved.example', enabled=False))
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_monitor_explicit_zero_real_form_save_apply_reset(self):
        (self.d / 'etc/config/npu-monitor').write_text("config jitter\n option target 'example.com'\n option enabled '0'\n")
        self.run_monitor_form(dict(target='example.com', enabled=False))

    def test_monitor_explicit_one_real_form_save_apply_reset(self):
        self.run_monitor_form(dict(target='example.com', enabled=True))

    def test_monitor_present_option_read_failure_real_form_stays_locked(self):
        wrapper = (self.d / 'bin/uci').read_text()
        self.script('uci', wrapper.replace('#!/bin/sh\n', '#!/bin/sh\ncase "$*" in *"get npu-monitor.@jitter[0].enabled") exit 1;; esac\n', 1))
        self.run_monitor_form(None)

    def monitor_init_fixture(self):
        source = Path(os.environ['OPENWRT_SOURCE'])
        rc = source / 'package/base-files/files/etc/rc.common'
        procd = source / 'package/system/procd/files/procd.sh'
        for path in ('lib/functions', 'usr/share/libubox', 'var/lock'):
            (self.d / path).mkdir(parents=True)
        (self.d / 'lib/functions.sh').write_text(r'''
list_contains() { eval "local list=\${$1}"; case " $list " in *" $2 "*) return 0;; *) return 1;; esac; }
uci_get() { printf '%s\n' "$4"; }
ubus() { "$MONITOR_UBUS" "$@"; }
''')
        (self.d / 'lib/functions/service.sh').touch()
        (self.d / 'lib/functions/procd.sh').symlink_to(procd)
        (self.d / 'usr/share/libubox/jshn.sh').symlink_to(TOOLS / 'share/libubox/jshn.sh')
        init = self.d / 'npu-jitter'
        init.write_text((ROOT / 'root/etc/init.d/npu-jitter').read_text()
                        .replace('/usr/libexec/flowsense-common.sh', str(self.d / 'common.sh'))
                        .replace('/var/run/npu-jitter.json', str(self.d / 'var/run/npu-jitter.json')))
        return rc, init

    def test_monitor_rc_common_propagates_start_failure_without_losing_trigger(self):
        rc, init = self.monitor_init_fixture()
        self.script('fixture_ubus', '''#!/bin/sh
case "$1:$2:$3" in call:service:set) printf '%s\n' "$4";; call:service:delete) :;; *) exit 1;; esac
''')
        trigger = ['config.change', ['if', ['eq', 'package', 'npu-monitor'],
                   ['run_script', '/etc/init.d/npu-jitter', 'reload']], 1000]
        for target, enabled, action, expected in (('example.com', 1, 'start', 0),
                ('bad target', 0, 'start', 0), ('bad target', 1, 'start', 1),
                ('bad target', 1, 'restart', 1), ('example.com', 1, 'reload', 0)):
            with self.subTest(target=target, enabled=enabled, action=action):
                (self.d / 'etc/config/npu-monitor').write_text(
                    f"config jitter\n option target '{target}'\n option enabled '{enabled}'\n")
                result = subprocess.run([self.busybox, 'ash', str(rc), str(init), action],
                                        env=dict(self.env, IPKG_INSTROOT=str(self.d),
                                                 MONITOR_UBUS=str(self.d / 'bin/fixture_ubus')),
                                        text=True, capture_output=True, timeout=10)
                service = json.loads(result.stdout)
                self.assertEqual(service['triggers'], [trigger])
                instances = service.get('instances', {})
                if enabled and not expected:
                    self.assertEqual([i['command'] for i in instances.values()],
                                     [['/usr/libexec/npu-jitter-daemon', target]])
                else:
                    self.assertFalse(instances)
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertEqual(self.call('getTelemetry').get('probe_state'),
                                 'disabled' if not enabled else 'no_sample')

    def test_init_ignores_uncommitted_monitor_overrides(self):
        rc, init = self.monitor_init_fixture()
        self.script('fixture_ubus', '#!/bin/sh\ncase "$3" in set) printf %s "$4";; delete) :;; *) exit 1;; esac\n')
        config = self.d / 'etc/config/npu-monitor'
        override = self.d / 'override/npu-monitor'
        for action, enabled in (('start', 1), ('reload', 0)):
            with self.subTest(action=action):
                config.write_text(f"config jitter\n option target 'live.example'\n option enabled '{enabled}'\n")
                override.write_text(f"config jitter\n option target 'other.example'\n option enabled '{1-enabled}'\n")
                uci = str(self.d / 'bin/uci')
                subprocess.run([uci, 'set', 'npu-monitor.@jitter[0].target=staged.example'], env=self.env, check=True)
                self.assertEqual(subprocess.check_output([uci, 'get', 'npu-monitor.@jitter[0].enabled'],
                                                         env=self.env, text=True).strip(), str(1-enabled))
                files = (config, override, self.d / 'delta/npu-monitor')
                before = [p.read_bytes() for p in files]
                self.assertEqual(self.call('getSettings')['monitor'], dict(target='live.example', enabled=bool(enabled)))
                result = subprocess.run([self.busybox, 'ash', str(rc), str(init), action], check=True,
                                        env=dict(self.env, IPKG_INSTROOT=str(self.d), MONITOR_UBUS=str(self.d / 'bin/fixture_ubus')),
                                        text=True, capture_output=True, timeout=10)
                instances = json.loads(result.stdout).get('instances', {})
                self.assertEqual([i['command'] for i in instances.values()],
                                 [['/usr/libexec/npu-jitter-daemon', 'live.example']] if enabled else [])
                self.assertEqual(self.call('getTelemetry')['probe_state'], 'no_sample' if enabled else 'disabled')
                self.assertEqual([p.read_bytes() for p in files], before)
                self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def test_monitor_rc_common_does_not_enable_probe_on_failed_enabled_read(self):
        rc, init = self.monitor_init_fixture()
        self.script('fixture_ubus', '''#!/bin/sh
case "$1:$2:$3" in call:service:set) printf '%s\n' "$4";; *) exit 1;; esac
''')
        config = self.d / 'etc/config/npu-monitor'
        config.write_bytes((ROOT / 'root/etc/config/npu-monitor').read_bytes())
        wrapper = (self.d / 'bin/uci').read_text()
        marker = self.d / 'enabled-read-failed'
        self.script('uci', wrapper.replace('#!/bin/sh\n', '''#!/bin/sh
case "$*" in *"get npu-monitor.@jitter[0].enabled") touch "$FAILED_READ"; exit 1;; esac
''', 1))
        env = dict(self.env, IPKG_INSTROOT=str(self.d), FAILED_READ=str(marker),
                   MONITOR_UBUS=str(self.d / 'bin/fixture_ubus'))
        def start():
            return subprocess.run([self.busybox, 'ash', str(rc), str(init), 'start'],
                                  env=env, text=True, capture_output=True, timeout=10)

        control = start()
        self.assertEqual(control.returncode, 0, control.stderr)
        service = json.loads(control.stdout)
        self.assertTrue(service['instances'], 'the shipped absent option still defaults to enabled')
        config.write_text("config jitter\n option target 'example.com'\n option enabled '0'\n")
        marker.unlink(missing_ok=True)
        failed = start()
        self.assertTrue(marker.exists(), 'the existing explicit setting was unreadable')
        failed_service = json.loads(failed.stdout)
        self.assertEqual(failed_service['triggers'], service['triggers'])
        self.assertFalse(failed_service.get('instances'), 'unreadable explicit off must not start the probe')
        self.assertNotEqual(failed.returncode, 0)
        self.script('uci', wrapper)
        recovered = start()
        self.assertEqual(recovered.returncode, 0, recovered.stderr)
        self.assertFalse(json.loads(recovered.stdout).get('instances'))

    def test_monitor_apply_requires_procd_running_and_recovers_matching_pending(self):
        rc, init = self.monitor_init_fixture()
        self.env.update(IPKG_INSTROOT=str(self.d), MONITOR_UBUS=str(self.d / 'bin/ubus'))
        self.script('monitor_restart', f'#!/bin/sh\nprintf restart >> "{self.d}/monitor-restarts"\n'
                    f'exec "{self.busybox}" ash "{rc}" "{init}" restart\n')
        # Advance the bounded wait deterministically, without starting a daemon.
        delays = self.d / 'readback-delays'
        self.script('fixture_delay', f'#!/bin/sh\nprintf "%s\\n" "$1" >> "{delays}"\n')
        rpc = self.d / 'rpc'
        rpc.write_text(rpc.read_text().replace('|| sleep "$delay"', f'|| "{self.d}/bin/fixture_delay" "$delay"'))
        state = self.d / 'service-state'
        self.script('ubus', f'''#!/usr/bin/python3
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
if args[:2] == ['-t', '1']:
    args = args[2:]
state = Path({str(state)!r})
def cmdline(pid, argv):
    entry = Path(os.environ['MONITOR_PROC']) / str(pid) / 'cmdline'
    entry.parent.mkdir(parents=True, exist_ok=True)
    entry.write_bytes(b'\\x00'.join(arg.encode() for arg in argv) + b'\\x00')
if args[:3] == ['call', 'service', 'list']:
    assert json.loads(args[3]) == {{'name': 'npu-jitter'}}
    if os.getenv('PROCD_LIST_FAIL'):
        sys.exit(1)
    current = json.loads(state.read_text()) if state.exists() else {{}}
    instance = current.get('npu-jitter', {{}}).get('instances', {{}}).get('instance1', {{}})
    if (instance.get('command', ['', ''])[1] == os.getenv('PROCD_DELAY_TARGET')
        and Path({str(delays)!r}).exists() and instance['pid'] == int(os.environ['PROCD_OLD_PID'])):
        instance['pid'] += 1
        cmdline(instance['pid'], ['/bin/sh', *instance['command']])
        state.write_text(json.dumps(current))
    print(json.dumps(current))
elif args[:3] == ['call', 'service', 'set']:
    service = json.loads(args[3])
    assert service['name'] == 'npu-jitter'
    instances = service.get('instances', {{}})
    for instance in instances.values():
        fail = instance['command'][1] == os.getenv('PROCD_FAIL_TARGET')
        mode = os.getenv('PROCD_FAIL_MODE') if fail else None
        if mode == 'register':
            sys.exit(1)
        stale = (mode == 'old-pid'
                 or instance['command'][1] == os.getenv('PROCD_DELAY_TARGET'))
        instance['running'] = mode != 'not-running'
        instance['pid'] = int(os.environ['PROCD_OLD_PID']) if stale else os.getpid()
        if not stale:
            cmdline(instance['pid'], ['/sbin/procd'] if mode == 'pre-exec' else ['/bin/sh', *instance['command']])
    state.write_text(json.dumps({{'npu-jitter': {{'instances': instances}}}}))
elif args[:3] == ['call', 'service', 'delete']:
    state.unlink(missing_ok=True)
else:
    sys.exit(1)
''')
        config = self.d / 'etc/config/npu-monitor'
        restarts = self.d / 'monitor-restarts'
        payload = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, enabled=1, target='new.example')
        expected = dict(expected=json.dumps(payload))
        before = self.call('getSettings')['monitor']
        self.assertTrue(self.call('setMonitor', dict(target='example.com', enabled=1))['success'])
        for mode in ('register', 'not-running', 'old-pid', 'pre-exec'):
            with self.subTest(mode=mode):
                self.assertTrue(self.call('saveSettings', payload)['success'])
                old_pid = json.loads(state.read_text())['npu-jitter']['instances']['instance1']['pid']
                result = self.call('applySettings', expected, PROCD_FAIL_TARGET=payload['target'],
                                   PROCD_FAIL_MODE=mode, PROCD_OLD_PID=str(old_pid))
                self.assertEqual(result, dict(success=False, acceleration='unchanged', monitor='failed', monitor_error='apply'))
                saved = self.call('getSettings')
                self.assertEqual(saved['monitor'], before)
                self.assertEqual(saved['pending'], payload)
                self.assertEqual(json.loads(state.read_text())['npu-jitter']['instances']['instance1']['command'][1], 'example.com')
                self.assertEqual(delays.read_text().splitlines(), ['0.25', '0.75'] + ['1'] * 5)
                delays.unlink()
        old_pid = json.loads(state.read_text())['npu-jitter']['instances']['instance1']['pid']
        self.assertTrue(self.call('applySettings', expected, PROCD_DELAY_TARGET=payload['target'],
                                  PROCD_OLD_PID=str(old_pid))['success'])
        self.assertEqual(delays.read_text().splitlines(), ['0.25'])
        self.assertIsNone(self.call('getSettings')['pending'])
        self.assertFalse((self.d / 'var/run/npu-jitter.json').exists(), 'no first-ping requirement')

        # Retained/persisted settings are a no-op only if the intended instance
        # matches. An unreadable state keeps the intent without blind restart.
        self.assertTrue(self.call('saveSettings', payload)['success'])
        config_before = (config.read_bytes(), config.stat().st_mtime_ns)
        restart_before = restarts.read_bytes()
        result = self.call('applySettings', expected, PROCD_LIST_FAIL='1')
        self.assertEqual(result, dict(success=False, acceleration='unchanged', monitor='failed', monitor_error='probe_service'))
        self.assertEqual(self.call('getSettings')['pending'], payload)
        self.assertEqual(restarts.read_bytes(), restart_before)
        state.unlink()
        self.assertFalse(self.call('applySettings', expected, PROCD_FAIL_TARGET=payload['target'], PROCD_FAIL_MODE='register')['success'])
        self.assertEqual(self.call('getSettings')['pending'], payload)
        self.assertTrue(self.call('applySettings', expected)['success'])
        self.assertEqual(restarts.read_bytes(), restart_before + b'restartrestart')
        self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), config_before)
        self.assertTrue(self.call('saveSettings', payload)['success'])
        self.assertTrue(self.call('applySettings', expected)['success'])
        self.assertEqual(restarts.read_bytes(), restart_before + b'restartrestart')

        disabled = dict(payload, enabled=0)
        self.assertTrue(self.call('saveSettings', disabled)['success'])
        self.assertTrue(self.call('applySettings', dict(expected=json.dumps(disabled)))['success'])
        self.assertFalse(json.loads(state.read_text())['npu-jitter']['instances'])
        self.assertIsNone(self.call('getSettings')['pending'])

    def test_monitor_absent_target_matches_init_and_remains_editable(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_text("config jitter\n")
        rc, init = self.monitor_init_fixture()
        self.script('fixture_ubus', '#!/bin/sh\nprintf "%s\\n" "$4"\n')
        service = json.loads(subprocess.check_output([self.busybox, 'ash', str(rc), str(init), 'start'],
            env=dict(self.env, IPKG_INSTROOT=str(self.d), MONITOR_UBUS=str(self.d / 'bin/fixture_ubus'))))
        command = service['instances']['instance1']['command']
        self.assertEqual(command, ['/usr/libexec/npu-jitter-daemon', '223.5.5.5'])
        self.assertEqual(self.call('getSettings')['monitor'], dict(target=command[1], enabled=True))
        self.assertEqual(config.read_text(), "config jitter\n")
        self.run_monitor_form(dict(target=command[1], enabled=True))

    def test_toggle_preserves_target_ownership(self):
        config = self.d / 'etc/config/npu-monitor'
        for explicit in (False, True):
            with self.subTest(explicit=explicit):
                config.write_text("config jitter\n" + (" option target '223.5.5.5'\n" if explicit else ''))
                result = self.call('setMonitor', dict(target='223.5.5.5', enabled=0))
                self.assertTrue(result['success'], result)
                self.assertEqual('option target' in config.read_text(), explicit)
                self.assertEqual(self.call('getSettings')['monitor'], dict(target='223.5.5.5', enabled=False))

    def test_monitor_absent_target_rollback(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_text("config jitter 'main'\n option enabled '0'\n")
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='223.5.5.5', enabled=False))
        self.script('monitor_restart', '#!/bin/sh\n[ "$(uci -q get npu-monitor.main.enabled)" = 0 ]\n')
        self.assertEqual(self.call('setMonitor', dict(target='new.example', enabled=1)),
                         dict(success=False, error='apply'))
        self.assertNotIn('target', config.read_text())
        self.assertEqual(self.call('getSettings')['monitor'], dict(target='223.5.5.5', enabled=False))

    def test_monitor_default_and_individual_read_failures(self):
        config = self.d / 'etc/config/npu-monitor'
        wrapper = (self.d / 'bin/uci').read_text()
        for option in ('', " option enabled '0'\n", " option enabled '1'\n"):
            config.write_text("config jitter\n option target '223.5.5.5'\n" + option)
            before = (config.read_bytes(), config.stat().st_mtime_ns)
            for command in ('show npu-monitor.@jitter[0]', 'get npu-monitor.@jitter[0].target',
                            'get npu-monitor.@jitter[0].enabled'):
                with self.subTest(option=option, failure=command):
                    self.script('uci', wrapper.replace('#!/bin/sh\n', '#!/bin/sh\ncase "$*" in *"' + command + '") exit 1;; esac\n', 1))
                    monitor = self.call('getOverview')['monitor']
                    self.assertEqual(self.call('getSettings')['monitor'], monitor)
                    if not option and command.endswith('.enabled'):
                        self.assertEqual(monitor, dict(target='223.5.5.5', enabled=True))
                    else:
                        self.assertIsNone(monitor)
                    self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), before)
                    self.assertEqual(list((self.d / 'tmp').iterdir()), [])
        self.assertFalse((self.d / 'monitor-restarts').exists())

    def test_multiline_option_cannot_supply_missing_monitor_enabled(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_text("config jitter 'main'\n option target 'example.com'\n"
                          " option note \"contains an apostrophe (')\n"
                          "npu-monitor.main.enabled=0\nend\"\n")
        expected = dict(target='example.com', enabled=True)
        for method in ('getSettings', 'getOverview'):
            with self.subTest(method=method):
                self.assertEqual(self.call(method)['monitor'], expected)
        self.assertEqual(self.call('setMonitor', dict(target='example.com', enabled=1)), dict(success=True))
        self.assertFalse((self.d / 'monitor-restarts').exists(), 'unchanged default must not restart')
        self.assertEqual(self.call('setMonitor', dict(target='example.com', enabled=0)), dict(success=True))
        self.assertEqual(self.call('getSettings')['monitor'], dict(target='example.com', enabled=False))

    def test_monitor_apply_rejects_unknown_old_enabled_and_retains_pending(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_text("config jitter\n option target 'example.com'\n option enabled '0'\n")
        before = (config.read_bytes(), config.stat().st_mtime_ns)
        wrapper = (self.d / 'bin/uci').read_text()
        marker = self.d / 'read-failed'
        self.script('uci', wrapper.replace('#!/bin/sh\n', '#!/bin/sh\ncase "$*" in *"get npu-monitor.@jitter[0].enabled") if [ ! -e "' + str(marker) + '" ]; then touch "' + str(marker) + '"; exit 1; fi;; esac\n', 1))
        restart_marker = self.d / 'restart-failed'
        self.script('monitor_restart', '#!/bin/sh\nif [ ! -e "' + str(restart_marker) + '" ]; then touch "' + str(restart_marker) + '"; exit 1; fi\nexit 0\n')
        payload = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='new.example', enabled=1)
        self.assertTrue(self.call('saveSettings', payload)['success'])
        result = self.call('applySettings')
        self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), before)
        self.assertEqual(result, dict(success=False, acceleration='unchanged', monitor='failed', monitor_error='read'))
        self.assertTrue(marker.exists(), 'the real old-value get must fail')
        self.assertFalse(restart_marker.exists(), 'unknown rollback baseline must prevent writes/restart')
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='example.com', enabled=False))
        self.assertEqual(self.call('getSettings')['pending'], payload)
        self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), '-q', 'changes', 'npu-monitor'], env=self.env), b'')
        self.script('monitor_restart', '#!/bin/sh\nexit 0\n')
        self.assertTrue(self.call('applySettings')['success'])
        self.assertIsNone(self.call('getSettings')['pending'])

    def test_monitor_absent_enabled_first_set_failure_is_restored(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_bytes((ROOT / 'root/etc/config/npu-monitor').read_bytes())
        before = config.read_bytes()
        wrapper = (self.d / 'bin/uci').read_text()
        marker = self.d / 'set-failed'
        self.script('uci', wrapper.replace('#!/bin/sh\n', '#!/bin/sh\ncase "$*" in "set npu-monitor.@jitter[0].target="*) if [ ! -e "' + str(marker) + '" ]; then touch "' + str(marker) + '"; exit 1; fi;; esac\n', 1))
        result = self.call('setMonitor', dict(target='new.example', enabled=0))
        self.assertEqual(config.read_bytes(), before)
        self.assertEqual(result, dict(success=False, error='apply'))
        self.assertTrue(marker.exists())
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='223.5.5.5', enabled=True))
        self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), '-q', 'changes', 'npu-monitor'], env=self.env), b'')
        self.assertTrue(self.call('setMonitor', dict(target='new.example', enabled=0))['success'])

    def test_monitor_rollback_verifies_original_section(self):
        config = self.d / 'etc/config/npu-monitor'
        wrapper = (self.d / 'bin/uci').read_text()
        for original, failure, expected in (
                ('0', '', 'apply'), ('1', '', 'apply'), ('', '', 'apply'),
                ('', 'delete', 'rollback'), ('0', 'show', 'rollback')):
            with self.subTest(original=original, failure=failure):
                config.write_text("config jitter\n option target 'example.com'\n" +
                                  (" option enabled '%s'\n" % original if original else ''))
                marker = self.d / 'restart-failed'
                marker.unlink(missing_ok=True)
                self.script('monitor_restart', '#!/bin/sh\nif [ ! -e "' + str(marker) + '" ]; then touch "' + str(marker) + '"; exit 1; fi\nexit 0\n')
                # A lying delete leaves enabled behind; a failed section read
                # must never be accepted as verified recovery.
                injection = ('case "$*" in *"delete npu-monitor.@jitter[0].enabled") exit 0;; esac\n' if failure == 'delete' else
                             'case "$*" in *"show npu-monitor.@jitter[0]") [ ! -e "' + str(marker) + '" ] || exit 1;; esac\n' if failure == 'show' else '')
                self.script('uci', wrapper.replace('#!/bin/sh\n', '#!/bin/sh\n' + injection, 1))
                old = subprocess.check_output([str(self.d / 'bin/uci'), '-q', 'show', 'npu-monitor.@jitter[0]'], env=self.env)
                self.assertEqual(self.call('setMonitor', dict(target='new.example', enabled=1)), dict(success=False, error=expected))
                self.script('uci', wrapper)
                restored = subprocess.check_output([str(self.d / 'bin/uci'), '-q', 'show', 'npu-monitor.@jitter[0]'], env=self.env)
                if failure == 'delete':
                    self.assertNotEqual(restored, old)
                else:
                    self.assertEqual(restored, old)
                self.assertEqual(subprocess.check_output([str(self.d / 'bin/uci'), '-q', 'changes', 'npu-monitor'], env=self.env), b'')

    def test_monitor_default_ignores_staged_enabled(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_bytes((ROOT / 'root/etc/config/npu-monitor').read_bytes())
        before = (config.read_bytes(), config.stat().st_mtime_ns)
        subprocess.run([str(self.d / 'bin/uci'), 'set', 'npu-monitor.@jitter[0].enabled=0'], env=self.env, check=True)
        delta = (self.d / 'delta/npu-monitor').read_bytes()
        (self.d / 'override/npu-monitor').write_text("config jitter\n option target 'override.example'\n option enabled '0'\n")
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='223.5.5.5', enabled=True))
        self.assertEqual(self.call('getSettings')['monitor'], dict(target='223.5.5.5', enabled=True))
        self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), before)
        self.assertEqual((self.d / 'delta/npu-monitor').read_bytes(), delta)
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])

    def run_monitor_form(self, expected):
        import os
        result = subprocess.run(['node', str(ROOT / 'tests/test_view.js')],
                                env=dict(os.environ, MONITOR_RPC=str(self.d / 'rpc'),
                                         MONITOR_BUSYBOX=self.busybox,
                                         MONITOR_PATH=self.env['PATH'],
                                         MONITOR_EXPECTED=json.dumps(expected)),
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('PASS real UCI monitor', result.stdout)

    def test_status_telemetry_skips_committed_monitor_reads(self):
        overview = self.call('getOverview')
        self.assertIsInstance(overview.pop('monitor'), dict)
        wrapper = (self.d / 'bin/uci').read_text()
        mark = self.d / 'unexpected-uci'
        self.script('uci', wrapper.replace('#!/bin/sh\n', '#!/bin/sh\ntouch ' + str(mark) + '\n', 1))
        telemetry = self.call('getTelemetry')
        self.assertEqual(telemetry.pop('probe_state', None), 'no_sample')
        telemetry.pop('timestamp')
        overview.pop('timestamp')
        self.assertEqual(telemetry, overview)
        self.assertFalse(mark.exists())
        sample = self.d / 'var/run/npu-jitter.json'
        self.script('date', '#!/bin/sh\necho 1000\n')
        value = dict(timestamp=1000, target='example.com', last_ping=1, deviation=0, samples=1, received=1, loss=0)
        sample.write_text(json.dumps(value))
        disabled = sample.with_suffix('.json.disabled')
        disabled.touch()
        off = self.call('getTelemetry')
        self.assertIsNone(off['jitter'])
        self.assertEqual(off['probe_state'], 'disabled')
        disabled.unlink()
        self.assertEqual(self.call('getTelemetry')['jitter'], value)
        sample.write_text(json.dumps(dict(value, timestamp=970)))
        stale = self.call('getTelemetry')
        self.assertIsNone(stale['jitter'])
        self.assertNotIn('probe_state', stale, 'stale data is neither an initial sample nor proof of disablement')
        self.assertFalse(mark.exists())

    def test_monitor_getter_read_failure_is_unknown(self):
        config = self.d / 'etc/config/npu-monitor'
        for contents in ("config unrelated\n option enabled '0'\n",
                         "config jitter\n option target 'bad/target'\n option enabled '1'\n",
                         "config jitter\n option target 'example.com'\n option enabled 'bad'\n",
                         "not valid uci '\n"):
            with self.subTest(contents=contents):
                config.write_text(contents)
                self.assertIsNone(self.call('getOverview')['monitor'])
                self.assertIsNone(self.call('getSettings')['monitor'])
        config.unlink()
        self.assertIsNone(self.call('getOverview')['monitor'])
        self.assertIsNone(self.call('getSettings')['monitor'])
        self.assertEqual(list((self.d / 'tmp').iterdir()), [])
        self.assertFalse((self.d / 'monitor-restarts').exists())

    def test_disabled_probe_keeps_known_state_and_accepts_repaired_target(self):
        config = self.d / 'etc/config/npu-monitor'
        config.write_text("config jitter\n option target 'bad/target'\n option enabled '0'\n")
        self.assertEqual(self.call('getSettings')['monitor'], {'enabled': False, 'target': None})
        self.assertTrue(self.call('saveSettings', dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1,
                                                      target='example.com', enabled=0))['success'])
        self.assertTrue(self.call('applySettings')['success'])
        self.assertEqual(self.call('getSettings')['monitor'], {'enabled': False, 'target': 'example.com'})

    def stage(self, **values):
        return self.call('saveSettings', dict(dict.fromkeys(('hardware', 'vlan', 'pppoe', 'ap', 'enabled'), -1), target='', **values))

    def test_empty_request_without_pending_does_not_create_storage(self):
        self.assertTrue(self.stage()['success'])
        self.assertIsNone(self.call('getSettings')['pending'])
        self.assertTrue(self.call('applySettings')['success'])
        self.assertFalse((self.d / 'etc/flowsense').exists())

    def test_repeat_save_reuses_only_private_matching_pending(self):
        payload = dict(hardware=0, vlan=-1, pppoe=-1, ap=-1, target='same.example', enabled=0)
        pending = self.d / 'etc/flowsense/pending.json'
        def save():
            self.assertEqual(self.call('saveSettings', payload), dict(success=True))
            self.assertEqual(self.call('getSettings')['pending'], payload)
            self.assertEqual(pending.stat().st_mode & 0o7777, 0o600)
            self.assertEqual(pending.parent.stat().st_mode & 0o7777, 0o700)
            return pending.stat().st_ino, pending.stat().st_mtime_ns

        first = save()
        self.assertEqual(save(), first, 'unchanged Save must not replace pending')
        with self.held_lock('settings'):
            self.assertEqual(self.call('saveSettings', payload)['error'], 'busy')
        pending.chmod(0o644)
        self.assertNotEqual(save()[0], first[0], 'do not trust the contents of a public file')
        pending.parent.chmod(0o755)
        second = save()
        original = pending.read_bytes()
        pending.write_bytes(original + b'\n')
        self.assertNotEqual(save()[0], second[0], 'only reuse canonical bytes')
        alias = pending.with_name('link')
        alias.hardlink_to(pending)
        self.assertNotEqual(save()[0], alias.stat().st_ino, 'a shared inode must not be reused')
        self.assertEqual(pending.read_bytes(), original)
        pending.unlink()
        pending.symlink_to(pending.parent / 'missing')
        self.assertEqual(self.call('saveSettings', payload)['error'], 'storage')

    def test_save_expected_snapshot_checks_old_record(self):
        original = dict(hardware=0, vlan=-1, pppoe=1, ap=-1, target='a.example', enabled=1)
        cleanup = dict(original, pppoe=-1, expected=json.dumps(original))
        replacement = dict(original, target='another.example')
        self.assertTrue(self.call('saveSettings', replacement)['success'])
        self.assertEqual(self.call('saveSettings', cleanup), dict(success=False, error='busy'))
        self.assertEqual(self.call('getSettings')['pending'], replacement)
        self.assertTrue(self.call('saveSettings', original)['success'])
        self.assertTrue(self.call('saveSettings', cleanup)['success'])
        self.assertEqual(self.call('getSettings')['pending'], dict(original, pppoe=-1))

    def test_save_compares_reviewed_pending_even_when_absent(self):
        first = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='first.example', enabled=0)
        other = dict(first, target='other.example')
        ok, busy, invalid = dict(success=True), dict(success=False, error='busy'), dict(success=False, error='invalid')
        pending = self.d / 'etc/flowsense/pending.json'
        self.assertEqual(self.call('saveSettings', dict(first, expected=json.dumps(other))), busy)
        self.assertFalse(pending.exists())
        self.assertEqual(self.call('saveSettings', dict(first, expected='null')), ok)
        before = (pending.read_bytes(), pending.stat().st_mtime_ns)
        for expected in ('null', json.dumps(other)):
            self.assertEqual(self.call('saveSettings', dict(other, expected=expected)), busy)
        for expected in (None, False, 0, [], {}, '', '{broken', '{}'):
            self.assertEqual(self.call('saveSettings', dict(other, expected=expected)), invalid)
        self.assertEqual((pending.read_bytes(), pending.stat().st_mtime_ns), before)
        self.assertEqual(self.call('saveSettings', dict(other, expected=json.dumps(first))), ok)
        self.assertEqual(self.call('getSettings')['pending'], other)
        self.assertEqual(self.call('saveSettings', first), ok, 'legacy writer omits expected')
        self.assertEqual(self.call('getSettings')['pending'], first)

    def test_apply_expected_snapshot_rejects_another_sessions_save(self):
        original = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target='a.example', enabled=0)
        replacement = dict(original, target='b.example', enabled=1)
        self.assertTrue(self.call('saveSettings', original)['success'])
        self.assertTrue(self.call('saveSettings', replacement)['success'])
        before = self.snapshot()
        result = self.call('applySettings', dict(expected=json.dumps(original)))
        self.assertEqual(result, dict(success=False, error='busy'))
        self.assertEqual(self.snapshot(), before)
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assertEqual(self.call('getSettings')['pending'], replacement)
        for invalid in (None, False, 0, [], {}, '', 'null', '{broken', json.dumps(dict(target='b.example'))):
            with self.subTest(expected=invalid):
                self.assertEqual(self.call('applySettings', dict(expected=invalid)), dict(success=False, error='invalid'))
                self.assertEqual(self.snapshot(), before)
                self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assertTrue(self.call('applySettings', dict(expected=json.dumps(replacement)))['success'])
        self.assertEqual(self.call('getOverview')['monitor'], dict(target='b.example', enabled=True))
        self.assertIsNone(self.call('getSettings')['pending'])

    def test_post_apply_checkpoint_failures_preserve_completion_and_retry_without_restart(self):
        for operation in ('mktemp', 'mv', 'rm'):
            with self.subTest(operation=operation):
                payload = dict(hardware=0, vlan=-1, pppoe=-1, ap=-1, target=operation + '.example', enabled=0)
                self.assertTrue(self.call('saveSettings', payload)['success'])
                command = '#!/bin/sh\ncase "$*" in *"' + str(self.d / 'etc/flowsense') + '"*) exit 1;; esac\nexec ' + self.busybox + ' ' + operation + ' "$@"\n'
                self.script(operation, command)
                result = self.call('applySettings')
                self.assertFalse(result['success'])
                self.assertEqual(result.get('error'), 'storage')
                self.assertEqual(result.get('acceleration'), 'applied')
                if operation == 'rm':
                    self.assertEqual(result.get('monitor'), 'applied')
                else:
                    self.assertEqual(result.get('monitor'), 'unchanged')
                self.assertIsNotNone(self.call('getSettings')['pending'])
                markers = {name: (self.d / name).read_bytes() if (self.d / name).exists() else b'' for name in ('restarts', 'monitor-restarts')}
                (self.d / 'bin' / operation).unlink()
                (self.d / 'bin' / operation).symlink_to(self.busybox)
                self.assertTrue(self.call('applySettings')['success'])
                self.assertEqual((self.d / 'restarts').read_bytes(), markers['restarts'])
                if operation == 'rm':
                    self.assertEqual((self.d / 'monitor-restarts').read_bytes(), markers['monitor-restarts'])
                self.assertIsNone(self.call('getSettings')['pending'])
                # Reset the next iteration's desired acceleration to the opposite.
                self.assertTrue(self.call('setAcceleration', dict(hardware=1, vlan=-1, pppoe=-1, ap=-1))['success'])

    def test_monitor_checkpoint_retry_does_not_restart_verified_values(self):
        for operation in ('mktemp', 'mv', 'rm'):
            with self.subTest(operation=operation):
                payload = dict(hardware=-1, vlan=-1, pppoe=-1, ap=-1, target=operation + '-monitor.example', enabled=0)
                self.assertTrue(self.call('saveSettings', payload)['success'])
                self.script(operation, '#!/bin/sh\ncase "$*" in *"' + str(self.d / 'etc/flowsense') + '"*) exit 1;; esac\nexec ' + self.busybox + ' ' + operation + ' "$@"\n')
                try:
                    result = self.call('applySettings')
                    self.assertEqual(result, dict(success=False, error='storage', acceleration='unchanged', monitor='applied'))
                    before = (self.d / 'monitor-restarts').read_bytes()
                finally:
                    (self.d / 'bin' / operation).unlink()
                    (self.d / 'bin' / operation).symlink_to(self.busybox)
                self.assertTrue(self.call('applySettings')['success'])
                self.assertEqual((self.d / 'monitor-restarts').read_bytes(), before)
                self.assertIsNone(self.call('getSettings')['pending'])

    def test_pending_save_refresh_apply_partial_retry(self):
        self.assertIsNone(self.call('getSettings')['pending'])
        self.assertFalse((self.d / 'etc/flowsense').exists(), 'read-only load must not create storage')
        before = self.snapshot()
        payload = dict(hardware=0, vlan=-1, pppoe=-1, ap=-1, target='saved.example', enabled=0)
        self.assertTrue(self.call('saveSettings', payload)['success'])
        for path, contents in before.items():
            self.assertEqual((self.d / path).read_bytes(), contents)
        self.assertFalse((self.d / 'restarts').exists())
        self.assertFalse((self.d / 'monitor-restarts').exists())
        self.assertEqual(self.call('getSettings')['pending'], payload)
        pending = self.d / 'etc/flowsense/pending.json'
        self.assertEqual(pending.stat().st_mode & 0o777, 0o600)
        self.assertEqual(pending.parent.stat().st_mode & 0o777, 0o700)
        result = self.call('applySettings', MONITOR_FAIL='1')
        self.assertEqual(result, dict(success=False, acceleration='applied', monitor='failed', monitor_error='rollback'))
        self.assertFalse(self.call()['hardware']['enabled'])
        retry = self.call('getSettings')['pending']
        self.assertEqual(retry['hardware'], -1)
        self.assertEqual(retry['target'], 'saved.example')
        restarts = (self.d / 'restarts').read_bytes()
        self.assertEqual(self.call('applySettings'), dict(success=True, acceleration='unchanged', monitor='applied'))
        self.assertEqual((self.d / 'restarts').read_bytes(), restarts)
        self.assertIsNone(self.call('getSettings')['pending'])
        self.assertIn("saved.example", (self.d / 'etc/config/npu-monitor').read_text())
        self.assertTrue(self.call('saveSettings', dict(payload, hardware=1, target='both.example', enabled=1))['success'])
        self.assertEqual(self.call('applySettings'), dict(success=True, acceleration='applied', monitor='applied'))
        self.assertTrue(self.call()['hardware']['enabled'])

    def test_native_bridge_saved_apply_failure_and_retry(self):
        fixture.AccelerationTest.native_bridge(self)
        for value in (0, 1):
            before = self.config.read_bytes()
            payload = dict(hardware=value, vlan=-1, pppoe=-1, ap=-1, target='', enabled=-1)
            self.assertTrue(self.call('saveSettings', payload)['success'])
            self.assertEqual(self.config.read_bytes(), before)
            self.assertEqual(self.call('getSettings')['pending'], payload)
            if value == 0:
                self.assertFalse((self.d / 'events').exists())
                result = self.call('applySettings', STALE_BRIDGE='1')
                self.assertEqual(result, dict(success=False, acceleration='failed',
                    monitor='unchanged', acceleration_error='apply'))
                self.assertEqual(self.config.read_bytes(), before)
                self.assertEqual(self.call('getSettings')['pending'], payload)
            self.assertEqual(self.call('applySettings'), dict(success=True,
                acceleration='applied', monitor='unchanged'))
            self.assertIsNone(self.call('getSettings')['pending'])
            self.assertIs(self.call()['hardware']['enabled'], bool(value))
            self.assertIs(self.call()['hardware']['configured'], bool(value))

    def test_directory_pending_is_storage_error_for_all_methods(self):
        pending = self.d / 'etc/flowsense/pending.json'
        pending.mkdir(parents=True)
        before = self.snapshot()
        mtimes = {path: (self.d / path).stat().st_mtime_ns for path in before}
        for method in ('saveSettings', 'getSettings', 'applySettings'):
            with self.subTest(method=method):
                result = self.call('saveSettings', dict(hardware=0, vlan=-1, pppoe=-1, ap=-1, target='saved.example', enabled=0)) if method == 'saveSettings' else self.call(method)
                self.assertEqual(result, dict(success=False, error='storage',
                    **({'monitor': dict(target='example.com', enabled=True)} if method == 'getSettings' else {})))
        self.assertEqual(list(pending.iterdir()), [])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual({path: (self.d / path).stat().st_mtime_ns for path in before}, mtimes)
        self.assertFalse((self.d / 'restarts').exists())
        self.assertFalse((self.d / 'monitor-restarts').exists())
        pending.rmdir()
        self.assertTrue(self.stage(hardware=0)['success'])
        self.assertEqual(self.call('getSettings')['pending']['hardware'], 0)
        self.assertTrue(self.call('applySettings')['success'])

    def test_invalid_lock_and_acceleration_failure(self):
        payload = dict(hardware=0, vlan=-1, pppoe=-1, ap=-1, target='', enabled=-1)
        for invalid in (dict(payload, hardware='0'), dict(payload, target='../bad', enabled=1), dict(payload, path='/tmp/evil')):
            self.assertFalse(self.call('saveSettings', invalid)['success'])
        self.assertTrue(self.call('saveSettings', payload)['success'])
        self.assertEqual(self.call('applySettings', RESTART_FAIL='1'), dict(success=False, acceleration='failed', monitor='unchanged', acceleration_error='apply'))
        self.assertEqual(self.call('getSettings')['pending'], payload)
        self.assertTrue(self.call('applySettings')['success'])
        with self.held_lock('settings'):
            self.assertEqual(self.call('saveSettings', payload)['error'], 'busy')
        pending = self.d / 'etc/flowsense/pending.json'
        pending.symlink_to(self.config)
        self.assertEqual(self.call('saveSettings', payload)['error'], 'storage')

