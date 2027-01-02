"""Run the package init body with private procd/configuration boundaries."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

INIT = Path(__file__).resolve().parents[1] / 'files/sing-box.init'


class ServiceInit(unittest.TestCase):
    def run_init(self, *, enabled=True, mkdir_status=0):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            trace = root / 'trace'
            # All side effects are functions; no services, ownership or real dirs.
            script = '''
                readlink() { return 1; }
                config_load() { :; }
                config_get_bool() {
                    case "$2:$3" in
                    main:enabled) eval "$1=$ENABLED" ;;
                    *) eval "$1=$4" ;;
                    esac
                }
                config_get() {
                    case "$3" in
                    user) eval "$1=root" ;;
                    conffile) eval "$1=/private/config.json" ;;
                    workdir) eval "$1=/private/work" ;;
                    *) eval "$1=''" ;;
                    esac
                }
                mkdir() { return "$MKDIR_STATUS"; }
                id() { printf 'root\\n'; }
                chown() { printf 'chown\\n' >> "$TRACE"; }
                procd_open_instance() { printf 'open %s\\n' "$*" >> "$TRACE"; }
                procd_set_param() { printf 'param %s\\n' "$*" >> "$TRACE"; }
                procd_close_instance() { printf 'close\\n' >> "$TRACE"; }
                . "$INIT"
                check_config() { :; }
                prepare_instance
            '''
            result = subprocess.run(['sh', '-c', script], capture_output=True, text=True,
                env=dict(os.environ, TRACE=str(trace), INIT=str(INIT),
                         initscript='/etc/init.d/sing-box', ENABLED=str(int(enabled)),
                         MKDIR_STATUS=str(mkdir_status)))
            return result.returncode, trace.read_text() if trace.exists() else ''

    def test_workdir_failure_does_not_start_service(self):
        status, trace = self.run_init(mkdir_status=1)
        self.assertNotEqual(status, 0)
        self.assertEqual(trace, '')

    def test_disabled_service_has_no_side_effects(self):
        self.assertEqual(self.run_init(enabled=False), (0, ''))

    def test_valid_service_keeps_procd_contract(self):
        status, trace = self.run_init()
        self.assertEqual(status, 0)
        self.assertIn('open sing-box.main\n', trace)
        self.assertIn('param command /usr/bin/sing-box run -c /private/config.json -D /private/work\n', trace)
        self.assertIn('param file /private/config.json\n', trace)
        self.assertIn('param user root\n', trace)
        self.assertTrue(trace.endswith('close\n'))

    def test_check_uses_the_selected_account_and_propagates_core_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'profile one.json'
            for tool in ('core', 'start-stop-daemon'):
                stub = Path(directory) / tool
                stub.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit 9\n")
                stub.chmod(0o755)
            script = '. "$INIT"; PROG=core; check_config "$1" "$2" "$3"'
            for content in (None, '', '{}'):
                if content is not None:
                    config.write_text(content)
                for account in ('root:root', 'sing-box:sing-box'):
                    result = subprocess.run(['busybox', 'ash', '-c', script, 'check', account, str(config), directory],
                                            env=dict(os.environ, INIT=str(INIT), initscript='/etc/init.d/sing-box',
                                                     PATH=directory + ':' + os.environ['PATH']),
                                            capture_output=True, text=True, timeout=5)
                    self.assertEqual(result.returncode, 9 if content else 1, result.stderr)
                    expected = ['check', '-c', str(config), '-D', directory]
                    if account != 'root:root':
                        expected = ['-S', '-q', '-p', '/dev/null', '-c', account, '-x', 'core', '--'] + expected
                    self.assertEqual(result.stdout.splitlines(), expected if content else [])

    def test_rc_common_reports_preparation_and_submission_failures(self):
        source = Path(os.environ['OPENWRT_SOURCE'])
        rc = source / 'package/base-files/files/etc/rc.common'
        procd = source / 'package/system/procd/files/procd.sh'
        jshn = Path(os.environ['OPENWRT_TOOLS']) / 'share/libubox/jshn.sh'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for subdir in ('lib/functions', 'usr/share/libubox', 'var/lock'):
                (root / subdir).mkdir(parents=True)
            (root / 'lib/functions.sh').write_text(r'''
list_contains() { eval "local list=\${$1}"; case " $list " in *" $2 "*) return 0;; *) return 1;; esac; }
uci_get() { printf '%s\n' "$4"; }
config_load() { printf '%s\n' "$1" >> "$IPKG_INSTROOT/loads"; [ "$FAULT" != config ]; }
config_get_bool() { local value="$4"; [ "$3" != enabled ] || value="$ENABLED"; export "$1=$value"; }
config_get() {
    case "$3" in
        conffile) export "$1=profile one.json" ;;
        *) export "$1=$4" ;;
    esac
}
mkdir() { [ "$1:$2" = '-p:/usr/share/sing-box' ] && [ "$FAULT" != mkdir ]; }
id() { [ "$FAULT" != user ] && printf 'root\n'; }
chown() { [ "$1:$2" = 'root:root:/usr/share/sing-box' ] && [ "$FAULT" != chown ]; }
''')
            ubus = root / 'ubus'
            ubus.write_text('''#!/bin/sh
if [ "$1:$2:$3" = 'call:service:delete' ]; then
    printf '%s\\n' "$4" >> "$IPKG_INSTROOT/deletes"
    [ "$FAULT" != delete ] || exit 7
    [ "$FAULT" != absent ] || exit 4
    exit 0
fi
if [ "$1:$2:$3" = 'call:service:list' ]; then
    printf '{"sing-box":{}}\\n'
    exit 0
fi
[ "$1:$2:$3" = "call:service:${METHOD}" ] || exit 2
printf '%s\n' "$4"
[ "$FAULT" != ubus ] || exit 7
''')
            ubus.chmod(0o755)
            (root / 'lib/functions/service.sh').touch()
            (root / 'lib/functions/procd.sh').symlink_to(procd)
            (root / 'usr/share/libubox/jshn.sh').symlink_to(jshn)
            init = root / 'sing-box'
            init.write_bytes(INIT.read_bytes() + br'''
check_config() {
    printf '%s\n' "$*" >> "$IPKG_INSTROOT/checks"
    [ "$FAULT" != check ]
}
''')
            checks, deletes, loads = root / 'checks', root / 'deletes', root / 'loads'

            def invoke(action, fault='', enabled='1'):
                for trace in (loads, checks, deletes):
                    trace.unlink(missing_ok=True)
                return subprocess.run(['busybox', 'ash', str(rc), str(init), *action.split()],
                                      env=dict(os.environ, FAULT=fault, ENABLED=enabled, IPKG_INSTROOT=directory,
                                               METHOD='add' if ' ' in action else 'set',
                                               PATH=directory + ':' + os.environ['PATH']),
                                      capture_output=True, text=True, timeout=10)

            cases = [('start', fault, '1') for fault in ('config', 'mkdir', 'user', 'chown')]
            cases += [(action, fault, enabled) for action in ('start', 'reload')
                      for fault in ('', 'ubus') for enabled in ('1', '0')]
            cases += [('start main', fault, '1') for fault in ('', 'ubus')]
            cases += [(action, 'check', '1') for action in ('start', 'reload', 'restart', 'restart main')]
            for action, fault, enabled in cases:
                with self.subTest(action=action, fault=fault, enabled=enabled):
                    result = invoke(action, fault, enabled)
                    self.assertEqual(loads.read_text().splitlines(), ['sing-box'], 'instance and triggers must share one UCI snapshot')
                    self.assertFalse(deletes.exists(), 'failed preparation must leave the old instance intact')
                    if enabled == '0' or fault in ('config', 'mkdir', 'user', 'chown'):
                        self.assertFalse(checks.exists())
                    else:
                        self.assertTrue(checks.exists(), 'configuration was not checked')
                        self.assertEqual(checks.read_text().splitlines(),
                                         ['root:root /usr/share/sing-box/profile one.json /usr/share/sing-box'])
                    if fault and fault != 'ubus':
                        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                        self.assertEqual(result.stdout, '')
                    else:
                        request = json.loads(result.stdout)
                        self.assertEqual(set(request['instances']), {'sing-box.main'} if enabled == '1' else set())
                        if enabled == '1':
                            instance = request['instances']['sing-box.main']
                            self.assertEqual(instance['file'], ['/usr/share/sing-box/profile one.json'])
                            self.assertEqual(instance['command'][3], instance['file'][0])
                        self.assertEqual(len(request['triggers']), 1)
                        self.assertEqual(result.returncode, 7 if fault == 'ubus' else 0, result.stderr)

            for action in ('start', 'stop', 'restart', 'reload'):
                with self.subTest(action=action, instance='other'):
                    result = invoke(action + ' other')
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(deletes.exists())
                    self.assertEqual(result.stdout, '')

            for action in ('stop', 'stop main', 'stop sing-box.main', 'restart', 'restart main'):
                for fault in ('', 'delete'):
                    with self.subTest(action=action, fault=fault):
                        result = invoke(action, fault)
                        self.assertEqual(result.returncode, 7 if fault else 0, result.stderr)
                        expected = {'name': 'sing-box'}
                        if ' ' in action:
                            expected['instance'] = 'sing-box.main'
                        self.assertEqual(json.loads(deletes.read_text()), expected)
                        if action.startswith('restart'):
                            self.assertTrue(checks.exists())
                            self.assertEqual(len(checks.read_text().splitlines()), 1)
                        if action.startswith('stop') or fault:
                            self.assertEqual(result.stdout, '', 'a failed stop must prevent registration')
                        else:
                            self.assertIn('sing-box.main', json.loads(result.stdout)['instances'])

            # A disabled service can still have triggers but no instance to delete.
            result = invoke('restart main', 'absent')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('sing-box.main', json.loads(result.stdout)['instances'])

    def render_procd(self, body, *, enabled='1'):
        procd = Path(os.environ['OPENWRT_SOURCE']) / 'package/system/procd/files/procd.sh'
        jshn = Path(os.environ['OPENWRT_TOOLS']) / 'share/libubox/jshn.sh'
        self.assertTrue(procd.is_file() and jshn.is_file(), 'pinned procd.sh and jshn.sh required')
        script = r'''
            readlink() { return 1; }
            config_load() { :; }
            config_get() {
                case "$3" in
                    ifaces) eval "$1='wan wan6'" ;;
                    *) eval "$1=\${4-}" ;;
                esac
            }
            config_get_bool() {
                case "$3" in
                    enabled) eval "$1=$ENABLED" ;;
                    *) eval "$1=$4" ;;
                esac
            }
            mkdir() { :; }
            id() { printf 'root\n'; }
            chown() { :; }
            . "$PROCD"
            . "$INIT"
            check_config() { :; }
            json_set_namespace procd
            json_init
        ''' + body + '\njson_dump\n'
        with tempfile.TemporaryDirectory() as directory:
            library = Path(directory) / 'usr/share/libubox'
            library.mkdir(parents=True)
            (library / 'jshn.sh').symlink_to(jshn)
            (Path(directory) / 'var/lock').mkdir(parents=True)
            result = subprocess.run(['busybox', 'ash', '-c', script], text=True, capture_output=True,
                                    env=dict(os.environ, ENABLED=enabled, INIT=str(INIT), PROCD=str(procd),
                                             IPKG_INSTROOT=directory, initscript='/etc/init.d/sing-box'))
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

    def test_native_procd_uses_packaged_config_when_option_is_unset(self):
        instance = self.render_procd('prepare_instance || exit $?')['sing-box.main']
        self.assertEqual(instance['command'], ['/usr/bin/sing-box', 'run', '-c', '/etc/sing-box/config.json',
                                               '-D', '/usr/share/sing-box'])
        self.assertEqual(instance['file'], ['/etc/sing-box/config.json'])
        self.assertEqual(instance['netdev'], ['wan', 'wan6'])
        self.assertEqual(instance['limits'], {'nofile': '1000000 1000000'})

    def test_interface_triggers_do_not_restart_on_down(self):
        def trigger(event, key, name, command):
            return [event, ['if', ['eq', key, name], ['run_script', '/etc/init.d/sing-box', command]], 1000]
        for enabled in ('0', '1'):
            with self.subTest(enabled=enabled):
                expected = [trigger('config.change', 'package', 'sing-box', 'reload')]
                if enabled == '1':
                    expected = [trigger('interface.update', 'interface', iface, 'restart') for iface in ('wan', 'wan6')] + expected
                data = self.render_procd('config_load "$NAME"; procd_open_trigger; service_triggers; procd_close_trigger', enabled=enabled)
                self.assertEqual(data['triggers'], expected)

    def test_tiny_is_the_only_package_and_installs_non_listening_default(self):
        recipes = ('BuildPackage = $(info package=$(1) $(strip $(Package/$(1))))\n'
                   'include Makefile\n'
                   'install-fixture:\n'
                   '	$(call Package/$(PACKAGE)/install,$(DEST))\n')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'rules.mk').write_text('INSTALL_DIR:=install -d\nINSTALL_DATA:=install -m0644\n'
                                          'INSTALL_CONF:=install -m0600\nINSTALL_BIN:=install -m0755\n')
            (root / 'package.mk').touch()
            golang = root / 'feeds/packages/lang/golang'
            golang.mkdir(parents=True)
            (golang / 'golang-package.mk').write_text('''GO_ARCH_DEPENDS:=@(aarch64||x86_64)
define GoPackage/Package/Install/Bin
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(TOPDIR)/fixture $(1)/usr/bin/sing-box
endef
''')
            (root / 'fixture').write_text('placeholder binary; no compilation\n')
            dest = root / 'sing-box-tiny'
            result = subprocess.run(['make', '-s', '-C', str(INIT.parents[1]), '-f', '-', 'install-fixture',
                                     f'TOPDIR={root}', f'INCLUDE_DIR={root}', 'PACKAGE=sing-box-tiny',
                                     f'DEST={dest}'],
                                    input=recipes, text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = result.stdout.splitlines()
            self.assertEqual(len(lines), 1, lines)
            self.assertTrue(lines[0].startswith('package=sing-box-tiny '), lines)
            fields = lines[0].split()
            self.assertIn('PROVIDES:=sing-box', fields)
            self.assertIn('DEPENDS:=@(aarch64||x86_64)', fields)
            self.assertIn('+kmod-tun', fields)
            expected = {'etc/sing-box/config.json': ('config.json', 0o644),
                        'etc/config/sing-box': ('sing-box.conf', 0o600),
                        'etc/init.d/sing-box': ('sing-box.init', 0o755)}
            self.assertEqual({str(p.relative_to(dest)) for p in dest.rglob('*') if p.is_file()},
                             {*expected, 'usr/bin/sing-box'})
            for relative, (source, mode) in expected.items():
                installed = dest / relative
                self.assertEqual(installed.read_bytes(), (INIT.parent / source).read_bytes())
                self.assertEqual(installed.stat().st_mode & 0o777, mode)
            config = json.loads((dest / 'etc/sing-box/config.json').read_bytes())
            self.assertFalse(config.get('inbounds'))

    def test_tailscale_kconfig_selects_required_gvisor_without_changing_defaults(self):
        recipe = (INIT.parents[1] / 'Makefile').read_text()
        options = recipe.split('define Package/sing-box-tiny/config\n', 1)[1].split('\nendef', 1)[0]
        tailscale = options.split('config SING_BOX_TINY_BUILD_TAILSCALE\n', 1)[1].split('config ', 1)[0]
        self.assertIn('select SING_BOX_TINY_BUILD_GVISOR', tailscale)
        self.assertNotIn('default y', tailscale)

    def test_removed_embedded_tor_option_is_not_advertised(self):
        recipe = (INIT.parents[1] / 'Makefile').read_text()
        self.assertNotIn('SING_BOX_TINY_BUILD_EMBEDDED_TOR', recipe)
        self.assertNotIn('with_embedded_tor', recipe)


if __name__ == '__main__':
    unittest.main()
