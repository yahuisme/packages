"""Upgrade hook uses real ash/private command boundaries; no host defaults."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import test_reload

APP=Path(__file__).resolve().parents[1]

class UpgradeDefaults(unittest.TestCase):
    def test_upgrade_initializes_once_and_preserves_reload_status(self):
        source = (APP / 'root/etc/uci-defaults/luci-homeproxy').read_text()
        for mode in ('client', 'server', 'none'):
            for status in (0, 1, 2, 3):
                with self.subTest(mode=mode, status=status), tempfile.TemporaryDirectory(prefix='hp-upgrade-') as directory:
                    root = Path(directory)
                    run = root / 'run'
                    run.mkdir()
                    (root / 'rom').mkdir()
                    if mode != 'none':
                        (run / ('sing-box-' + ('c' if mode == 'client' else 's') + '.json')).write_text('OLD')
                    code = (source.replace('/usr/libexec/homeproxy-runtime-init', 'runtime_init')
                            .replace('/etc/init.d/homeproxy', 'homeproxy_init').replace('/var/run/homeproxy', str(run))
                            .replace('/rom/etc/homeproxy/resources', str(root / 'rom'))
                            .replace('/etc/homeproxy/scripts/update_resources.sh', 'rules_init')
                            .replace('/etc/homeproxy/dashboard', str(root / 'dashboard')).replace('/tmp/luci-', str(root / 'luci-')))
                    pre = r'''
ucode() { :; }
rules_init() { [ "$*" = "rules bundled" ] || exit 1; printf 'bundled\n' >> "$EVENTS"; return 3; }
runtime_init() { printf 'standalone\n' >> "$EVENTS"; return "$STATUS"; }
homeproxy_init() { printf '%s\n' "$1" >> "$EVENTS"; return "$STATUS"; }
'''
                    result = subprocess.run(['busybox', 'ash', '-c', pre + code],
                                            env=dict(os.environ, EVENTS=str(root / 'events'), STATUS=str(status)),
                                            capture_output=True, text=True, timeout=5)
                    self.assertEqual((root / 'events').read_text().splitlines(),
                                     (['standalone'] if status else ['standalone', 'bundled']) if mode == 'none' else ['reload'])
                    self.assertEqual(result.returncode, (1 if status else 0) if mode == 'none' else status, result.stderr)
                    if mode != 'none' and status == 2:
                        self.assertIn('runtime applied', result.stderr)
                    if mode != 'none' and status == 3:
                        self.assertIn('recovery retained', result.stderr)

    def test_native_upgrade_reload_keeps_old_runtime_on_preparation_failure(self):
        for fault in ['runtime-init','generate']:
            with self.subTest(fault=fault):
                test_reload.Reload().run_case(fault,mode='both',operation='reload',preexisting=True)

if __name__=='__main__':unittest.main()
