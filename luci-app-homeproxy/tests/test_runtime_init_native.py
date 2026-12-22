"""Real default UCI delta/override isolation in a disposable OpenWrt rootfs.

The ordinary runner reports the privileged prerequisite as UNVERIFIED; the
explicit sudo CI gate supplies the verified rootfs and must run every case.
"""
import fcntl
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.geteuid() == 0 and os.environ.get('OPENWRT_ROOTFS'),
                     'requires root and verified OPENWRT_ROOTFS (privileged CI gate)')
class RuntimeInitNative(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='hp-runtime-rootfs-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        with tarfile.open(os.environ['OPENWRT_ROOTFS']) as archive:
            archive.extractall(self.root, filter='fully_trusted')
        for directory in ('etc/config', 'usr/libexec', 'tmp', 'var/run/homeproxy', 'var/run/uci', 'dev'):
            (self.root / directory).mkdir(parents=True, exist_ok=True)
        # The minimal upstream image omits some BusyBox applet links.
        for applet in ('mktemp', 'mkdir', 'rm', 'date', 'chown', 'chmod'):
            path = self.root / 'bin' / applet
            if not path.exists():
                path.symlink_to('busybox')
        null = self.root / 'dev/null'
        if not null.exists():
            null.touch()  # Bind the real null device inside the child namespace.
        self.config = self.root / 'etc/config/homeproxy'
        self.config.write_bytes((APP / 'root/etc/config/homeproxy').read_bytes())
        self.script = self.root / 'usr/libexec/homeproxy-runtime-init'
        self.script.write_bytes((APP / 'root/usr/libexec/homeproxy-runtime-init').read_bytes())
        self.script.chmod(0o755)
        module = self.root / 'etc/homeproxy/scripts/runtime-files.uc'
        module.parent.mkdir(parents=True)
        for name in ('runtime-files.uc', 'config-files.uc'):
            (module.parent / name).write_bytes((APP / 'root/etc/homeproxy/scripts' / name).read_bytes())
        digest = Path(os.environ.get('OPENWRT_DIGEST', str(
            Path(os.environ['OPENWRT_ROOTFS']).parent / 'runtime/usr/lib/ucode/digest.so')))
        (self.root / 'usr/lib/ucode/digest.so').write_bytes(digest.read_bytes())
        for name, content in (
                ('usr/bin/sing-box', '#!/bin/sh\nprintf \'sing-box version 1.14.4\\n\'\n'
                 '[ -e /tmp/no-clash-api ] || printf \'Tags: with_quic,with_clash_api\\n\'\n'),
                ('usr/libexec/homeproxy-random-port',
                 '#!/bin/sh\n[ ! -f /tmp/fail-random ] || exit 1\n'
                 '[ "$1" != 22000 ] && printf 22000 || printf 23000\n')):
            path = self.root / name
            path.write_text(content)
            path.chmod(0o755)

    def run_native(self, *args, readonly=False):
        # No path substitutions: libuci sees the actual defaults inside chroot.
        prepare = 'mount --bind /dev/null "$1/dev/null"; '
        if readonly:
            prepare += ('mount --bind "$1/etc/config" "$1/etc/config"; '
                        'mount -o remount,bind,ro "$1/etc/config"; '
                        'echo reached-native-commit >&2; ')
        result = subprocess.run(['unshare', '--mount', '--propagation', 'private', '--pid', '--net', '--fork',
                                 '/bin/sh', '-ec',
                                 'test "$(ip -o link show | cut -d: -f2)" = " lo"; ' +
                                 prepare + 'mount -t proc proc "$1/proc"; shift; exec chroot "$@"',
                                 'hp-rootfs', str(self.root), str(self.root), *args],
                                env=dict(os.environ, PATH='/usr/sbin:/usr/bin:/sbin:/bin', TMPDIR='/tmp'),
                                capture_output=True, text=True, timeout=15)
        return result

    def seed_external(self, override=False):
        result = self.run_native('/sbin/uci', 'set', 'homeproxy.config.log_level=debug')
        self.assertEqual(result.returncode, 0, result.stderr)
        # Also try to influence fields that runtime-init itself initializes.
        for assignment in ('homeproxy.config.dashboard_port=24000',
                           'homeproxy.config.dashboard_port_initialized=1'):
            result = self.run_native('/sbin/uci', 'set', assignment)
            self.assertEqual(result.returncode, 0, result.stderr)
        if override:
            (self.root / 'var/run/uci/homeproxy').write_text(
                "config homeproxy 'config'\n option log_level 'override-draft'\n"
                " option dashboard_port '25000'\n option dashboard_port_initialized '1'\n"
                "config infra 'infra'\n option clash_api_port '26000'\n"
                " option clash_api_port_initialized '1'\n")
        paths = [self.root / 'tmp/.uci/homeproxy']
        if override:
            paths.append(self.root / 'var/run/uci/homeproxy')
        return {path: path.read_bytes() for path in paths}

    def assert_external_unchanged(self, external):
        for path, before in external.items():
            self.assertEqual(path.read_bytes(), before, str(path))
        self.assertEqual(list((self.root / 'tmp').glob('homeproxy-runtime.*')), [])
        self.assertEqual(list((self.root / 'etc/config').glob('.homeproxy-upgrade.*')), [])

    def install_urltest(self):
        source = APP / 'root/etc/homeproxy/scripts'
        modules = self.root / 'etc/homeproxy/scripts'
        helper = (source / 'homeproxy.uc').read_text()
        (modules / 'urltest-helper.uc').write_text(
            "export const RUN_DIR = '/var/run/homeproxy';\n" +
            helper[helper.index('export function isEmpty'):helper.index('export function normalizeDomainList')] +
            helper[helper.index('export function filterExistingNodes'):helper.index('export function strToBool')])
        script = modules / 'cleanup_urltest.uc'
        script.write_text((source / script.name).read_text().replace(
            "from 'homeproxy'", "from '/etc/homeproxy/scripts/urltest-helper.uc'"))
        self.config.write_text("config homeproxy 'config'\n option main_node 'urltest'\n option log_level 'warn'\n"
                               " list main_urltest_nodes 'missing'\nconfig node 'keep'\n option label 'original'\n"
                               "config domain_route 'route'\n list urltest_nodes 'missing'\n list urltest_nodes 'keep'\n")
        return ('/usr/bin/ucode', '-S', '/etc/homeproxy/scripts/cleanup_urltest.uc')

    def test_urltest_pending_changes_refuse_repair_without_touching_drafts(self):
        command = self.install_urltest()
        before = self.config.read_bytes()
        external = self.seed_external()
        result = self.run_native(*command)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn('pending', result.stderr)
        self.assertEqual(self.config.read_bytes(), before)
        self.assert_external_unchanged(external)
        (self.root / 'tmp/.uci/homeproxy').unlink()
        override = self.root / 'var/run/uci/homeproxy'
        override.write_bytes(before.replace(b'warn', b'override'))
        result = self.run_native(*command)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn('pending', result.stderr)
        self.assertEqual(self.config.read_bytes(), before)
        self.assert_external_unchanged({override: before.replace(b'warn', b'override')})

    def test_urltest_repairs_only_persistent_references_and_checks_io(self):
        command = self.install_urltest()
        before = self.config.read_bytes()
        result = self.run_native(*command, readonly=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('reached-native-commit', result.stderr)
        self.assertEqual(self.config.read_bytes(), before)
        result = self.run_native(*command)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("option main_node 'keep'", self.config.read_text())
        self.assertIn("list urltest_nodes 'keep'", self.config.read_text())
        self.assertNotIn('missing', self.config.read_text())
        self.assertNotIn('main_urltest_nodes', self.config.read_text())
        after = self.config.stat().st_ino
        result = self.run_native(*command, readonly=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config.stat().st_ino, after)
        self.config.write_text('invalid syntax\n')
        result = self.run_native(*command)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('load', result.stderr)

    def test_urltest_native_mutation_failure_never_commits_partial_repairs(self):
        command = self.install_urltest()
        script = self.root / command[-1].lstrip('/')
        original = script.read_text()
        before = self.config.read_bytes()
        for fault in ('set', 'delete', 'false-success'):
            with self.subTest(fault=fault):
                wrapper = """import {cursor as native} from 'uci';
function cursor(dir) {
    const c = native(dir);
    return {
        load: (...a) => c.load(...a), get: (...a) => c.get(...a),
        get_first: (...a) => c.get_first(...a), foreach: (...a) => c.foreach(...a),
        set: (...a) => FAULT === 'set' ? null : c.set(...a),
        delete: (...a) => FAULT === 'delete' ? null : c.delete(...a),
        commit: (...a) => FAULT === 'false-success' ? true : c.commit(...a)
    };
}
""".replace('FAULT', repr(fault))
                script.write_text(original.replace("import { cursor } from 'uci';", wrapper))
                result = self.run_native(*command)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn('URLTest', result.stderr)
                self.assertEqual(self.config.read_bytes(), before)

    def test_urltest_reload_reverts_repair_only_on_confirmed_failure(self):
        self.install_urltest()
        self.config.chmod(0o640)
        original = self.config.read_bytes()
        # Run init in chroot up to an injected generator failure. No core,
        # network, procd or DNS operations; use real libuci and rollback.
        init = (APP / 'root/etc/init.d/homeproxy').read_text()
        script = self.root / 'tmp/reload-urltest'
        script.write_text(init[init.index('_homeproxy_start_service() {'):init.index('\nstart_service() {')] + r"""
HP_DIR=/etc/homeproxy
RUN_DIR=/var/run/homeproxy
LOG_PATH=$RUN_DIR/homeproxy.log
CONF=homeproxy
log() { printf '%s\n' "$*"; }
homeproxy_prepare_runtime() { :; }
dnsmasq_discover() { :; }
dnsmasq_previous() { :; }
dnsmasq_snapshot() { :; }
backup_dnsmasq_path() { :; }
config_load() { :; }
config_get() { eval "$1=node"; }
config_get_bool() { eval "$1=0"; }
procd_open_service() { :; }
homeproxy_transaction reload
""")
        generator = self.root / 'etc/homeproxy/scripts/generate_client.uc'
        generator.write_text("import {readfile,writefile} from 'fs';\n"
                             "const path='/etc/config/homeproxy';\n"
                             "writefile('/tmp/generated-from',readfile(path));\n"
                             "if (readfile('/tmp/concurrent')) writefile(path, 'foreign');\nexit(1);\n")
        self.script.write_text("#!/bin/sh\nprintf '1.14.4 1\\n'\n")
        for concurrent in (False, True):
            if concurrent:
                (self.root / 'tmp/concurrent').write_text('yes')
            result = self.run_native('/bin/sh', '/tmp/reload-urltest')
            self.assertIn('failed to generate client', result.stdout, result.stderr)
            self.assertIn("option main_node 'keep'", (self.root / 'tmp/generated-from').read_text())
            self.assertEqual(result.returncode, 3 if concurrent else 1, result.stdout + result.stderr)
            self.assertEqual(self.config.read_bytes(), b'foreign' if concurrent else original)
            self.assertEqual((self.root / 'var/run/homeproxy/.reload.pending').exists(), concurrent)
            if not concurrent:
                self.assertEqual(self.config.stat().st_mode & 0o777, 0o640)

    def install_defaults(self):
        hook = self.root / 'tmp/defaults'
        hook.write_bytes((APP / 'root/etc/uci-defaults/luci-homeproxy').read_bytes())
        # Move only native module lookup into the fixture, never the UCI path.
        migration = self.root / 'etc/homeproxy/scripts/migrate_config.uc'
        source = (APP / 'root/etc/homeproxy/scripts/migrate_config.uc').read_text()
        helper = (APP / 'root/etc/homeproxy/scripts/homeproxy.uc').read_text()
        helper = helper[helper.index('export function isEmpty'):helper.index('export function splitDomainList')]
        (migration.parent / 'fixture-migration.uc').write_text("export const HP_DIR = '/etc/homeproxy';\n" + helper)
        migration.write_text(source.replace("from 'homeproxy'", "from '/etc/homeproxy/scripts/fixture-migration.uc'"))
        firewall = self.root / 'etc/config/firewall'
        firewall.write_text("config defaults 'original'\n option input 'ACCEPT'\n"
                            "config include 'homeproxy_forward'\n option enabled '0'\n")
        return firewall

    def test_defaults_and_migration_preserve_native_default_delta_and_override(self):
        firewall = self.install_defaults()
        self.config.write_text(self.config.read_text() + "\nconfig node 'old_node'\n option type 'hysteria'\n"
                               " option hysteria_recv_window_conn '3072'\n")
        external = self.seed_external()
        homeproxy_override = self.root / 'var/run/uci/homeproxy'
        homeproxy_override.write_text(self.config.read_text().replace("option log_level 'warn'",
                                                                     "option log_level 'override-draft'", 1))
        draft = self.run_native('/sbin/uci', 'set', 'firewall.original.input=DROP')
        self.assertEqual(draft.returncode, 0, draft.stderr)
        override = self.root / 'var/run/uci/firewall'
        override.write_text("config defaults 'original'\n option input 'REJECT'\n")
        external.update({path: path.read_bytes() for path in
                         (self.root / 'tmp/.uci/firewall', homeproxy_override, override)})
        result = self.run_native('/bin/sh', '/tmp/defaults')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("option hysteria_stream_receive_window '3072'", self.config.read_text())
        self.assertNotIn('hysteria_recv_window_conn', self.config.read_text())
        self.assertNotIn("option log_level 'debug'", self.config.read_text())
        self.assertNotIn('override-draft', self.config.read_text())
        config = firewall.read_text()
        self.assertIn("option input 'ACCEPT'", config)
        self.assertNotIn('homeproxy_forward', config)
        self.assertIn("config include 'homeproxy_input'", config)
        self.assertIn("option position 'chain-pre'", config)
        self.assert_external_unchanged(external)
        before = [(file.read_bytes(), file.stat().st_mtime_ns) for file in (firewall, self.config)]
        result = self.run_native('/bin/sh', '/tmp/defaults')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([(file.read_bytes(), file.stat().st_mtime_ns) for file in (firewall, self.config)], before)
        self.assert_external_unchanged(external)

    def test_defaults_reports_missing_firewall_configuration(self):
        firewall = self.install_defaults()
        firewall.unlink()
        result = self.run_native('/bin/sh', '/tmp/defaults')
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn('failed to configure firewall includes', result.stderr)
        self.assertFalse(firewall.exists())

    def test_upgrade_does_not_overwrite_an_unrelated_commit_after_loading(self):
        for package, section in (('homeproxy', 'config'), ('firewall', 'original')):
            with self.subTest(package=package):
                firewall = self.install_defaults()
                self.config.write_bytes((APP / 'root/etc/config/homeproxy').read_bytes())
                self.config.write_text(self.config.read_text() +
                                       "\nconfig node 'legacy'\n option hysteria_recv_window_conn '3072'\n")
                # A second native cursor publishes an unrelated change after the
                # upgrade has loaded the package and planned its own changes.
                migration = self.root / 'etc/homeproxy/scripts/migrate_config.uc'
                writer = f'''
if (pkg === {package!r}) {{
 const other = cursor();
 if (other.load(pkg) !== true ||
     other.set(pkg, "{section}", "concurrent_edit", "keep") !== true ||
     other.commit(pkg) !== true) die("fixture writer failed\\n");
 warn("fixture writer committed\\n");
}}
'''
                source = migration.read_text()
                token = 'publishConfig(path, staged, before, after);'
                self.assertEqual(source.count(token), 1)
                migration.write_text(source.replace(token, writer + token))
                result = self.run_native('/bin/sh', '/tmp/defaults')
                self.assertIn('fixture writer committed', result.stderr)
                config = self.config if package == 'homeproxy' else firewall
                self.assertIn("option concurrent_edit 'keep'", config.read_text(), result.stderr)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertIn('configuration changed', result.stderr)
                self.assertEqual(list(config.parent.glob('.homeproxy-upgrade.*')), [])
                migration.write_text(source)
                retry = self.run_native('/bin/sh', '/tmp/defaults')
                self.assertEqual(retry.returncode, 0, retry.stderr)
                self.assertIn("option concurrent_edit 'keep'", config.read_text())
                self.assertNotIn('hysteria_recv_window_conn' if package == 'homeproxy' else
                                 'homeproxy_forward', config.read_text())

    def test_upgrade_refuses_the_native_package_inode_lock(self):
        firewall = self.install_defaults()
        before = firewall.read_bytes()
        with firewall.open('rb') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            result = self.run_native('/bin/sh', '/tmp/defaults')
            self.assertNotEqual(result.returncode, 0, result.stderr)
            self.assertIn('configuration is busy', result.stderr)
            self.assertEqual(firewall.read_bytes(), before)
        result = self.run_native('/bin/sh', '/tmp/defaults')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("config include 'homeproxy_input'", firewall.read_text())

    def test_retirement_uses_the_running_native_dhcp_only_sibling_view(self):
        (self.root / 'var/etc').mkdir(parents=True)
        (self.root / 'var/run/dnsmasq').mkdir(parents=True)
        (self.root / 'var/run/ubus').mkdir(exist_ok=True)
        (self.root / 'tmp/guest').mkdir()
        (self.root / 'tmp/old/dnsmasq-homeproxy.d').mkdir(parents=True)
        (self.root / 'tmp/old/dnsmasq-homeproxy.conf').write_text(
            'conf-dir=/tmp/old/dnsmasq-homeproxy.d\n')
        (self.root / 'tmp/old/dnsmasq-homeproxy.d/redirect-dns.conf').write_text(
            'server=127.0.0.1#5333\n')
        (self.root / 'tmp/guest/unrelated.conf').write_text('domain=guest.example\n')
        (self.root / 'var/etc/dnsmasq.conf.guest').write_text(
            'conf-file=/etc/dnsmasq.conf\nport=0\nconf-dir=/tmp/guest\n'
            'no-resolv\nno-hosts\nuser=dnsmasq\ngroup=dnsmasq\n')
        source = APP / 'root/etc/init.d/homeproxy'
        (self.root / 'tmp/homeproxy-init').write_bytes(source.read_bytes())
        (self.root / 'tmp/resolv.conf').touch()
        (self.root / 'tmp/retire-test').write_text(r'''
extra_command() { :; }
. /tmp/homeproxy-init
ubusd -s /var/run/ubus/ubus.sock &
bus=$!
trap 'kill ${launcher:+"$launcher"} "$bus" 2>/dev/null; wait' EXIT
for attempt in 1 2 3; do
    [ -S /var/run/ubus/ubus.sock ] && break
    ucode -e 'sleep(100);'
done
[ -S /var/run/ubus/ubus.sock ] || exit 90
ucode -e 'for (let i = 0; i < 150; i++) { const n = clock()[1]; if (n >= 150000000 && n <= 250000000) exit(0); sleep(10); } exit(1);' || exit 78
cp /var/etc/dnsmasq.conf.guest /var/etc/dnsmasq.conf.new &&
    mv /var/etc/dnsmasq.conf.new /var/etc/dnsmasq.conf.guest || exit 78
mode="$1"
set --
[ "$mode" != shared ] || set -- -r /tmp/old:/tmp/alias
/sbin/ujail -E -n dnsmasq -u -r /var/etc/dnsmasq.conf.guest -r /etc/dnsmasq.conf \
    -r /etc/passwd -r /etc/group -r /tmp/guest -w /var/run/dnsmasq "$@" \
    -- /usr/sbin/dnsmasq -C /var/etc/dnsmasq.conf.guest -k -x /var/run/dnsmasq/dnsmasq.guest.pid &
launcher=$!
for attempt in 1 2 3 4 5 6; do
    daemon=''
    for pid in $(pidof dnsmasq); do
        [ "$pid" != "$launcher" ] && daemon="$pid"
    done
    [ -n "$daemon" ] && busybox grep -Eq '^Uid:[[:space:]]+[1-9]' "/proc/$daemon/status" 2>/dev/null && break
    ucode -e 'sleep(100);'
done
[ -n "$daemon" ] && busybox grep -Eq '^Uid:[[:space:]]+[1-9]' "/proc/$daemon/status" || exit 80
case " $(pidof dnsmasq) " in *" $launcher "*) ;; *) exit 85 ;; esac
grep -Eq "^PPid:[[:space:]]+$launcher$" "/proc/$daemon/status" || exit 92
test -r "/proc/$daemon/root/var/etc/dnsmasq.conf.guest" || exit 81
ucode -l fs -e '
    const proc = "/proc/" + ARGV[0];
    const ticks = split(split(fs.readfile(proc + "/stat"), ") ")[1], " ")[19];
    const now = clock(), uptime = split(fs.readfile("/proc/uptime"), " ")[0];
    const start = int(now[0] + now[1] / 1e9 - (+uptime - +ticks / 100.0));
    if (fs.stat("/var/etc/dnsmasq.conf.guest").ctime !== start) {
        warn(sprintf("expected same-second config and process: ctime=%d start=%d ticks=%s uptime=%s now=%J\n",
            fs.stat("/var/etc/dnsmasq.conf.guest").ctime, start, ticks, uptime, now));
        exit(1);
    }
' "$daemon" || exit 84
ubus() { printf '{"dnsmasq":{"instances":{"guest":{"running":true,"pid":%s}}}}\n' "$launcher"; }
HP_DNS_PREVIOUS=/tmp/old/dnsmasq-homeproxy.conf
DNSMASQ_SECTION='' DNSMASQ_DIR='' DNSMASQ_INCLUDE='' HP_DNS_CHANGED=0 HP_DNS_RETIRED=0
if [ "$mode" = shared ]; then
    test -s "/proc/$daemon/root/tmp/alias/dnsmasq-homeproxy.conf" || exit 86
    if apply_dnsmasq 0; then exit 87; fi
    test -s "$HP_DNS_PREVIOUS" && test -s /tmp/old/dnsmasq-homeproxy.d/redirect-dns.conf || exit 88
    exit 0
fi
# The real launcher without its paired child is not sufficient evidence.
if (pidof() { printf '%s\n' "$launcher"; }; apply_dnsmasq 0); then exit 89; fi
test -s "$HP_DNS_PREVIOUS" || exit 91
apply_dnsmasq 0 || exit 82
kill -0 "$launcher" && kill -0 "$daemon" && test ! -e "$HP_DNS_PREVIOUS" &&
    test ! -e /tmp/old/dnsmasq-homeproxy.d && test -s /tmp/guest/unrelated.conf || exit 83
''')
        for device in ('null', 'urandom'):
            (self.root / 'dev' / device).touch(exist_ok=True)

        parent_net = os.readlink('/proc/self/ns/net')
        for mode in ('shared', 'separate'):
            with self.subTest(mode=mode):
                result = subprocess.run(
                    ['unshare', '--mount', '--net', '--pid', '--fork', '/bin/sh', '-ec',
                     'test "$(readlink /proc/self/ns/net)" != "$2" && '
                     'test "$(ip -o link show | cut -d: -f2 | tr -d " ")" = lo || exit 79; '
                     'mount --bind "$1" "$1"; '
                     'mount --bind /dev/null "$1/dev/null"; '
                     'mount --bind /dev/urandom "$1/dev/urandom"; '
                     'mount -t proc proc "$1/proc"; exec chroot "$1" /bin/sh /tmp/retire-test "$3"',
                     'hp-dnsmasq-rootfs', str(self.root), parent_net, mode],
                    env=dict(os.environ, PATH='/usr/sbin:/usr/bin:/sbin:/bin', TMPDIR='/tmp'),
                    capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, 0, (result.stdout, result.stderr))

    def test_default_draft_and_override_stay_private_success_and_repeat_noop(self):
        for override in (False, True):
            with self.subTest(override=override):
                # Restore only this test's own private persistent fixture.
                self.config.write_bytes((APP / 'root/etc/config/homeproxy').read_bytes())
                external = self.seed_external(override)
                result = self.run_native('/usr/libexec/homeproxy-runtime-init')
                self.assertEqual(result.returncode, 0, result.stderr)
                committed = self.config.read_text()
                self.assertNotIn("option log_level 'debug'", committed)
                self.assertNotIn('override-draft', committed)
                self.assertIn("option clash_api_port '22000'", committed)
                self.assertIn("option dashboard_port '23000'", committed)
                self.assertIn("option clash_api_port_initialized '1'", committed)
                self.assertIn("option dashboard_port_initialized '1'", committed)
                self.assert_external_unchanged(external)
                first = self.config.read_bytes(), self.config.stat().st_mtime_ns
                result = self.run_native('/usr/libexec/homeproxy-runtime-init')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((self.config.read_bytes(), self.config.stat().st_mtime_ns), first)
                self.assert_external_unchanged(external)

    def test_diversion_urltest_reserves_controller_port_without_a_main_urltest(self):
        for enabled, node, supported, expected in [('1', 'urltest', True, '23000'),
                                                   ('1', 'urltest', False, '22000'),
                                                   ('0', 'urltest', True, '22000'),
                                                   ('1', 'node1', True, '22000')]:
            with self.subTest(enabled=enabled, node=node, supported=supported):
                marker = self.root / 'tmp/no-clash-api'
                if supported:
                    marker.unlink(missing_ok=True)
                else:
                    marker.touch()
                original = (APP / 'root/etc/config/homeproxy').read_text()
                self.config.write_text(original + "\nconfig domain_route 'route_test'\n option enabled '" + enabled + "'\n option node '" + node + "'\n")
                for assignment in ['homeproxy.config.main_node=node1', 'homeproxy.config.dashboard_enabled=1',
                                   'homeproxy.config.dashboard_port=22000', 'homeproxy.infra.clash_api_port=22000',
                                   'homeproxy.config.dashboard_port_initialized=1', 'homeproxy.infra.clash_api_port_initialized=1']:
                    result = self.run_native('/sbin/uci', 'set', assignment)
                    self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.run_native('/sbin/uci', 'commit', 'homeproxy').returncode, 0)
                result = self.run_native('/usr/libexec/homeproxy-runtime-init')
                self.assertEqual(result.returncode, 0, result.stderr)
                actual = self.run_native('/sbin/uci', '-q', 'get', 'homeproxy.config.dashboard_port')
                self.assertEqual(actual.returncode, 0, actual.stderr)
                self.assertEqual(actual.stdout.strip(), expected)

    def test_missing_section_set_failure_keeps_persistent_and_external_bytes(self):
        self.config.write_text("config homeproxy 'config'\n option dashboard_port '9095'\n")
        external = self.seed_external(True)
        before = self.config.read_bytes()
        result = self.run_native('/usr/libexec/homeproxy-runtime-init')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.config.read_bytes(), before)
        self.assert_external_unchanged(external)

    def test_readonly_commit_failure_keeps_persistent_and_external_bytes(self):
        external = self.seed_external(True)
        before = self.config.read_bytes()
        result = self.run_native('/usr/libexec/homeproxy-runtime-init', readonly=True)
        self.assertIn('reached-native-commit', result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.config.read_bytes(), before)
        self.assert_external_unchanged(external)

    def test_random_failure_keeps_persistent_and_external_bytes(self):
        external = self.seed_external(True)
        before = self.config.read_bytes()
        (self.root / 'tmp/fail-random').touch()
        result = self.run_native('/usr/libexec/homeproxy-runtime-init')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.config.read_bytes(), before)
        self.assert_external_unchanged(external)


    def test_legacy_runtime_log_link_never_reaches_root_target(self):
        runtime = self.root / 'var/run/homeproxy'
        target = self.root / 'tmp/root-secret'
        target.write_bytes(b'untouched-root-data')
        target.chmod(0o600)
        os.chown(runtime, 5566, 5566)
        log = runtime / 'homeproxy.log'
        log.symlink_to('/tmp/root-secret')
        # Force the production error logger after preparation.
        (self.root / 'usr/bin/sing-box').write_text('#!/bin/sh\nprintf \'sing-box version 1.13.0\\n\'\n')
        result = self.run_native('/usr/libexec/homeproxy-runtime-init')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(target.read_bytes(), b'untouched-root-data')
        self.assertEqual((runtime.stat().st_uid, runtime.stat().st_mode & 0o777), (0, 0o755))
        self.assertFalse(log.is_symlink())
        self.assertIn('requires sing-box', log.read_text())


if __name__ == '__main__':
    unittest.main()
