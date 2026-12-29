"""Run read-only collectors against isolated command fixtures, never hardware."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parents[1]


class ProbeTests(unittest.TestCase):
    def test_mt7996_components(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = (APP/'root/usr/libexec/wifi7-firmware').read_text().replace('/tmp/sysinfo/board_name', str(root/'board'))
            (root/'board').write_text('gemtek,w1700k\n')
            lines = ['WM Firmware Version: old', 'DSP Firmware Version: v1, Build Time: 20261001',
                     'WA Firmware Version: v2', 'WM Firmware Version: v1, Build Time: 20261001']
            (root/'dmesg').write_text('#!/bin/sh\n' + ''.join("echo 'mt7996e 0000:01:00.0: "+s+"'\n" for s in lines))
            (root/'dmesg').chmod(0o755)
            out = subprocess.check_output(['busybox','ash','-c',source], env=dict(os.environ, PATH=directory+':/usr/bin:/bin'), text=True)
            self.assertEqual(out.splitlines(),[lines[3],lines[1],lines[2]])

    def test_wireless_sensors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = (APP/'root/usr/libexec/wifi7-status').read_text().replace('/sys/class/hwmon',directory).replace('/var/run/hostapd', str(root/'sockets'))
            for i,(name,raw) in enumerate([('cpu','89000'),('ath12k_hwmon','34500'),('mt7996_phy0.0','0'),
                                          ('mt7996_phy0_2','45010'),('mt7996_phy0.1','bad'),('ath12k_hwmon','170000')]):
                d = root/('hwmon%d'%i)
                d.mkdir()
                (d/'name').write_text(name+'\n')
                (d/'temp1_input').write_text(raw+'\n')
            out = subprocess.check_output(['busybox','ash','-c',source],env={'PATH':directory+':/usr/bin:/bin'},text=True)
            self.assertEqual([s for s in out.splitlines() if s.startswith('@@ temperature')],
                             ['@@ temperature ath12k 34500','@@ temperature mt76 0','@@ temperature mt76 45010'])

    def test_periodic_status_does_not_read_kernel_log(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'iw').write_text('#!/bin/sh\nexit 0\n')
            (root / 'dmesg').write_text('#!/bin/sh\nprintf called > "$CALL_LOG"\n')
            for name in ['iw', 'dmesg']:
                (root / name).chmod(0o755)
            env = dict(os.environ, PATH=directory+':/usr/bin:/bin', CALL_LOG=str(root/'calls'))
            result = subprocess.run(['sh', str(APP/'root/usr/libexec/wifi7-status')], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertFalse((root/'calls').exists(), 'Periodic probe must not reread dmesg')

    def test_all_collectors_reject_arguments(self):
        for script in (APP/'root/usr/libexec').iterdir():
            result = subprocess.run(['sh', str(script), 'unexpected'], capture_output=True)
            self.assertEqual(result.returncode, 2, script.name)

    def test_status_rejects_extra_or_empty_arguments(self):
        script = APP / 'root/usr/libexec/wifi7-status'
        for args in ([''], ['', 'unexpected'], ['summary', 'unexpected']):
            with self.subTest(args=args):
                result = subprocess.run(['sh', str(script), *args], capture_output=True)
                self.assertEqual(result.returncode, 2)

    def test_summary_reuses_the_same_collector(self):
        wrapper = (APP/'root/usr/libexec/wifi7-status-summary').read_text()
        self.assertIn('exec "${0%/*}/wifi7-status" summary', wrapper)
        self.assertNotIn('probe survey', wrapper)
        # No iw in PATH: both modes emit only the devices frame, so identical.
        env = dict(os.environ, PATH='/usr/bin:/bin')
        brief = subprocess.run([str(APP/'root/usr/libexec/wifi7-status-summary')], env=env, capture_output=True, text=True)
        full = subprocess.run(['sh', str(APP/'root/usr/libexec/wifi7-status')], env=env, capture_output=True, text=True)
        self.assertEqual(brief.returncode, 0)
        self.assertEqual(brief.stdout, full.stdout)

    def test_ath12k_firmware_and_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            board = root/'board_name'
            board.write_text('askey,sbe1v1k\n')
            env = dict(os.environ, PATH=directory+':/usr/bin:/bin')
            for command, content in {
                'dmesg': 'mt7996: firmware version other\nath12k_pci 0001:01:00.0: fw_version 0x111 fw_build_id old\n'
                         'ath12k_pci 0002:01:00.0: fw_version 0x222 fw_build_id second\n'
                         '[   12.000] ath12k_wifi7_pci 0001:01:00.0: fw_version 0x333 fw_build_timestamp now fw_build_id new\n'
                         'ath12k_pci 0003:01:00.0: fw_version 0x444 fw_build_id third\n'
                         'ath12k_pci: password=secret\n',
                'logread': 'QCN9274 hw2.0\nath12k key=private\n',
                'wifi7-status': '@@ devices 0\n'
            }.items():
                (root/command).write_text('#!/bin/sh\nprintf \'%s\' \''+content+"'\n")
                (root/command).chmod(0o755)

            def run(name):
                source = (APP/'root/usr/libexec'/name).read_text()
                source = source.replace('/tmp/sysinfo/board_name', str(board))
                source = source.replace('export PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'export PATH')
                source = source.replace('/usr/libexec/wifi7-status', 'wifi7-status')
                return subprocess.check_output(['busybox','ash','-c',source], env=env, text=True)

            version = run('wifi7-firmware')
            self.assertEqual(version.splitlines()[0], '@@ ath12k')
            self.assertEqual(version.count('fw_version'), 3)
            for word in ('second', 'new', 'third'):
                self.assertIn(word, version)
            self.assertNotRegex(version, 'old|other|secret')
            output = run('wifi7-diagnostics')
            self.assertIn('ath12k_pci', output)
            self.assertIn('QCN9274 hw2.0', output)
            self.assertNotRegex(output, 'private|secret')
            (root/'dmesg').write_text('#!/bin/sh\nexit 1\n')
            self.assertEqual(run('wifi7-firmware'), '@@ ath12k\n')

    def test_firmware_is_bounded_and_argument_rejecting(self):
        script = APP/'root/usr/libexec/wifi7-firmware'
        self.assertTrue(script.exists())
        result = subprocess.run(['sh', str(script), 'unexpected'], capture_output=True)
        self.assertEqual(result.returncode, 2)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root/'dmesg').write_text('#!/bin/sh\nprintf "noise\\nmt7996: firmware version old\\nmt7996: firmware version new\\n"\n')
            (root/'dmesg').chmod(0o755)
            result = subprocess.run(['sh', str(script)], env=dict(os.environ, PATH=directory+':/usr/bin:/bin'), capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout.strip(), 'firmware version new')
            (root/'dmesg').write_text('#!/bin/sh\nprintf "mt7996: firmware version ' + 'x'*1024 + '\\n"\n')
            result = subprocess.run(['sh', str(script)], env=dict(os.environ, PATH=directory+':/usr/bin:/bin'), capture_output=True, text=True)
            self.assertEqual(len(result.stdout.rstrip('\n')), 512)


if __name__ == '__main__':
    unittest.main()
