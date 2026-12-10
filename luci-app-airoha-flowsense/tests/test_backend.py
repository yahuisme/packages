import json
import os
import pathlib
import shlex
import shutil
import subprocess
import tempfile
import unittest

root = pathlib.Path(__file__).resolve().parents[1]


def get_dependency(name):
    requested = os.environ.get(name.upper() + '_BIN') or name
    found = shutil.which(requested)
    return str(pathlib.Path(found).resolve()) if found else None


UCI = get_dependency('uci')
JSONFILTER = get_dependency('jsonfilter')
BUSYBOX = get_dependency('busybox')


@unittest.skipUnless(UCI and JSONFILTER and BUSYBOX, 'uci, jsonfilter and busybox binaries are required')
class BackendRealToolsTest(unittest.TestCase):
    def test_backend_durable_apply(self):
        assert UCI and JSONFILTER and BUSYBOX
        with tempfile.TemporaryDirectory() as td:
            d = pathlib.Path(td)
            for name in ('bin', 'config', 'delta', 'override', 'fresh'):
                (d / name).mkdir()
            (d / 'config/npu-monitor').write_text("config jitter\n option target '223.5.5.5'\n option enabled '1'\n")
            common = root / 'root/usr/libexec/flowsense-common.sh'
            rpc = (root / 'root/usr/libexec/rpcd/luci.airoha_flowsense').read_text().replace(
                '/usr/libexec/flowsense-common.sh', str(common)).replace(
                '/etc/init.d/npu-jitter restart', 'fake_restart').replace(
                '/proc/$pid/cmdline', str(d / 'proc/$pid/cmdline')).replace(
                '/var/run/flowsense-settings.flock', str(d / 'monitor.flock')).replace(
                '/usr/share/libubox/jshn.sh', str(pathlib.Path(UCI).parents[1] / 'share/libubox/jshn.sh'))
            (d / 'rpc').write_text(rpc)

            (d / 'bin/jsonfilter').symlink_to(JSONFILTER)
            (d / 'bin/uci').write_text('''#!/bin/sh
if [ -n "$FAIL_COMMAND" ] && [ "$1" = "$FAIL_COMMAND" ] && [ ! -e "$FAIL_MARKER" ]; then
    touch "$FAIL_MARKER"
    exit 1
fi
exec ''' + shlex.join([UCI, '-c', str(d / 'config'), '-C', str(d / 'override'), '-t', str(d / 'delta')]) + ' "$@"\n')
            (d / 'bin/fake_restart').write_text('''#!/bin/sh
printf 'restart\n' >> "$RESTART_LOG"
if [ "$FAIL_RESTART" = 1 ] && [ ! -e "$FAIL_MARKER" ]; then
    touch "$FAIL_MARKER"
    exit 1
fi
''')
            (d / 'bin/ubus').write_text('''#!/bin/sh
[ "$*" = '-t 1 call service list {"name":"npu-jitter"}' ] || exit 1
if [ "$(uci -q get npu-monitor.@jitter[0].enabled)" = 0 ]; then
    printf '{}'
else
    target=$(uci -q get npu-monitor.@jitter[0].target) || exit 1
    mkdir -p "$MONITOR_PROC/$$"
    printf '%s\\0' /bin/sh /usr/libexec/npu-jitter-daemon "$target" > "$MONITOR_PROC/$$/cmdline"
    printf '{"npu-jitter":{"instances":{"instance1":{"running":true,"pid":%s,"command":["/usr/libexec/npu-jitter-daemon","%s"]}}}}' "$$" "$target"
fi
''')
            for p in (d / 'bin').iterdir():
                if not p.is_symlink():
                    p.chmod(0o755)
            env = dict(os.environ, PATH=str(d / 'bin') + ':' + os.environ['PATH'],
                       FAIL_MARKER=str(d / 'failed'), RESTART_LOG=str(d / 'restarts'),
                       MONITOR_PROC=str(d / 'proc'))

            def call(method, payload=None, extra=None):
                assert BUSYBOX
                result = subprocess.run([BUSYBOX, 'ash', str(d / 'rpc'), 'call', method],
                                        input=json.dumps(payload or {}) + '\n', text=True,
                                        capture_output=True, env=dict(env, **(extra or {})), timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)

            def persisted():
                assert UCI
                return tuple(subprocess.check_output(
                    [UCI, '-c', str(d / 'config'), '-C', str(d / 'override'), '-t', str(d / 'fresh'), 'get',
                     'npu-monitor.@jitter[0].' + key], text=True).strip()
                             for key in ('target', 'enabled'))

            initial = persisted()
            original_bytes = (d / 'config/npu-monitor').read_bytes()
            subprocess.check_call([str(d / 'bin/uci'), 'set',
                                   'npu-monitor.@jitter[0].target=staged.example'], env=env)
            staged = subprocess.check_output([str(d / 'bin/uci'), 'changes', 'npu-monitor'], env=env)
            self.assertEqual(call('setMonitor', {'target': 'example.com', 'enabled': 0})['error'], 'pending_changes')
            self.assertEqual((d / 'config/npu-monitor').read_bytes(), original_bytes)
            self.assertEqual(subprocess.check_output([str(d / 'bin/uci'), 'changes', 'npu-monitor'], env=env), staged)
            self.assertFalse((d / 'restarts').exists())
            subprocess.check_call([str(d / 'bin/uci'), 'revert', 'npu-monitor'], env=env)
            self.assertFalse(call('setMonitor', {'target': 'bad"target', 'enabled': 1})['success'])
            self.assertEqual(persisted(), initial)
            self.assertFalse((d / 'restarts').exists())

            for failure in ({'FAIL_COMMAND': 'set'}, {'FAIL_COMMAND': 'commit'}, {'FAIL_RESTART': '1'}):
                (d / 'failed').unlink(missing_ok=True)
                self.assertFalse(call('setMonitor', {'target': 'example.com', 'enabled': 0}, failure)['success'])
                self.assertTrue((d / 'failed').exists(), failure)
                self.assertEqual(persisted(), initial, failure)

            self.assertTrue(call('setMonitor', {'target': 'example.com', 'enabled': 0})['success'])
            self.assertEqual(persisted(), ('example.com', '0'))
            self.assertTrue((d / 'restarts').read_text().splitlines())



if __name__ == '__main__':
    unittest.main()
