"""Isolated BusyBox ash regression; OPENWRT_SOURCE must contain native rc/procd.
No daemon is started. UCI, ucode, JSON serialization and system commands are
platform boundaries; production init and native submission wrappers run intact.
"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

APP = Path(__file__).resolve().parents[1]
BASE = Path(os.environ['OPENWRT_SOURCE'])
INIT = (APP / 'root/etc/init.d/homeproxy').read_text()
RC = (BASE / 'package/base-files/files/etc/rc.common').read_text()
PROCD = (BASE / 'package/system/procd/files/procd.sh').read_text()

DNS_UBUS = r'''
if [ "$1 $3 $4 $5" = '-t call service list' ]; then
    if [ -f "$ROOT/dns.ubus" ]; then cat "$ROOT/dns.ubus"; exit $?; fi
    pid=$(cat "$ROOT/dns.pid" 2>/dev/null) || { printf '{}\n'; exit 0; }
    printf '{"dnsmasq":{"instances":{"lan":{"running":true,"pid":%s}}}}\n' "$pid"
    exit 0
fi
'''
DNS_RESTART = r'''
sleep() { :; }
pidof() { [ -f "$ROOT/dns.pid" ] && cat "$ROOT/dns.pid"; }
dnsmasq() {
 printf 'dns\n' >> "$ROOT/events"
 if [ "$FAULT" = dns ] && [ ! -e "$ROOT/failed" ]; then touch "$ROOT/failed"; return 1; fi
 if [ "$FAULT" = dns-false-success ]; then printf 'dns-not-replaced\n' >> "$ROOT/events"; return 0; fi
 local pid=100
 if [ -e "$ROOT/dns.pid" ]; then pid=$(($(cat "$ROOT/dns.pid") + 1)); fi
 local proc="$ROOT/proc/$pid" config="$ROOT/dnsmasq.conf.lan"
 mkdir -p "$proc"
 ln -s / "$proc/root"
 printf 'Uid:\t53\t53\t53\t53\n' > "$proc/status"
 printf '%s\0' /usr/sbin/dnsmasq -C "$config" -k -x /var/run/dnsmasq/dnsmasq.lan.pid > "$proc/cmdline"
 local spec="$DNSMASQ_SPEC"
 if [ "$FAULT" = dns-wrong-config ]; then spec=/not-the-selected-confdir; fi
 printf 'conf-dir=%s\n' "$spec" > "$config"
 printf '%s\n' "$pid" > "$ROOT/dns.pid"
}
'''


def private_dns(code, root):
    return (code.replace('/etc/init.d/dnsmasq', 'dnsmasq')
                .replace('/proc/$pid', f'{root}/proc/$pid')
                .replace('config="/var/etc/dnsmasq.conf.', f'config="{root}/dnsmasq.conf.')
                .replace('"/proc/" + pid', f'"{root}/proc/" + pid')
                .replace('"/proc/uptime"', f'"{root}/proc/uptime"')
                .replace('fs.stat(executable)', f'fs.stat("{root}/dnsmasq")')
                .replace('fs.stat("/sbin/ujail")', f'fs.stat("{root}/ujail")'))


def fn(source, name, indent=''):
    begin = source.index(indent + name + '() {')
    end = source.index('\n' + indent + '}', begin) + len(indent) + 2
    return source[begin:end] + '\n'


class Reload(unittest.TestCase):
    def run_native_dispatch(self, fault='', preexisting=False, action='start', expected=None):
        """Run the complete native rc.common -> procd.sh dispatch."""
        with tempfile.TemporaryDirectory(prefix='homeproxy-rc-common-') as d:
            root = Path(d)
            runtime = root / 'root'
            run = root / 'run'
            dns = root / 'dns/dnsmasq-homeproxy.d'
            for path in [runtime / 'lib/functions', runtime / 'usr/share/libubox',
                         runtime / 'etc/init.d', root / 'bin', run, dns]:
                path.mkdir(parents=True, exist_ok=True)

            (runtime / 'lib/functions.sh').write_text(r'''
list_contains() { local var="$1" str="$2" val; eval "val=\${$var}"; case " $val " in *" $str "*) return 0;; *) return 1;; esac; }
''')
            (runtime / 'lib/functions/service.sh').write_text('')
            (runtime / 'lib/functions/procd.sh').write_text(PROCD)
            (runtime / 'usr/share/libubox/jshn.sh').write_text(r'''
json_set_namespace() { [ -z "$2" ] || eval "$2=old"; return 0; }
json_init() { INSTANCES=''; printf 'open\n' >> "$ROOT/events"; }
json_add_string() { :; }
json_add_boolean() { :; }
json_add_int() { :; }
json_add_object() { [ "$1" = instances ] && JSON_INSTANCES=1; [ "${JSON_INSTANCES:-0}" = 1 ] && [ "$1" != instances ] && INSTANCES="$INSTANCES $1"; }
json_add_array() { :; }
json_close_object() { :; }
json_close_array() { :; }
json_select() { return 1; }
json_get_values() { :; }
json_dump() { printf '%s' "$INSTANCES"; }
json_cleanup() { JSON_INSTANCES=0; INSTANCES=''; }
''')
            ubus = root / 'bin/ubus'
            ubus.write_text('#!/bin/sh\n' + DNS_UBUS + r'''
printf "ubus:%s:%s\n" "$3" "$4" >> "$ROOT/events"
case "$3:$FAULT" in
 set:ubus|delete:delete-rejected) exit 2;;
 set:ubus-lost|delete:delete-lost) exit 7;;
 delete:delete-absent|delete:delete-unknown) exit 4;;
 list:delete-absent) printf '{}\n';;
 list:delete-unknown) printf '{"homeproxy":{}}\n';;
esac
''')
            ubus.chmod(0o755)

            old = {run / 'sing-box-c.json': 'OLD CLIENT',
                   run / 'sing-box-s.json': 'OLD SERVER',
                   run / 'fw4_input.nft': 'OLD FIREWALL',
                   dns / 'redirect-dns.conf': 'OLD DNS',
                   dns.parent / 'dnsmasq-homeproxy.conf': 'OLD INCLUDE'}
            if preexisting:
                for path, text in old.items():
                    path.write_text(text)
            logs = {run / f'sing-box-{suffix}.log': f'OLD LOG {suffix}' for suffix in ('c', 's')}
            for path, text in logs.items():
                path.write_text(text)
            log_inodes = {path: path.stat().st_ino for path in logs}

            stubs = r'''
config_load() {
 [ "$FAULT:$1" != dhcp-load:dhcp ] || return 1
 [ "$1" != homeproxy ] || printf 'uci-load\n' >> "$ROOT/events"
 [ "$FAULT:$1" != config-load:homeproxy ] || return 1
 if [ "$FAULT" = config-reload ] && [ "$1" = homeproxy ]; then
  [ "$(busybox grep -c '^uci-load$' "$ROOT/events")" -lt 2 ] || return 1
 fi
}
config_get() { case "$2.$3" in config.main_node) eval "$1=node";; config.routing_mode) eval "$1=bypass_mainland_china";; *) eval "$1=\"$4\"";; esac; }
config_get_bool() { case "$2.$3" in server.enabled|config.dashboard_enabled) eval "$1=1";; *) eval "$1=0";; esac; }
mkdir() {
 case "$*" in *'/etc/crontabs'*|*'/var/lock/root-crontab'*) printf 'host cron path escaped fixture\n' >&2; return 1;; esac
 command mkdir "$@"
}
sync_subscription_cron() { printf 'cron-sync\n' >> "$ROOT/events"; }
configure_subscription_cron() { sync_subscription_cron "$@"; }
runtime_init() { [ "$FAULT" != runtime-init ] && printf '1.14.4 1\n'; }
ucode() { case "$*" in *prepareFiles*) [ "$3" = "$RUN_DIR" ] && printf 'prepare\n' >> "$ROOT/events" || :;; *cleanup_urltest*) [ "$FAULT" != cleanup ];; *firewall_pre*) printf 'NEW FIREWALL' > "$RUN_DIR/fw4_input.nft";; *generate_client*) [ "$FAULT" != generate ] || return 1; printf 'NEW CLIENT' > "$RUN_DIR/sing-box-c.json.new";; *generate_server*) printf 'NEW SERVER' > "$RUN_DIR/sing-box-s.json.new";; *) command ucode "$@";; esac; }
check_stub() { :; }
chown() {
 case "$*" in
  *'/hp/certs') printf 'cert-chown:%s\n' "$1" >> "$ROOT/events";
   [ "$FAULT" != certs ] || return 1;;
 esac
}
rm() {
 [ "$FAULT:$2" != "recovery-cleanup:$RUN_DIR/.reload.pending" ] || return 1
 command rm "$@"
}
fw4() { printf 'fw4\n' >> "$ROOT/events"; cp "$RUN_DIR/fw4_input.nft" "$ROOT/fw.live"; }
nft() { [ "$*" = '-n list chain inet fw4 input' ] && cat "$ROOT/fw.live"; }
flock() { :; }
logger() { :; }
lock() { :; }
'''
            init = INIT.replace('/usr/libexec/homeproxy-runtime-init', 'runtime_init')
            init = private_dns(init, root)
            # Install fixture boundaries after production function declarations;
            # otherwise sync_subscription_cron is overwritten and touches host cron.
            init += '\n' + stubs + DNS_RESTART
            init = init.replace('RUN_DIR="/var/run/homeproxy"', f'RUN_DIR="{run}"')
            init += '\nconfig_foreach() { [ "$2" != dnsmasq ] || "$1" lan; }\n'
            init = init.replace('/tmp/dnsmasq.$1.d', str(dns.parent)).replace('/tmp/dnsmasq.$dnsmasq_section.d', str(dns.parent))
            init = init.replace('HP_DIR="/etc/homeproxy"', f'HP_DIR="{root}/hp"')
            init = init.replace('DASHBOARD_DIR="$HP_DIR/dashboard"', f'DASHBOARD_DIR="{root}/dashboard"')
            init = init.replace('PROG="/usr/bin/sing-box"', 'PROG="check_stub"')
            initscript = runtime / 'etc/init.d/homeproxy'
            initscript.write_text(init)
            initscript.chmod(0o755)
            (root / 'dashboard').mkdir()
            (root / 'dashboard/index.html').write_text('index')

            env = dict(os.environ, ROOT=d, FAULT=fault, IPKG_INSTROOT=str(runtime),
                       PATH=str(root / 'bin') + ':' + os.environ['PATH'])
            result = subprocess.run(['busybox', 'ash', str(BASE / 'package/base-files/files/etc/rc.common'),
                                     str(initscript), action], env=env, capture_output=True, text=True, timeout=10)
            events = (root / 'events').read_text().splitlines() if (root / 'events').exists() else []
            if expected is not None:
                self.assertEqual(result.returncode, expected, (action, fault, events, result.stderr))
                submitted = [event for event in events if event.startswith(('ubus:set:', 'ubus:delete:'))]
                if fault in ('dhcp-load', 'config-reload', 'certs') or (action == 'reload' and fault == 'config-load'):
                    self.assertEqual(submitted, [], events)
                    self.assertNotIn('fw4', events)
                elif action == 'stop' or (action == 'restart' and expected != 0):
                    self.assertEqual(submitted, ['ubus:delete:'], events)
                else:
                    if action == 'restart':
                        self.assertEqual(submitted.pop(0), 'ubus:delete:', events)
                    self.assertEqual(len(submitted), 1, events)
                    self.assertTrue(submitted[0].startswith('ubus:set:'), events)
                    self.assertEqual([e for e in events if e.startswith('cert-chown:')],
                                     ['cert-chown:sing-box:sing-box'], events)
                if expected == 1:
                    for path, text in old.items():
                        self.assertEqual(path.read_text(), text, (fault, path, events))
                    self.assertFalse((run / '.reload.pending').exists())
                elif expected in (2, 3):
                    self.assertEqual((run / '.reload.pending/sing-box-c.json').read_text(), 'OLD CLIENT')
                    self.assertEqual((run / 'reload.state').read_text(), 'clean' if expected == 2 else 'installing')
                if action == 'stop' and expected == 0:
                    self.assertFalse(any(run.glob('sing-box-*.json')))
                    self.assertFalse(any(path.exists() for path in logs))
                    self.assertEqual(events[-1], 'cron-sync', events)
                    self.assertNotIn('uci-load', events)
                elif expected != 0:
                    for path, text in logs.items():
                        self.assertEqual((path.stat().st_ino, path.read_text()), (log_inodes[path], text))
                if fault in ('recovery-cleanup', 'ubus-lost'):
                    self.assertEqual((run / 'sing-box-c.json').read_text(), 'NEW CLIENT')
                if expected == 3:
                    self.assertNotIn('cron-sync', events)
                if fault == 'delete-rejected':
                    self.assertIn('OLD FIREWALL', (root / 'fw.live').read_text())
                return
            submissions = [line for line in events if line.startswith('ubus:set:')]
            self.assertEqual(result.stderr, '', result.stdout)
            self.assertNotIn('kill', events)
            self.assertEqual(events.count('prepare'), 1, events)
            if not fault:
                self.assertIn('cron-sync', events, 'cron fixture boundary must survive init sourcing')
            self.assertEqual(len([line for line in events if line == 'open']), 1, events)
            expected_submissions = 0 if fault in ('runtime-init', 'cleanup', 'generate') else 1
            self.assertEqual(len(submissions), expected_submissions, events)
            if submissions:
                self.assertIn('sing-box-c', submissions[0])
                self.assertIn('sing-box-s', submissions[0])
            if fault:
                self.assertNotEqual(result.returncode, 0, events)
                if preexisting:
                    for path, text in old.items():
                        self.assertEqual(path.read_text(), text, (fault, path, events))
                else:
                    self.assertFalse(any(run.glob('sing-box-*.json')))
                    self.assertFalse(any(dns.glob('*')))
            else:
                self.assertEqual(result.returncode, 0, events)

    def run_case(self, fault='', mode='client', operation='reload', preexisting=True, cycle=False,
                 expect_disabled_cleanup=False, switch_dns=False, no_dns_change=False, legacy_dns=False,
                 dhcp_order=None):
        with tempfile.TemporaryDirectory(prefix='homeproxy-reload-') as d:
            root = Path(d)
            run = root / 'run'
            run.mkdir()
            dns = root / 'dns/dnsmasq-homeproxy.d'
            dns.mkdir(parents=True)
            old = {run / 'sing-box-c.json': 'OLD CLIENT',
                   run / 'sing-box-s.json': 'OLD SERVER',
                   run / 'fw4_input.nft': 'OLD FIREWALL',
                   dns / 'redirect-dns.conf': 'OLD DNS',
                   dns.parent / 'dnsmasq-homeproxy.conf': 'OLD INCLUDE'}
            if preexisting:
                for path, text in old.items():
                    path.write_text(text)
            new_dns = root / 'next-dns/dnsmasq-homeproxy.d'
            marker = run / 'dnsmasq.include'
            if (switch_dns or no_dns_change) and not legacy_dns:
                marker.write_text(str(dns.parent / 'dnsmasq-homeproxy.conf') + '\n')
            if no_dns_change or legacy_dns or switch_dns:
                old[dns / 'redirect-dns.conf'] = 'no-poll\nno-resolv\nserver=127.0.0.1#5333\n'
                old[dns.parent / 'dnsmasq-homeproxy.conf'] = f'conf-dir={dns}\n'
                for path, text in old.items():
                    path.write_text(text)
            if switch_dns:
                new_dns.parent.mkdir(parents=True)
                (new_dns.parent / 'unrelated.conf').write_text('KEEP')
                (root / 'dns.pid').write_text('99\n')
            logs = {run / 'sing-box-c.log': 'CLIENT HISTORY', run / 'sing-box-s.log': 'SERVER HISTORY'}
            for path, text in logs.items():
                path.write_text(text)
            log_inodes = {path: path.stat().st_ino for path in logs}
            inodes = {path: path.stat().st_ino for path in old} if preexisting else {}
            (root / 'bin').mkdir()
            ubus = root / 'bin/ubus'
            ubus.write_text('#!/bin/sh\n' + DNS_UBUS + 'printf "ubus:%s\\n" "$4" >> "$ROOT/events"\ncase "$FAULT" in ubus|retired-submit|retired-sibling-submit|restore-remove|restore-copy) exit 2;; esac\n')
            ubus.chmod(0o755)
            # Load every production function without executing its path discovery.
            code = 'extra_command() { :; }\n' + INIT[INIT.index('dnsmasq_select() {'):] + '\n'
            code = code.replace('/usr/libexec/homeproxy-runtime-init', 'runtime_init')
            code = private_dns(code, root)
            code += ''.join(fn(RC, n, '\t') for n in ['rc_procd', 'stop', 'reload'])
            code += ''.join(fn(PROCD, n) for n in ['_procd_call', '_procd_ubus_call', '_procd_close_service'])
            code += r'''
config_load() { :; }
config_get() {
 case "$2.$3" in
 config.main_node) if [ "$MODE" = server ] || [ "$MODE" = disabled ]; then eval "$1=nil"; else eval "$1=node"; fi;;
 config.routing_mode) eval "$1=bypass_mainland_china";;
 *) eval "$1=\"$4\"";; esac
}
config_get_bool() {
 case "$2.$3:$MODE" in server.enabled:server|server.enabled:both|config.dashboard_enabled:*|subscription.auto_update:*) eval "$1=1";; *) eval "$1=0";; esac
}
configure_subscription_cron() { printf 'cron:%s\n' "$1" >> "$ROOT/events"; }
procd_lock() { :; }
procd_kill() { printf 'kill\n' >> "$ROOT/events"; }
procd_open_service() { INSTANCES=''; }
procd_open_instance() { INSTANCES="$INSTANCES $1"; }
procd_close_instance() { :; }
procd_set_param() { printf 'param:%s\n' "$*" >> "$ROOT/params"; }
procd_append_param() { procd_set_param "$@"; }
procd_close_service() { _procd_call _procd_close_service "$@"; }
_procd_open_trigger() { :; }
_procd_close_trigger() { :; }
procd_add_reload_trigger() { printf 'config-trigger\n' >> "$ROOT/events"; }
procd_add_config_trigger() { printf '%s-trigger\n' "$2" >> "$ROOT/events"; }
procd_add_raw_trigger() { printf 'interface-trigger\n' >> "$ROOT/events"; }
json_set_namespace() { [ -z "$2" ] || eval "$2=old"; return 0; }
json_close_object() { :; }
json_dump() { printf '%s' "$INSTANCES"; }
json_cleanup() { :; }
runtime_init() { [ "$FAULT" != runtime-init ] && printf '1.14.4 1\n'; }
ucode() {
 case "$*" in
 *prepareFiles*) [ "$3" = "$RUN_DIR" ] && printf 'prepare\n' >> "$ROOT/events" || :;;
 *cleanup_urltest*) [ "$FAULT" != cleanup ]; return $?;;
 *firewall_pre*) printf 'NEW FIREWALL' > "$RUN_DIR/fw4_input.nft"; [ "$FAULT" != firewall-pre ]; return $?;;
 *generate_client*) [ "$FAULT" != generate ] || return 1; printf 'NEW CLIENT' > "$RUN_DIR/sing-box-c.json.new";;
 *generate_server*) [ "$FAULT" != generate-server ] || return 1; printf 'NEW SERVER' > "$RUN_DIR/sing-box-s.json.new";;
 *) command ucode "$@";; esac
}
check_stub() { [ "$FAULT" != check ]; }
chown() { :; }
fw4() {
 printf 'fw4\n' >> "$ROOT/events"
 case "$FAULT" in
  fw4|fw-nft|fw-nft-stale|fw-restore-copy) if [ ! -e "$ROOT/fw.first" ]; then
   touch "$ROOT/fw.first"
   printf 'nft-failed:apply\n' >> "$ROOT/events"
   case "$FAULT" in fw4|fw-restore-copy) return 1 ;; *) return 0 ;; esac
  fi;;
 esac
 if [ "$FAULT" = fw-nft-stale ]; then
  printf 'nft-failed:rollback\n' >> "$ROOT/events"
  return 0
 fi
 cp "$RUN_DIR/fw4_input.nft" "$ROOT/fw.live"
}
nft() { [ "$*" = '-n list chain inet fw4 input' ] && cat "$ROOT/fw.live"; }
mkdir() { if [ "$FAULT" = dns-prepare ] && [ "$2" = "$DNSMASQ_DIR" ]; then return 1; fi; command mkdir "$@"; }
cp() {
 if [ "$FAULT" = restore-copy ] && [ "$3" = "$DNSMASQ_DIR" ]; then return 1; fi
 if [ "$FAULT" = fw-restore-copy ] && [ "$3" = "$RUN_DIR/fw4_input.nft" ]; then return 1; fi
 command cp "$@"
}
rm() { if [ "$FAULT" = restore-remove ] && [ "$1" = -rf ] && [ "$2" = "$DNSMASQ_DIR" ]; then return 1; fi; command rm "$@"; }
mv() { if [ "$FAULT" = install ] && [ "$1" = -f ] && [ "$2" = "$RUN_DIR/sing-box-s.json.new" ]; then return 1; fi; command mv "$@"; }
'''
            code += DNS_RESTART
            code += f'\nROOT={root}\nRUN_DIR={run}\nDNSMASQ_DIR={dns}\n'
            code += f'HP_DIR={root}/hp\nDASHBOARD_DIR={root}/dashboard\n'
            code += 'config_foreach() { :; }\ndnsmasq_discover() { DNSMASQ_DIR="$DNS_TARGET"; DNSMASQ_INCLUDE="${DNS_TARGET%/*}/dnsmasq-homeproxy.conf"; DNSMASQ_SECTION=lan; DNSMASQ_SPEC="${DNS_TARGET%/*}"; }\n'
            code += f'DNS_TARGET={new_dns if switch_dns else dns}\n'
            if fault.startswith('retired'):
                marker.write_text(str(dns.parent / 'dnsmasq-homeproxy.conf') + '\n')
                code += fn(INIT, 'dnsmasq_discover')
                if fault == 'retired-empty-service':
                    (root / 'dns.ubus').write_text('{"dnsmasq":{}}')
                if fault in ('retired-dhcp-sibling', 'retired-sibling-shared', 'retired-sibling-unknown',
                             'retired-sibling-changed', 'retired-sibling-submit'):
                    code += 'config_foreach() { [ "$2" = dnsmasq ] && "$1" guest; }\n'
                    code += 'config_get() { case "$2.$3" in guest.port) eval "$1=0";; *) eval "$1=\\\"$4\\\"";; esac; }\n'
                    (root / 'dns.ubus').write_text('{"dnsmasq":{"instances":{"guest":{"running":true,"pid":98}}}}')
                    (root / 'dns.pid').write_text('99 98\n')
                    launch = root / 'proc/98'
                    launch.mkdir(parents=True)
                    (root / 'ujail').touch()
                    (launch / 'exe').symlink_to(root / 'ujail')
                    (launch / 'stat').write_text('98 (dnsmasq) S ' + '0 ' * 18 + '1499 0\n')
                    proc = root / 'proc/99'
                    proc.mkdir(parents=True)
                    jail = proc / 'root'
                    (jail / 'var/etc').mkdir(parents=True)
                    (jail / 'tmp/guest').mkdir(parents=True)
                    (jail / 'etc').mkdir()
                    (jail / 'etc/dnsmasq.guest.conf').write_text('# local configuration\n')
                    (jail / 'tmp/guest/unrelated.conf').write_text('domain=guest.example\n')
                    if fault == 'retired-sibling-shared':
                        (jail / 'tmp/guest/unrelated.conf').write_text(
                            f'conf-file={dns.parent}/dnsmasq-homeproxy.conf\n')
                    config = jail / 'var/etc/dnsmasq.conf.guest'
                    if fault != 'retired-sibling-unknown':
                        config.write_text('conf-file=/etc/dnsmasq.guest.conf\nport=0\nconf-dir=/tmp/guest\n')
                    (root / 'dnsmasq').touch()
                    (proc / 'exe').symlink_to(root / 'dnsmasq')
                    ticks = 1500
                    (root / 'proc/uptime').write_text('15.00 0.00\n')
                    # Use a private clock sample; times strictly before startup
                    # are required at one-second stat resolution.
                    clock = 'time() - 2' if fault == 'retired-sibling-changed' else 'time() + 2'
                    code = code.replace('const now = clock();', f'const now = [{clock}, 0];')
                    (proc / 'stat').write_text('99 (dnsmasq) S ' + '0 ' * 18 + f'{ticks} 0\n')
                    (proc / 'status').write_text('Name:\tdnsmasq\nPPid:\t98\nUid:\t53\t53\t53\t53\n')
                    (proc / 'cmdline').write_bytes(b'\0'.join((b'/usr/sbin/dnsmasq', b'-C',
                        b'/var/etc/dnsmasq.conf.guest', b'-k', b'-x', b'/var/run/dnsmasq/dnsmasq.guest.pid', b'')))
                elif fault != 'retired-deleted':
                    code += "config_foreach() { [ \"$2\" = dnsmasq ] && \"$1\" lan; }\n"
                    code += "config_get_bool() { case \"$2.$3\" in lan.disabled|subscription.auto_update) eval \"$1=1\";; *) eval \"$1=0\";; esac; }\n"
                if fault in ('retired-live', 'retired-launcher', 'retired-orphan'):
                    (root / 'dns.pid').write_text('99\n')
                if fault == 'retired-launcher':
                    code += "pidof() { return 1; }\n"
                if fault == 'retired-orphan':
                    ubus.write_text(ubus.read_text().replace('pid=$(cat', "printf '{}\\n'; exit 0; pid=$(cat"))
                if fault == 'retired-ubus':
                    ubus.write_text(ubus.read_text().replace("pid=$(cat", "exit 1; pid=$(cat"))
            if legacy_dns:
                code += f'\nconfig_foreach() {{ "$1" retired; }}\n'
                code += f'\nconfig_get() {{ case "$2.$3" in retired.confdir) eval "$1={dns.parent}";; config.main_node) eval "$1=node";; *) eval "$1=\\\"$4\\\"";; esac; }}\n'
            code += 'LOG_PATH="$RUN_DIR/log"\nCACHE_DIR="$HP_DIR/cache"\nCACHE_PATH="$CACHE_DIR/cache.db"\n'
            code += 'mkdir -p "$DASHBOARD_DIR"; printf index > "$DASHBOARD_DIR/index.html"\n'
            code += 'CONF=homeproxy\nPROG=check_stub\ninitscript=/etc/init.d/homeproxy\n'
            if dhcp_order:
                code += r'''
# Model the separate native DHCP event handler's config replacement before
# or after HP. The independently scripted native restart must not get fd 1000.
dnsmasq() { DNSMASQ_SPEC="${DNS_TARGET%/*}" "$ROOT/bin/dns-native" "$@"; }
exec 1000>"$ROOT/hp.lock"
flock 1000 || exit 91
native_dhcp() { DNS_EVENT=native dnsmasq reload 1000<&-; }
if [ "$DHCP_ORDER" = first ]; then native_dhcp || exit $?; fi
reload || exit $?
if [ "$DHCP_ORDER" = last ]; then native_dhcp || exit $?; fi
exit 0
'''
                # Real procd_lock on the dnsmasq side. Only service submission
                # and process view are fixture I/O; no daemon is started.
                native = fn(PROCD, 'procd_lock').replace('$IPKG_INSTROOT/var/lock/procd_${service_name}.lock', '$ROOT/dns.lock')
                path = root / 'bin/dns-native'
                path.write_text('#!/usr/bin/env -S busybox ash\n' + native + r'''
initscript="$0"
procd_lock
if flock -n "$ROOT/dns.lock" true; then exit 92; fi
printf '%s\n' "${DNS_EVENT:-hp}:$1" >> "$ROOT/dns-order"
pid=$(cat "$ROOT/dns.pid" 2>/dev/null || printf 99)
pid=$((pid + 1))
proc="$ROOT/proc/$pid"
config="$ROOT/dnsmasq.conf.lan"
mkdir -p "$proc"
ln -s / "$proc/root"
printf 'Uid:\t53\t53\t53\t53\n' > "$proc/status"
printf '%s\0' /usr/sbin/dnsmasq -C "$config" -k -x /var/run/dnsmasq/dnsmasq.lan.pid > "$proc/cmdline"
printf 'conf-dir=%s\n' "$DNSMASQ_SPEC" > "$config"
printf '%s\n' "$pid" > "$ROOT/dns.pid"
''')
                path.chmod(0o755)
            elif cycle:
                code += '''
MODE=disabled
reload || exit $?
[ ! -e "$RUN_DIR/sing-box-c.json" ] || exit 93
[ ! -e "$RUN_DIR/sing-box-s.json" ] || exit 94
[ ! -e "$DNSMASQ_DIR" ] || exit 95
[ ! -e "${DNSMASQ_DIR%/*}/dnsmasq-homeproxy.conf" ] || exit 96
MODE=client
reload
exit $?
'''
            else:
                code += ('reload\n' if operation == 'reload' else 'start\n') + 'exit $?\n'
            script = root / 'test.sh'
            script.write_text(code)
            env = dict(os.environ, ROOT=d, FAULT=fault, MODE=mode,
                       PATH=str(root / 'bin') + ':' + os.environ['PATH'], DHCP_ORDER=dhcp_order or '')
            result = subprocess.run(['busybox', 'ash', str(script)], env=env, capture_output=True, text=True, timeout=10)
            events = (root / 'events').read_text().splitlines() if (root / 'events').exists() else []
            self.assertEqual(result.stderr, '', result.stderr)
            if preexisting and not cycle and not expect_disabled_cleanup and (mode != 'disabled' or fault):
                for path, text in logs.items():
                    self.assertTrue(path.exists(), (fault, path, events))
                    self.assertEqual(path.read_text(), text, (fault, path))
                    self.assertEqual(path.stat().st_ino, log_inodes[path], (fault, path))
            self.assertNotIn('kill', events)
            self.assertEqual(events.count('prepare'), 2 if cycle else 1, events)
            cron = [event for event in events if event.startswith('cron:')]
            if not fault or expect_disabled_cleanup:
                self.assertEqual(cron, ['cron:1', 'cron:1'] if cycle else
                                 ['cron:0' if operation == 'stop' else 'cron:1'], events)
                for index, event in enumerate(events):
                    if event.startswith('cron:'):
                        self.assertTrue(events[index - 1].startswith('ubus:'), events)
            else:
                self.assertEqual(cron, [], events)
            if expect_disabled_cleanup:
                self.assertEqual(result.returncode, 0, (fault, events))
                self.assertFalse(any(run.glob('sing-box-*.json')))
                self.assertFalse(dns.exists())
                self.assertFalse(marker.exists())
                if fault.startswith('retired'):
                    self.assertNotIn('dns', events)
                    self.assertFalse((run / 'reload.state').exists())
                self.assertFalse((dns.parent / 'dnsmasq-homeproxy.conf').exists())
                self.assertEqual([e for e in events if e.endswith('-trigger')], ['config-trigger'])
                self.assertEqual([e for e in events if e.startswith('ubus:')], ['ubus:'])
                return
            if no_dns_change:
                self.assertNotIn('dns', events)
                for path in (dns / 'redirect-dns.conf', dns.parent / 'dnsmasq-homeproxy.conf'):
                    self.assertEqual(path.stat().st_ino, inodes[path])
            if dhcp_order:
                want = [] if no_dns_change else ['hp:restart']
                want = ['native:reload'] + want if dhcp_order == 'first' else want + ['native:reload']
                self.assertEqual((root / 'dns-order').read_text().splitlines(), want)
            if switch_dns:
                self.assertEqual((new_dns.parent / 'unrelated.conf').read_text(), 'KEEP')
                self.assertEqual(marker.read_text(), str((dns if fault else new_dns).parent / 'dnsmasq-homeproxy.conf') + '\n')
                self.assertEqual(dns.exists(), bool(fault))
                self.assertEqual((dns.parent / 'dnsmasq-homeproxy.conf').exists(), bool(fault))
                self.assertEqual(new_dns.exists(), not fault)
                self.assertEqual((new_dns.parent / 'dnsmasq-homeproxy.conf').exists(), not fault)
                if fault in ('dns', 'dns-false-success', 'dns-wrong-config', 'ubus'):
                    backup = run / '.reload.pending'
                    self.assertEqual(result.returncode, 3, events)
                    if fault == 'dns-false-success':
                        self.assertIn('dns-not-replaced', events)
                    self.assertEqual((run / 'reload.state').read_text(), 'installing')
                    self.assertIn('restoration was incomplete', (run / 'log').read_text())
                    self.assertEqual((backup / 'dnsmasq.previous.d/redirect-dns.conf').read_text(),
                                     old[dns / 'redirect-dns.conf'])
                    self.assertIn(f'dnsmasq.previous.conf\t{dns.parent}/dnsmasq-homeproxy.conf\n',
                                  (backup / 'dnsmasq.paths').read_text())
                    self.assertIn(f'dnsmasq.conf\t{new_dns.parent}/dnsmasq-homeproxy.conf\n',
                                  (backup / 'dnsmasq.paths').read_text())
            if fault.startswith('retired'):
                self.assertEqual(marker.read_text(), str(dns.parent / 'dnsmasq-homeproxy.conf') + '\n')
                self.assertFalse((run / '.reload.pending').exists())
                self.assertFalse((run / 'reload.state').exists())
                self.assertNotIn('dns', events)
                self.assertEqual('ubus:' in events, fault in ('retired-submit', 'retired-sibling-submit'))
            if fault in ('fw-nft', 'fw-nft-stale'):
                self.assertIn('nft-failed:apply', events)
                self.assertEqual(events.count('fw4'), 2, events)
                if fault == 'fw-nft-stale':
                    self.assertIn('nft-failed:rollback', events)
                    self.assertEqual((run / 'reload.state').read_text(), 'installing')
                    self.assertEqual((run / '.reload.pending/fw4_input.nft').read_text(), 'OLD FIREWALL')
                else:
                    self.assertFalse((run / '.reload.pending').exists())
                    self.assertIn('OLD FIREWALL', (root / 'fw.live').read_text())
            if fault == 'fw-restore-copy':
                self.assertEqual(events.count('fw4'), 1, events)
                self.assertEqual(result.returncode, 3, events)
                self.assertEqual((run / 'reload.state').read_text(), 'installing')
                self.assertEqual((run / '.reload.pending/fw4_input.nft').read_text(), 'OLD FIREWALL')
                self.assertFalse((run / 'fw4_input.nft').exists())
                self.assertFalse(any(e.startswith('ubus:') for e in events), events)
                return
            if fault.startswith('restore-'):
                self.assertEqual(result.returncode, 3)
                backups = list(run.glob('.reload.*'))
                self.assertEqual(len(backups), 1)
                self.assertEqual((backups[0] / 'dnsmasq.d/redirect-dns.conf').read_text(), 'OLD DNS')
                self.assertFalse((dns / 'dnsmasq.d').exists())
                self.assertIn('restoration was incomplete', (run / 'log').read_text())
                return
            if fault == 'dns-false-success' and not switch_dns:
                self.assertEqual(events.count('dns-not-replaced'), 2, events)
                self.assertEqual((run / 'reload.state').read_text(), 'installing')
                self.assertIn('restoration was incomplete', (run / 'log').read_text())
                self.assertTrue((run / '.reload.pending/dnsmasq.paths').is_file())
            if fault and preexisting:
                uncertain = fault in ('fw-nft-stale', 'dns-false-success') or (
                    switch_dns and fault in ('dns', 'ubus', 'dns-wrong-config'))
                self.assertEqual(result.returncode, 3 if uncertain else 1, (fault, events))
                for path, text in old.items():
                    self.assertTrue(path.exists(), (fault, path, events))
                    self.assertEqual(path.read_text(), text, (fault, path, events))
                    if fault in ('runtime-init', 'cleanup', 'generate', 'generate-server', 'check'):
                        self.assertEqual(path.stat().st_ino, inodes[path], (fault, path))
                if fault not in ('ubus', 'retired-submit', 'retired-sibling-submit'):
                    self.assertFalse(any(e.startswith('ubus:') for e in events), events)
            elif fault:
                self.assertNotEqual(result.returncode, 0, (fault, events))
                self.assertFalse(any(run.glob('sing-box-*.json')))
                self.assertFalse(any(dns.glob('*')))
            else:
                self.assertEqual(result.returncode, 0, events)
                submitted = [e for e in events if e.startswith('ubus:')]
                self.assertEqual(len(submitted), 2 if cycle else 1)
                self.assertEqual(events.count('config-trigger'), 2 if cycle else 1)
                self.assertEqual(events.count('interface-trigger'), 0 if mode == 'disabled' else 1)
                if cycle:
                    self.assertEqual([e for e in events if e.endswith('-trigger')],
                                     ['config-trigger', 'config-trigger', 'system-trigger', 'dhcp-trigger', 'interface-trigger'])
                    self.assertNotIn('sing-box-', submitted[0])
                for suffix, enabled in [('c', mode in ('client', 'both')), ('s', mode in ('server', 'both'))]:
                    self.assertEqual((run / f'sing-box-{suffix}.json').exists(), enabled)
                    self.assertEqual(f'sing-box-{suffix}' in submitted[-1], enabled)
                if mode == 'disabled':
                    self.assertFalse(any(path.exists() for path in logs))
                if mode != 'disabled':
                    params = (root / 'params').read_text()
                    if mode != 'server':
                        for name in ['sing-box-c.json', 'geoip_cn.srs', 'geosite_cn.srs', 'dashboard.ver']:
                            self.assertIn(name, params)

    def test_preparation_retains_runtime(self):
        for fault in ['runtime-init', 'cleanup', 'generate', 'check', 'generate-server']:
            with self.subTest(fault=fault):
                self.run_case(fault, 'both')

    def test_application_retains_runtime(self):
        for fault in ['install', 'firewall-pre', 'fw4', 'dns-prepare', 'dns', 'ubus']:
            with self.subTest(fault=fault):
                self.run_case(fault, 'both')

    def test_fw4_success_cannot_mask_failed_nft_apply_or_rollback(self):
        for fault in ('fw-nft', 'fw-nft-stale', 'fw-restore-copy'):
            with self.subTest(fault=fault):
                self.run_case(fault)

    def test_success_and_disabled(self):
        for mode in ['client', 'server', 'both', 'disabled']:
            with self.subTest(mode=mode):
                self.run_case(mode=mode)

    def test_disable_cleanup_and_reenable_restore_interface_trigger(self):
        self.run_case(mode='client', cycle=True)

    def test_preexisting_logs_retained_on_success_and_failure(self):
        for fault in ['', 'generate', 'check', 'fw4', 'dns', 'ubus']:
            with self.subTest(fault=fault):
                # Logs are runtime state and must survive reload outcomes.
                self.run_case(fault, 'both')

    def test_failed_restore_retains_backup(self):
        for fault in ['restore-remove', 'restore-copy']:
            with self.subTest(fault=fault):
                self.run_case(fault, 'both')

    def test_transaction_state_validates_the_procd_reply_without_starting(self):
        replies = [('{}', 0, 10), ('{"homeproxy":{}}', 0, 11),
                   ('{"homeproxy":{"instances":{}}}', 0, 11),
                   ('{"homeproxy":{"instances":{"sing-box-c":{"running":false}}}}', 0, 12),
                   ('{"homeproxy":{"instances":{"sing-box-s":{"running":true}}}}', 0, 12),
                   ('{"homeproxy":{"instances":{"bad":{}}}}', 0, 3),
                   ('{"homeproxy":{"instances":{"bad":{"running":"false"}}}}', 0, 3),
                   ('{"homeproxy":{"instances":[]}}', 0, 3), ('{"unrelated":{}}', 0, 3),
                   ('{}{}', 0, 3), ('', 0, 3), ('{}', 4, 3), ('{}', 7, 3)]
        for body, transport, want in replies:
            with self.subTest(body=body, transport=transport), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                for name in ('lib/functions', 'usr/share/libubox', 'var/lock'):
                    (root / name).mkdir(parents=True)
                (root / 'lib/functions.sh').write_text('list_contains() { return 0; }\n')
                (root / 'lib/functions/service.sh').touch()
                (root / 'lib/functions/procd.sh').write_text(PROCD)
                (root / 'usr/share/libubox/jshn.sh').touch()
                script = root / 'homeproxy'
                script.write_text(INIT)
                ubus = root / 'ubus'
                ubus.write_text("#!/bin/sh\n[ \"$*\" = '-t 3 call service list {\"name\":\"homeproxy\"}' ] || exit 99\n"
                                'printf "%s\\n" "$REPLY"; exit "$TRANSPORT"\n')
                ubus.chmod(0o755)
                env = dict(os.environ, IPKG_INSTROOT=d, PATH=d + ':' + os.environ['PATH'],
                           REPLY=body, TRANSPORT=str(transport))
                result = subprocess.run(['busybox', 'ash', str(BASE / 'package/base-files/files/etc/rc.common'),
                                         str(script), 'transaction_state'], env=env, capture_output=True,
                                        text=True, timeout=5)
                self.assertEqual(result.returncode, want, (result.stdout, result.stderr))

    def test_cold_start_submission_failure_is_reported_and_restored(self):
        self.run_native_dispatch('ubus', preexisting=True)

    def test_native_reload_defines_all_exit_codes(self):
        for fault, status in [('config-load', 1), ('config-reload', 1), ('dhcp-load', 1), ('certs', 1),
                              ('', 0), ('recovery-cleanup', 2), ('ubus-lost', 3)]:
            # The cleanup failure refers to recovery deletion, not URLTest repair.
            with self.subTest(fault=fault, status=status):
                self.run_native_dispatch(fault, True, 'reload', status)

    def test_native_stop_checks_delete_and_restores_on_rejection(self):
        for action, fault, status in [('stop', '', 0), ('stop', 'delete-absent', 0), ('stop', 'config-load', 0),
                                      ('stop', 'dhcp-load', 1), ('stop', 'delete-rejected', 1),
                                      ('restart', '', 0),
                                      ('restart', 'delete-rejected', 1), ('stop', 'delete-lost', 3),
                                      ('stop', 'delete-unknown', 3)]:
            with self.subTest(action=action, fault=fault):
                self.run_native_dispatch(fault, True, action, status)

    def test_cold_start_from_empty_runtime_succeeds(self):
        self.run_native_dispatch('', preexisting=False)

    def test_cold_start_preparation_failure_leaves_runtime_empty(self):
        self.run_native_dispatch('generate', preexisting=False)

    def test_disabled_cleanup_does_not_require_startup_initialization(self):
        for fault in ['runtime-init', 'cleanup']:
            with self.subTest(fault=fault):
                self.run_case(fault, 'disabled', expect_disabled_cleanup=True)

    def test_disabled_submission_failure_restores_previous_runtime(self):
        for fault in ['ubus', 'fw4', 'dns']:
            with self.subTest(fault=fault):
                self.run_case(fault, 'disabled')

    def test_path_switch_moves_only_managed_files_and_rolls_back_both_paths(self):
        for fault in ('', 'generate', 'dns', 'ubus', 'dns-false-success', 'dns-wrong-config'):
            with self.subTest(fault=fault):
                self.run_case(fault, switch_dns=True)

    def test_dhcp_event_order_reconverges_once_and_leaves_unchanged_dns_alone(self):
        for order in ('first', 'last'):
            for changed in (True, False):
                with self.subTest(order=order, changed=changed):
                    self.run_case(switch_dns=changed, no_dns_change=not changed, dhcp_order=order)

    def test_false_success_cannot_confirm_rollback_in_same_confdir(self):
        self.run_case('dns-false-success')

    def test_unchanged_dns_leaves_inodes_and_skips_restart(self):
        self.run_case(no_dns_change=True)

    def test_upgrade_removes_proven_legacy_include_before_recording_new_path(self):
        self.run_case(switch_dns=True, legacy_dns=True)

    def test_retired_dnsmasq_instance_cleanup_requires_runtime_absence(self):
        for retirement in ('retired-deleted', 'retired-disabled', 'retired-empty-service', 'retired-dhcp-sibling'):
            with self.subTest(retirement=retirement):
                self.run_case(retirement, mode='disabled', expect_disabled_cleanup=True)
        for fault in ('retired-live', 'retired-launcher', 'retired-orphan',
                      'retired-ubus', 'retired-submit', 'retired-sibling-shared',
                      'retired-sibling-unknown', 'retired-sibling-changed', 'retired-sibling-submit'):
            with self.subTest(fault=fault):
                self.run_case(fault, mode='disabled')

    def test_disabled_dns_failure(self):
        self.run_case('dns', 'disabled')


if __name__ == '__main__':
    unittest.main()
