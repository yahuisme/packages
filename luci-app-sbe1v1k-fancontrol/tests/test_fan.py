"""Exercise the installed entry points on a private sysfs and UCI tree only."""
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest

APP = Path(__file__).resolve().parents[1]
UCODE = os.environ.get('UCODE', '/opt/test-tools/openwrt/packages-ci/bin/ucode')
RPC = APP / 'root/usr/libexec/rpcd/luci.sbe1v1kfan'
LEVELS = (36, 72, 128, 255)


def put(file, value):
    file.parent.mkdir(exist_ok=True, parents=True)
    file.write_text(f'{value}\n')


class Fan(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = self.d = Path(tmp.name)
        self.cfg = d / 'etc/config/sbe1v1kfan'
        put(self.cfg, (APP / 'root/etc/config/sbe1v1kfan').read_text())
        self.h = d / 'sys/class/hwmon/hwmon7'
        self.z = d / 'sys/class/thermal/thermal_zone15'
        self.c = d / 'sys/class/thermal/cooling_device8'
        self.script = d / 'fan.uc'
        put(d / 'tmp/sysinfo/board_name', 'askey,sbe1v1k')
        put(self.h / 'name', 'pwmfan')
        put(self.h / 'pwm1_enable', 1)
        put(self.h / 'fan1_input', 1230)
        levels = self.h / 'device/of_node/cooling-levels'
        levels.parent.mkdir(parents=True)
        levels.write_bytes(struct.pack('>4I', *LEVELS))
        put(self.z / 'type', 'top-glue-thermal')
        put(self.z / 'mode', 'enabled')
        put(self.z / 'policy', 'step_wise')
        put(self.z / 'temp', 44250)
        put(self.c / 'type', 'pwm-fan')
        put(self.c / 'max_state', 3)
        for i, t in enumerate((125, 110, 100, 80, 65, 50, 40)):
            put(self.z / f'trip_point_{i}_temp', t * 1000)
            put(self.z / f'trip_point_{i}_hyst', 1000)
            put(self.z / f'trip_point_{i}_type', 'active' if i >= 3 else 'critical' if t > 100 else 'hot')
            if i >= 3:
                (self.z / f'cdev{i}').symlink_to(self.c)
                put(self.z / f'cdev{i}_trip_point', i)
        self.kernel(0)
        src = RPC.read_text()
        self.assertIn("u.load(config + '/sbe1v1kfan')", src)
        for base in ('/sys/', '/etc/config', '/tmp/sysinfo/'):
            self.assertIn("'" + base, src)
            src = src.replace("'" + base, "'" + str(d) + base)
        self.script.write_text(src)

    def kernel(self, state):
        put(self.c / 'cur_state', state)
        put(self.h / 'pwm1', LEVELS[state])

    def mode(self, mode):
        put(self.cfg, f"config fan 'settings'\n\toption mode '{mode}'")

    def snapshot(self):
        # Include mtime to detect even same-value writes. Do not follow the
        # cdev symlinks; record link destinations rather than target data.
        return {str(p): (p.readlink() if p.is_symlink() else
                         (p.read_bytes(), p.stat().st_mtime_ns))
                for root in (self.d / 'sys', self.cfg.parent)
                for p in root.rglob('*') if p.is_symlink() or p.is_file()}

    def call(self, *args, rc=0):
        before = self.snapshot()
        p = subprocess.run([UCODE, '-S', self.script, *args], capture_output=True, text=True, timeout=5)
        self.assertEqual(self.snapshot(), before, args)
        self.assertEqual(p.returncode, rc, p.stderr + p.stdout)
        return p.stdout

    def status(self):
        return json.loads(self.call('call', 'status'))

    def test_cached_governor_target_survives_external_write(self):
        # Linux 6.18.67: cur_state_store changes the driver state, NOT
        # instance.target or cdev.updated. For the fixed [3,3] DT binding,
        # an initialized target of 3 remains 3 on a rising hot sample.
        # thermal_cdev_update only writes if updated is false.
        def tick(state, cached, updated, temp, trend):
            targets = []
            for bound, (threshold, old) in enumerate(zip((40000, 50000, 65000, 80000), cached)):
                # Use samples outside the hysteresis bands. These are
                # initialized instances with fixed lower == upper bounds.
                throttle = temp >= threshold
                if throttle and trend in ('rising', 'dropping'):
                    target = bound  # clamp to [bound, bound]
                elif not throttle and trend == 'dropping':
                    target = None  # THERMAL_NO_TARGET
                else:
                    target = old
                targets.append(target)
                if target != old:
                    updated = False
            return max([0] + [t for t in targets if t is not None]) if not updated else state

        # All four targets already initialized at a hot sample. A sysfs
        # release to 0 leaves those targets and the updated bit untouched.
        hot = (0, 1, 2, 3)
        self.assertEqual(tick(0, hot, True, 85000, 'rising'), 0)
        self.assertEqual(tick(0, (0, 1, 2, None), True, 85000, 'rising'), 3)
        self.assertEqual(tick(0, hot, False, 85000, 'rising'), 3)
        # A forced high state also persists with an unchanged low target.
        self.assertEqual(tick(3, (0, None, None, None), True, 44000, 'stable'), 3)

    def test_modes(self):
        for state in range(4):
            self.kernel(state)
            for mode in ('auto', 'quiet', 'boost', 'full'):
                self.mode(mode)
                self.call('apply', rc=int(mode != 'auto'))
                self.call('stop')  # no app override, irrespective of config
                s = self.status()
                self.assertEqual(s['state'], state)
                self.assertEqual(s['pwm'], LEVELS[state])
                self.assertEqual(s['pending'], mode != 'auto')
                for action in ('tick', 'watch', 'recover'):
                    self.call(action, rc=1)

    def test_nine_steps(self):
        levels = (36, 45, 54, 63, 72, 86, 104, 128, 255)
        quiet = (36, 40, 45, 54, 63, 78, 100, 128, 255)
        self.check_curve((40, 45, 48, 53, 56, 59, 62, 65, 80), levels, quiet, (128,) * 8 + (255,))

    def test_sixteen_steps(self):
        trips = (40, 45, 48, 53, 56, 58, 60, 62, 65, 68, 70, 72, 74, 76, 78, 80)
        levels = (36, 45, 54, 63, 72, 86, 100, 114, 128, 146, 164, 182, 200, 218, 236, 255)
        quiet = (36, 40, 45, 54, 63, 78, 94, 111, 128, 146, 164, 182, 200, 218, 236, 255)
        boost = (128,) * 9 + (146, 164, 182, 200, 218, 236, 255)
        self.check_curve(trips, levels, quiet, boost)

    def check_curve(self, trips, levels, quiet, boost):
        table = self.h / 'device/of_node/cooling-levels'
        table.write_bytes(struct.pack(f'>{len(levels)}I', *levels))
        limit = len(levels) - 1
        put(self.c / 'max_state', limit)
        for i, t in enumerate(reversed(trips), 3):
            put(self.z / f'trip_point_{i}_temp', t * 1000)
            put(self.z / f'trip_point_{i}_hyst', 2000 if t not in (40, 65, 80) else 1000)
            put(self.z / f'trip_point_{i}_type', 'active')
            if i > 6:
                (self.z / f'cdev{i}').symlink_to(self.c)
                put(self.z / f'cdev{i}_trip_point', i)
        profile = self.h / 'device/cooling_profile'
        self.assertIs(self.status()['profile_supported'], False)
        put(profile, 0)
        for mode, wanted, outputs in [('quiet', 1, quiet), ('boost', 2, boost),
                                      ('full', 3, (255,) * len(levels)), ('quiet', 1, quiet), ('auto', 0, levels)]:
            self.mode(mode)
            put(self.c / 'cur_state', limit)
            put(self.h / 'pwm1', 255)
            before = self.snapshot()
            subprocess.run([UCODE, '-S', self.script, 'apply'], check=True, timeout=5)
            after = self.snapshot()
            self.assertEqual(profile.read_text(), f'{wanted}\n')
            for snap in (before, after):
                del snap[str(profile)]
            self.assertEqual(before, after)
            for state, pwm in enumerate(outputs):
                put(self.c / 'cur_state', state)
                put(self.h / 'pwm1', pwm)
                st = self.status()
                self.assertEqual((st['state'], st['max_state'], st['profile']), (state, limit, wanted))
                self.assertTrue(st['profile_supported'])
                self.assertFalse(st['pending'] or st['fault'])
                put(self.h / 'pwm1', pwm - 1)
                self.assertTrue(self.status()['fault'])
        self.mode('full')
        hot = 3 + limit - trips.index(65)
        for file, bad in [(self.z / 'trip_point_5_hyst', 1000), (self.z / f'trip_point_{hot}_hyst', 2000),
                          (self.c / 'max_state', 3), (self.z / 'trip_point_8_temp', 50000),
                          (table, struct.pack(f'>{len(levels)}I', 37, *levels[1:])),
                          (table, table.read_bytes() + b'\0')]:
            old = file.read_bytes()
            file.write_bytes(bad) if isinstance(bad, bytes) else put(file, bad)
            self.assertFalse(self.status()['supported'])
            self.call('apply', rc=1)
            file.write_bytes(old)

    def test_auto_rechecks_stale_output(self):
        self.kernel(1)
        profile = self.h / 'device/cooling_profile'
        put(profile, 0)
        for action in ('apply', 'stop'):
            self.call(action)  # healthy auto must not write
            put(self.h / 'pwm1', 54)
            self.assertTrue(self.status()['fault'])
            os.utime(profile, (1, 1))
            p = subprocess.run([UCODE, '-S', self.script, action], capture_output=True, timeout=5)
            self.assertNotEqual(p.returncode, 0)  # private files cannot run the driver
            self.assertGreater(profile.stat().st_mtime, 1)
            self.assertEqual(profile.read_text(), '0\n')
            self.assertTrue(self.status()['fault'])
            self.kernel(1)
            self.assertFalse(self.status()['fault'])

    def test_native_profile(self):
        profile = self.h / 'device/cooling_profile'
        put(profile, 0)
        self.call('apply')  # default no write, including mtime
        def apply(action, wanted):
            before = self.snapshot()
            p = subprocess.run([UCODE, '-S', self.script, action], capture_output=True, text=True, timeout=5)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual(profile.read_text(), f'{wanted}\n')
            after = self.snapshot()
            self.assertEqual({k:v for k,v in after.items() if k != str(profile)},
                             {k:v for k,v in before.items() if k != str(profile)})
        # A hot demand has the same physical output for every profile.
        self.kernel(3)
        for mode, wanted in [('quiet', 1), ('boost', 2), ('full', 3), ('quiet', 1), ('auto', 0)]:
            self.mode(mode)
            apply('apply', wanted)
            # Fake sysfs does not run the driver: supply the expected native
            # demand/output separately for status-only assertions.
            for state in range(4):
                self.kernel(state)
                outputs = (LEVELS, (36, 54, 128, 255), (128, 128, 128, 255), (255,) * 4)
                put(self.h / 'pwm1', outputs[wanted][state])
                st = self.status()
                self.assertEqual(st['state'], state)
                self.assertEqual(st['profile'], wanted)
                self.assertTrue(st['profile_supported'])
                self.assertFalse(st['pending'])
                self.assertFalse(st['fault'])
        self.call('apply')
        self.mode('quiet')
        apply('apply', 1)
        self.kernel(1)
        self.assertTrue(self.status()['fault'])  # PWM still 72 instead of 54
        self.kernel(3)
        self.assertFalse(self.status()['fault'])
        apply('stop', 0)
        self.mode('full')
        apply('apply', 3)
        put(self.z / 'policy', 'user_space')
        self.call('apply', rc=1)
        apply('stop', 0)
        put(self.z / 'policy', 'step_wise')
        self.assertTrue(self.status()['pending'])
        # Fail before writing; existing request remains intact.
        put(profile, 3)
        self.mode('auto')
        original = self.script.read_text()
        self.script.write_text(original.replace("system(['/bin/sh', '-c',", "system(['/bin/sh', '-c', 'exit 1',"))
        self.call('apply', rc=1)
        self.call('stop', rc=1)
        self.script.write_text(original)
        # Simulate success return without changing the observed request.
        self.script.write_text(original.replace("system(['/bin/sh', '-c',", "system(['/bin/sh', '-c', 'exit 0',"))
        self.call('apply', rc=1)
        self.script.write_text(original)
        apply('apply', 0)
        put(profile, 'bad')
        self.call('apply', rc=1)
        self.assertTrue(self.status()['fault'], 'unreadable profile is not stock automatic')
        self.mode('boost')
        self.call('apply', rc=1)

    def test_profile_capability(self):
        profile = self.h / 'device/cooling_profile'
        self.assertIs(self.status()['profile_supported'], False)
        put(profile, 'bad')
        self.assertIsNone(self.status()['profile_supported'])
        put(profile, 0)
        self.assertIs(self.status()['profile_supported'], True)
        (self.z / 'policy').unlink()
        self.assertIsNone(self.status()['profile_supported'])

    def test_rpc_is_read_only(self):
        self.mode('full')
        self.assertEqual(json.loads(self.call('list')), {'status': {}})
        self.call('call', 'apply', rc=1)
        self.assertEqual(self.status(), dict(supported=True, max_state=3, temp=44250, state=0, pwm=36,
                                             rpm=1230, mode='full', pending=True, fault=False,
                                             profile=None, profile_supported=False))
        put(self.h / 'fan1_input', 0)
        put(self.z / 'temp', 0)
        self.assertEqual(self.status()['rpm'], 0)
        self.assertEqual(self.status()['temp'], 0)
        self.assertTrue(self.status()['fault'])
        (self.h / 'fan1_input').unlink()
        self.assertIsNone(self.status()['rpm'])
        self.assertFalse(self.status()['fault'])
        for invalid in ('', '099', '+5', '1e6', '-0', '1.5', '9' * 120, '3\n45'):
            put(self.z / 'temp', invalid)
            self.assertIsNone(self.status()['temp'], invalid)

    def test_reject_foreign_or_changed_hardware(self):
        self.mode('full')
        put(self.h / 'device/cooling_profile', 0)
        for file, wrong in [(self.d / 'tmp/sysinfo/board_name', 'other'), (self.h / 'name', 'nct7802'),
                            (self.h / 'pwm1_enable', 0), (self.c / 'type', 'cpufreq'),
                            (self.h / 'device/of_node/cooling-levels', 'bad'), (self.c / 'max_state', 4),
                            (self.z / 'policy', 'user_space'), (self.z / 'mode', 'disabled'),
                            (self.z / 'cdev3_trip_point', 1), (self.z / 'trip_point_4_temp', 66000)]:
            with self.subTest(file=file):
                old = file.read_bytes()
                put(file, wrong)
                self.call('apply', rc=1)
                self.assertFalse(self.status()['supported'])
                file.write_bytes(old)
        (self.z / 'cdev4').unlink()
        self.call('apply', rc=1)
        self.assertFalse(self.status()['supported'])
        (self.z / 'cdev4').symlink_to(self.c)
        put(self.h.parent / 'hwmon9/name', 'pwmfan')
        self.call('apply', rc=1)
        self.assertFalse(self.status()['supported'])

    def test_config(self):
        for bad in ("config fan 'settings'\n list mode 'full'", "config fan 'settings'\n option mode '255'",
                    "config wrong 'settings'\n option mode 'full'", "config fan 'other'", ''):
            put(self.cfg, bad)
            self.call('apply', rc=1)
            self.assertIsNone(self.status()['mode'])

    def test_procd_contract(self):
        init = APP / 'root/etc/init.d/sbe1v1kfan'
        self.assertTrue(os.access(init, os.X_OK) and os.access(RPC, os.X_OK))
        wrapper = self.d / 'fan'
        wrapper.write_text(f'#!/bin/sh\nexec "{UCODE}" -S "{self.script}" "$@"\n')
        wrapper.chmod(0o700)
        def invoke(action, expected=0):
            before = self.snapshot()
            p = subprocess.run(['busybox', 'ash', '-c', """
                . "$1"; FAN=$2
                procd_open_instance() { echo 'unexpected worker'; }; procd_close_instance() { :; }
                procd_set_param() { echo "$*"; }; procd_add_reload_trigger() { echo "trigger $*"; }
                if [ "$3" = start ]; then
                    start_service; service_triggers
                    if type service_started >/dev/null 2>&1; then service_started; fi
                else
                    stop_service
                    if type service_stopped >/dev/null 2>&1; then service_stopped; fi
                fi
            """, 'fixture', init, wrapper, action], text=True, capture_output=True, timeout=5)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(p.returncode, expected, p.stderr)
            self.assertEqual(p.stdout.strip(), 'trigger sbe1v1kfan' if action == 'start' else '')
        invoke('start')
        invoke('stop')
        for mode in ('quiet', 'boost', 'full', 'bad'):
            self.mode(mode)
            invoke('start', 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
