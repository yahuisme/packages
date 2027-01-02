"""Real BusyBox ash and private crontabs; lock/service boundaries are isolated."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

INIT = Path(__file__).resolve().parents[1] / 'root/etc/init.d/homeproxy'
OTHER = '7 3 * * * /unrelated\n'
JOB = '0 */6 * * * /etc/homeproxy/scripts/update_crond.sh #homeproxy_autosetup\n'


class SubscriptionCron(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='homeproxy-cron-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.table = self.root / 'root'
        self.notice = self.root / 'cron.update'
        self.table.write_text(OTHER)

    def run_cron(self, commands):
        source = INIT.read_text()
        source = source[source.index('validate_cron_number()'):source.index('_homeproxy_start_service()')]
        # Intercept the absolute service boundary even when testing old code.
        source = source.replace('/etc/init.d/cron', 'cron_service')
        preamble = r'''
CRON_FILE="$ROOT/root"
CRON_LOCK="$ROOT/lock"
CRON_TAG='#homeproxy_autosetup'
HP_DIR='/etc/homeproxy'
awk() { busybox awk "$@"; }
sed() { busybox sed "$@"; }
grep() { busybox grep "$@"; }
ls() { busybox ls "$@"; }
lock() { printf '%s\n' "$*" >> "$ROOT/lock-trace"; }
log() { printf '%s\n' "$*" >> "$ROOT/log"; }
cron_service() { printf '%s\n' "$*" >> "$ROOT/service-calls"; return 0; }
config_get_bool() { eval "$1=\${AUTO_UPDATE:-0}"; }
config_get() { eval "$1=\"\${SCHEDULE:-0 */6 * * *}\""; }
'''
        result = subprocess.run(
            ['busybox', 'ash'], input=preamble + source + '\n' + commands,
            env=dict(os.environ, ROOT=str(self.root)), capture_output=True, text=True,
            timeout=10)
        self.assertFalse((self.root / 'service-calls').exists(),
                         'must notify crond without reloading/restarting its service')
        return result

    def test_add_notifies_without_restarting_cron(self):
        result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB)
        self.assertEqual(self.notice.read_text(), 'root\n')
        self.assertEqual(self.table.stat().st_mode & 0o777, 0o600)

    def test_disabled_leaves_unterminated_unrelated_job_untouched(self):
        self.table.write_text(OTHER.rstrip('\n'))
        result = self.run_cron("configure_subscription_cron 0 ''")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER.rstrip('\n'))
        self.assertFalse(self.notice.exists())

    def test_disabled_fast_path_preserves_permissions_notification_and_errors(self):
        pending = self.root / '.homeproxy-notify-pending'
        pending.touch()
        self.table.write_text(OTHER.rstrip() + ' #homeproxy_autosetup_extra')
        self.table.chmod(0o644)
        inode = self.table.stat().st_ino
        result = self.run_cron("mktemp() { return 1; }; configure_subscription_cron 0 ''")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.stat().st_ino, inode)
        self.assertEqual(self.table.stat().st_mode & 0o777, 0o600)
        self.assertFalse(pending.exists())
        self.assertEqual(self.notice.read_text(), 'root\n')
        result = self.run_cron("mktemp() { return 1; }; chmod() { return 1; }; configure_subscription_cron 0 ''")
        self.assertEqual(result.returncode, 0, 'an already-private table must not be rewritten or chmodded')
        self.table.chmod(0o644)
        for fault in ('grep() { return 2; }', 'ls() { return 1; }', 'chmod() { return 1; }'):
            result = self.run_cron(fault + "; configure_subscription_cron 0 ''")
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(self.table.stat().st_ino, inode)
            self.assertEqual((self.root / 'lock-trace').read_text().splitlines()[-1],
                             '-u ' + str(self.root / 'lock'))

    def test_add_after_unterminated_unrelated_job(self):
        self.table.write_text(OTHER.rstrip('\n'))
        result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB)

    def test_no_staging_for_absent_disabled_or_unchanged_private_table(self):
        self.table.unlink()
        guard = 'mktemp() { return 1; }; chmod() { return 1; }; '
        self.assertEqual(self.run_cron(guard + "configure_subscription_cron 0 ''").returncode, 0)
        self.assertFalse(self.table.exists())
        self.assertFalse(self.notice.exists())
        self.table.write_text(OTHER + JOB)
        self.table.chmod(0o600)
        pending = self.root / '.homeproxy-notify-pending'
        pending.touch()
        self.assertEqual(self.run_cron(guard + "configure_subscription_cron 1 '0 */6 * * *'").returncode, 0)
        self.assertEqual(self.notice.read_text(), 'root\n')
        self.assertFalse(pending.exists())

    def test_duplicate_or_unterminated_job_still_gets_repaired(self):
        for content in (JOB + OTHER + JOB, OTHER + JOB.rstrip()):
            self.table.write_text(content)
            self.table.chmod(0o600)
            result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.table.read_text(), OTHER + JOB)

    def test_unchanged_does_not_notify(self):
        self.table.write_text(OTHER + JOB)
        result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB)
        self.assertFalse(self.notice.exists())

    def test_change_appends_notification(self):
        self.table.write_text(OTHER + JOB)
        self.notice.write_text('another-user\n')
        result = self.run_cron("configure_subscription_cron 1 '15 */8 * * *'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB.replace('0 */6', '15 */8'))
        self.assertEqual(self.notice.read_text(), 'another-user\nroot\n')

    def test_remove_notifies_once(self):
        self.table.write_text(OTHER + JOB)
        result = self.run_cron("configure_subscription_cron 0 '' && configure_subscription_cron 0 ''")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER)
        self.assertEqual(self.notice.read_text(), 'root\n')

    def test_first_install(self):
        self.table.unlink()
        result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), JOB)
        self.assertEqual(self.notice.read_text(), 'root\n')

    def test_invalid_schedule_removes_only_own_job(self):
        self.table.write_text(OTHER + JOB)
        result = self.run_cron("configure_subscription_cron 1 '60 * * * *'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.table.read_text(), OTHER)
        self.assertEqual(self.notice.read_text(), 'root\n')
        self.assertIn('invalid', (self.root / 'log').read_text())

    def test_notification_write_failure_is_reported(self):
        self.notice.mkdir()
        result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('cron.update', result.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB)
        self.notice.rmdir()

        # A separate invocation with unchanged input must complete notification.
        retry = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertEqual(self.notice.read_text() if self.notice.exists() else '', 'root\n')
        again = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.notice.read_text(), 'root\n')

    def test_pending_marker_open_failure_releases_lock_and_can_retry(self):
        marker = self.root / '.homeproxy-notify-pending'
        marker.mkdir()
        result = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertNotEqual(result.returncode, 0)
        lock = self.root / 'lock'
        self.assertEqual((self.root / 'lock-trace').read_text().splitlines(), [str(lock), '-u ' + str(lock)])
        self.assertFalse(list(self.root.glob('.homeproxy-cron.*')))
        self.assertEqual(self.table.read_text(), OTHER)
        self.assertFalse(self.notice.exists())
        marker.rmdir()
        retry = self.run_cron("configure_subscription_cron 1 '0 */6 * * *'")
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB)
        self.assertEqual(self.notice.read_text(), 'root\n')

    def test_failed_job_append_keeps_previous_crontab_and_can_retry(self):
        self.table.write_text(OTHER + JOB)
        result = self.run_cron(r'''
printf() {
    if [ "$1" = '%s %s %s\n' ] && [ "$2" = '15 */8 * * *' ]; then
        command printf '%s' '15 */8'
        return 1
    fi
    command printf "$@"
}
configure_subscription_cron 1 '15 */8 * * *'
''')
        self.assertNotEqual(result.returncode, 0, 'failed append must not publish a partial crontab')
        self.assertEqual(self.table.read_text(), OTHER + JOB)
        self.assertFalse(self.notice.exists())
        self.assertFalse(list(self.root.glob('.homeproxy-cron.*')))
        retry = self.run_cron("configure_subscription_cron 1 '15 */8 * * *'")
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertEqual(self.table.read_text(), OTHER + JOB.replace('0 */6', '15 */8'))
        self.assertEqual(self.notice.read_text(), 'root\n')

    def test_sync_respects_client_and_auto_update(self):
        for ready, enabled in ((1, 1), (1, 0), (0, 1), (0, 0)):
            with self.subTest(ready=ready, enabled=enabled):
                self.table.write_text(OTHER)
                self.notice.unlink(missing_ok=True)
                result = self.run_cron(f'AUTO_UPDATE={enabled}; HP_CLIENT_READY={ready}; sync_subscription_cron')
                self.assertEqual(result.returncode, 0, result.stderr)
                active = bool(enabled)
                self.assertEqual(self.table.read_text(), OTHER + (JOB if active else ''))
                self.assertEqual(self.notice.exists(), active)


if __name__ == '__main__':
    unittest.main()
