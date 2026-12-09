"""Server activation with native OpenWrt ash, ucode and a disposable UID boundary."""
import json
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile
import unittest

INIT = Path(__file__).resolve().parents[1] / 'root/etc/init.d/homeproxy'
CERTS = '/etc/homeproxy/certs'
KEY = CERTS + '/restored key.pem'
CERT = CERTS + '/server.pem'
OLD = b'old running config\n'
UID = 5566

STUBS = r'''
config_load() { :; }
config_get() { local var="$1"; export "$var=$4"; }
config_get_bool() { local var="$1"; case "$2.$3" in server.enabled) export "$var=1";; *) export "$var=0";; esac; }
runtime_init() { printf '1.14.4 0\n'; }
ucode() {
    case "$1 $2" in
    */cleanup_urltest.uc) return 0;;
    */generate_server.uc) cp /candidate.json "$RUN_DIR/sing-box-s.json.new";;
    */firewall_pre.uc\ *) printf 'firewall\n' >> /events;;
    *) command ucode "$@";;
    esac
}
check_stub() {
    [ "$1" = check ] && [ "$2" = --config ] && [ -s "$3" ] || return 1
    [ -z "$FIXTURE_KEY" ] || head -c 1 "$FIXTURE_KEY" > /root-check-byte || return 1
    printf 'checked as %s\n' "$(id -u)" >> /events
}
firewall_apply() { :; }
apply_dnsmasq() { :; }
procd_open_instance() { printf 'instance %s\n' "$1" >> /events; }
procd_set_param() { printf '%s\n' "$*" >> /events; }
procd_append_param() { :; }
procd_close_instance() { :; }
procd_add_jail() { :; }
procd_add_jail_mount() { :; }
procd_add_jail_mount_rw() { :; }
PROG=check_stub
_homeproxy_start_service
'''


@unittest.skipUnless(os.geteuid() == 0, 'private rootfs and UID checks require root')
class ServerCertificatePermissions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='hp-server-cert-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o755)
        archive = Path(os.environ.get('OPENWRT_ROOTFS') or Path(os.environ['OPENWRT_TOOLS']) / 'rootfs.tar.gz')
        # Only trusted, pinned userspace tools; no package, service or network setup.
        with tarfile.open(archive) as tar:
            members = [m for m in tar if m.name in {'./bin', './lib', './usr/bin', './sbin', './usr/lib', './usr/lib/ucode',
                       './sbin/start-stop-daemon', './usr/bin/ucode', './usr/bin/head', './usr/bin/id', './usr/bin/readlink',
                       './usr/lib/ucode/fs.so', './lib/libc.so', './bin/busybox', './bin/ash', './bin/sh', './bin/date',
                       './lib/libgcc_s.so.1',
                       './bin/cp', './bin/chmod', './bin/chown', './bin/grep', './bin/mkdir', './bin/mv', './bin/rm',
                       './bin/touch', './bin/uname'} or
                       m.name.startswith(('./lib/ld-musl-', './usr/lib/libucode.so', './usr/lib/libjson-c.so'))]
            tar.extractall(self.root, members, filter='data')
        for subdir in (CERTS, '/etc/ssl', '/etc/acme', '/dev', '/var/run/homeproxy'):
            self.path(subdir).mkdir(parents=True)
        self.path('/dev/null').touch(mode=0o666)
        self.path('/etc/passwd').write_text(f'root:x:0:0:root:/:/bin/ash\nsing-box:x:{UID}:{UID}:fixture:/:/bin/ash\n')
        self.path('/etc/group').write_text(f'root:x:0:\nsing-box:x:{UID}:\n')
        self.path('/sbin/ujail').touch(mode=0o755)  # availability only; never executed
        self.path('/run-case').write_text(INIT.read_text().replace('/usr/libexec/homeproxy-runtime-init', 'runtime_init') + STUBS)
        self.final = self.path('/var/run/homeproxy/sing-box-s.json')
        self.final.write_bytes(OLD)
        self.key = self.fixture(KEY, 0o600)
        self.fixture(CERT, 0o644)
        self.unused = self.fixture(CERTS + '/unused.pem', 0o600)

    def path(self, name):
        return self.root / name.lstrip('/')

    def fixture(self, name, mode):
        path = self.path(name)
        path.write_bytes(b'ordinary PEM fixture\n')
        path.chmod(mode)
        return path

    def run_private(self, *args, key=''):
        return subprocess.run(['chroot', str(self.root), *args], capture_output=True, text=True,
                              env={'PATH': '/usr/bin:/bin:/sbin', 'FIXTURE_KEY': key}, timeout=15)

    def can_read(self, path, uid=UID):
        def isolate():
            os.chroot(self.root)
            os.chdir('/')
            os.setgroups([])
            os.setgid(uid)
            os.setuid(uid)
        result = subprocess.run(['/usr/bin/head', '-c', '1', path], preexec_fn=isolate,
                                capture_output=True, timeout=10)
        if result.returncode == 0:
            self.assertEqual(result.stdout, b'o')
            return True
        self.assertIn(b'Permission denied', result.stderr)
        return False

    def activate(self, key=KEY, cert=CERT, *, jailed=True):
        if not jailed:
            self.path('/sbin/ujail').unlink()
        tls = {'enabled': True, 'certificate_path': cert, 'key_path': key} if key else {'enabled': True}
        candidate = {'inbounds': [{'tag': 'in-test', 'tls': tls}, {'tag': 'in-no-tls'}]}
        self.path('/candidate.json').write_text(json.dumps(candidate))
        result = self.run_private('/bin/ash', '/run-case', key=key or '')
        events = self.path('/events')
        self.assertTrue(events.exists(), (result.returncode, result.stderr))
        events = events.read_text().splitlines()
        self.assertIn('checked as 0', events, result.stderr)
        if key:
            self.assertEqual(self.path('/root-check-byte').read_bytes(), b'o')
        return result, events, candidate

    def assert_applied(self, result, events, candidate, *, jailed=True):
        self.assertEqual(result.returncode, 0, (events, result.stderr, self.log()))
        self.assertIn('instance sing-box-s', events)
        self.assertEqual('user sing-box' in events, jailed)
        self.assertEqual(json.loads(self.final.read_text()), candidate)
        directory = self.path(CERTS).stat()
        self.assertEqual((directory.st_uid, directory.st_gid, stat.S_IMODE(directory.st_mode)), (UID, UID, 0o750))

    def log(self):
        path = self.path('/var/run/homeproxy/homeproxy.log')
        return path.read_text() if path.exists() else ''

    def assert_rejected(self, result, events, before, field):
        self.assertEqual(result.returncode, 1, (events, result.stderr))
        self.assertIn('unreadable server TLS ' + field, self.log())
        self.assertEqual(events, ['checked as 0'])
        self.assertEqual((self.final.stat().st_ino, self.final.read_bytes()), (before, OLD))

    def test_restored_managed_key_becomes_readable_without_touching_unused_key(self):
        self.assertFalse(self.can_read(KEY))
        before = self.key.stat().st_ino
        self.assert_applied(*self.activate())
        self.assertTrue(self.can_read(KEY), 'applied with a key the server UID cannot read')
        self.assertFalse(self.can_read(KEY, 65534))
        self.assertEqual((self.key.stat().st_ino, stat.S_IMODE(self.key.stat().st_mode)), (before, 0o600))
        self.assertEqual((self.unused.stat().st_uid, stat.S_IMODE(self.unused.stat().st_mode)), (0, 0o600))

    def test_already_readable_key_keeps_its_inode_and_mode(self):
        os.chown(self.key, UID, UID)
        before = self.key.stat()
        self.assert_applied(*self.activate())
        self.assertTrue(self.can_read(KEY))
        self.assertEqual((self.key.stat().st_ino, self.key.stat().st_mode), (before.st_ino, before.st_mode))

    def test_readable_external_key_is_not_changed(self):
        path = '/etc/acme/external.pem'
        key = self.fixture(path, 0o640)
        os.chown(key, 0, UID)
        self.assertTrue(self.can_read(path))
        self.assert_applied(*self.activate(path))
        self.assertEqual((key.stat().st_uid, key.stat().st_gid, stat.S_IMODE(key.stat().st_mode)), (0, UID, 0o640))

    def test_key_alias_with_intermediate_directory_outside_jail_is_rejected(self):
        key = '/etc/acme/current.pem'
        self.fixture('/etc/acme/key.pem', 0o644)
        self.path('/etc/tls-links').mkdir()
        self.path('/etc/tls-links/key.pem').symlink_to('/etc/acme/key.pem')
        self.path(key).symlink_to('../tls-links/key.pem')
        self.assertTrue(self.can_read(key))
        before = self.final.stat().st_ino
        result, events, _ = self.activate(key)
        self.assert_rejected(result, events, before, 'key_path')

    def test_key_alias_can_cross_mounted_certificate_directories(self):
        key = '/etc/ssl/current.pem'
        self.fixture('/etc/acme/key.pem', 0o644)
        self.path(key).symlink_to('../acme/key.pem')
        self.assertTrue(self.can_read(key))
        self.assert_applied(*self.activate(key))

    def test_unreadable_external_key_is_rejected_before_publication(self):
        path = '/etc/ssl/external.pem'
        key = self.fixture(path, 0o600)
        self.assertFalse(self.can_read(path))
        before = self.final.stat().st_ino
        result, events, _ = self.activate(path)
        self.assert_rejected(result, events, before, 'key_path')
        self.assertEqual((key.stat().st_uid, key.stat().st_gid, stat.S_IMODE(key.stat().st_mode)), (0, 0, 0o600))

    def test_restored_key_under_traversable_managed_subdirectory_is_adopted(self):
        path = CERTS + '/manual/key.pem'
        self.path(path).parent.mkdir(mode=0o755)
        key = self.fixture(path, 0o600)
        self.assertFalse(self.can_read(path))
        self.assert_applied(*self.activate(path))
        self.assertTrue(self.can_read(path))
        self.assertEqual((key.stat().st_uid, key.stat().st_gid, stat.S_IMODE(key.stat().st_mode)), (UID, UID, 0o600))

    def test_key_under_private_subdirectory_is_rejected_without_changing_ownership(self):
        path = CERTS + '/manual/key.pem'
        self.path(path).parent.mkdir(mode=0o700)
        key = self.fixture(path, 0o600)
        self.assertFalse(self.can_read(path))
        before = self.final.stat().st_ino
        result, events, _ = self.activate(path)
        self.assert_rejected(result, events, before, 'key_path')
        self.assertEqual((key.stat().st_uid, key.stat().st_gid, stat.S_IMODE(key.stat().st_mode)), (0, 0, 0o600))
        self.assertEqual(self.path(CERTS).stat().st_uid, UID, 'ACME directory ownership was not restored')

    def test_unreadable_certificate_is_rejected_before_publication(self):
        os.chown(self.key, UID, UID)
        path = '/etc/ssl/external-cert.pem'
        cert = self.fixture(path, 0o600)
        self.assertFalse(self.can_read(path))
        before = self.final.stat().st_ino
        result, events, _ = self.activate(cert=path)
        self.assert_rejected(result, events, before, 'certificate_path')
        self.assertEqual((cert.stat().st_uid, cert.stat().st_gid, stat.S_IMODE(cert.stat().st_mode)), (0, 0, 0o600))

    def test_restored_managed_certificate_and_key_are_both_readable(self):
        self.path(CERT).chmod(0o600)
        self.assertFalse(self.can_read(CERT))
        self.assert_applied(*self.activate())
        self.assertTrue(self.can_read(CERT))
        self.assertTrue(self.can_read(KEY))

    def test_no_manual_references_keep_existing_behavior(self):
        self.assert_applied(*self.activate(None))

    def test_no_jail_keeps_root_server_behavior(self):
        self.assert_applied(*self.activate(jailed=False), jailed=False)
        self.assertEqual((self.key.stat().st_uid, self.key.stat().st_gid, stat.S_IMODE(self.key.stat().st_mode)), (0, 0, 0o600))


if __name__ == '__main__':
    unittest.main()
