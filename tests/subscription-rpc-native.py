"""Native OpenWrt ash/rpcd/file/ubus regression in a private chroot+net/PID namespace.

Run explicitly as root with OPENWRT_ROOTFS pointing at the checksum-verified
rootfs.tar.gz from .github/scripts/setup-test-tools.py. No compilation/network.
Only the subscription downloader is a held local command fixture.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class SubscriptionRPC(unittest.TestCase):
    def test_native_start_busy_and_completion(self):
        archive = Path(os.environ['OPENWRT_ROOTFS'])
        self.assertEqual(os.geteuid(), 0, 'private chroot requires root')
        with tempfile.TemporaryDirectory(prefix='hp-rpc-') as directory:
            root = Path(directory)
            with tarfile.open(archive) as tar:
                tar.extractall(root, filter='fully_trusted')
            for directory in ['dev', 'tmp', 'var/run/ubus', 'etc/homeproxy/scripts']:
                (root / directory).mkdir(parents=True, exist_ok=True)
            for name, minor in [('null', 3), ('random', 8), ('urandom', 9)]:
                os.mknod(root / ('dev/' + name), 0o20666, os.makedev(1, minor))
            for plugin in (root / 'usr/lib/rpcd').glob('*.so'):
                if plugin.name != 'file.so':
                    plugin.unlink()
            script = root / 'etc/homeproxy/scripts/update_subscriptions.sh'
            script.write_bytes((ROOT / 'luci-app-homeproxy/root/etc/homeproxy/scripts/update_subscriptions.sh').read_bytes())
            script.chmod(0o755)
            downloader = root / 'usr/bin/ucode'
            downloader.rename(root / 'usr/bin/ucode.real')
            downloader.write_text('#!/bin/sh\n[ "$1" != -l ] || exec /usr/bin/ucode.real "$@"\nprintf x >> /tmp/executions\nwhile [ ! -f /tmp/release ]; do sleep 1; done\nexit "$(cat /tmp/release)"\n')
            downloader.chmod(0o755)
            (root / 'probe.sh').write_text(r'''#!/bin/sh
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
mkdir -p /var/run/ubus
ubusd -s /var/run/ubus/ubus.sock &
us=$!
sleep 1
rpcd -s /var/run/ubus/ubus.sock &
rp=$!
trap 'kill "$rp" "$us"; wait' EXIT
sleep 1
call() {
 params="\"$1\""
 [ "$#" -lt 2 ] || params="$params,\"$2\""
 ubus -t 3 call file exec "{\"command\":\"/etc/homeproxy/scripts/update_subscriptions.sh\",\"params\":[$params]}" > /tmp/reply
 rc=$?
 printf '%s\n' "$rc" >> /tmp/rpc-codes
 cat /tmp/reply >> /tmp/responses
 [ "$rc" = 0 ]
}
job() { jsonfilter -i /tmp/reply -e '@.stdout' | jsonfilter -e '@.job'; }
assert_started() {
 value="$(job)"
 [ "${#value}" = 32 ] || { printf 'Expected started job ID; got ' >&2; cat /tmp/reply >&2; exit 1; }
}
call --status || exit 1
old=''
for status in 7 3 0; do
 rm -f /tmp/release
 call --start || exit 1
 assert_started
 id="$value"
 [ -z "$old" ] || call --status "$old" || exit 1
 call --status || exit 1
 call --start || exit 1
 call --status "$id" || exit 1
 printf '%s\n' "$status" > /tmp/release
 for i in 1 2 3 4; do
  probe="$(ubus -t 3 call file exec "{\"command\":\"/etc/homeproxy/scripts/update_subscriptions.sh\",\"params\":[\"--status\",\"$id\"]}")" || exit 1
  [ "$(printf '%s' "$probe" | jsonfilter -e '@.stdout' | jsonfilter -e '@.state')" = running ] || break
  sleep 1
 done
 # A subsequent synchronous invocation must not replace the manual result.
 if [ "$status" = 7 ]; then
  printf '0\n' > /tmp/release
  /etc/homeproxy/scripts/update_subscriptions.sh || exit 1
 fi
 call --status "$id" || exit 1
 [ -z "$old" ] || call --status "$old" || exit 1
 old="$id"
done
''')
            host_net = os.readlink('/proc/self/ns/net')
            result = subprocess.run(['unshare', '--net', '--pid', '--fork', '--kill-child', 'sh', '-ec',
                                     '''test "$(readlink /proc/self/ns/net)" != "$1"
                                        test "$(ip -o link show | cut -d: -f2 | tr -d ' ')" = lo
                                        ip link set lo up
                                        exec chroot "$2" /bin/sh /probe.sh''',
                                     'namespace-check', host_net, str(root)],
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, '')
            decoder = json.JSONDecoder()
            raw = (root / 'tmp/responses').read_text()
            replies = []
            while raw.strip():
                reply, end = decoder.raw_decode(raw.lstrip())
                self.assertEqual(reply['code'], 0, reply)
                replies.append(json.loads(reply['stdout']))
                raw = raw.lstrip()[end:]
            self.assertEqual(replies.pop(0), {'state': 'idle'})
            old = None
            for code in (7, 3, 0):
                started = replies.pop(0)
                self.assertEqual(started['state'], 'started')
                job_id = started['job']
                self.assertTrue(re.fullmatch('[a-f0-9]{32}', job_id))
                if old:
                    self.assertNotEqual(old, job_id)
                    self.assertEqual(replies.pop(0), {'state': 'unknown', 'job': old})
                self.assertEqual(replies.pop(0), {'state': 'running'})
                self.assertEqual(replies.pop(0), {'state': 'busy'})
                self.assertEqual(replies.pop(0), {'state': 'running', 'job': job_id})
                self.assertEqual(replies.pop(0), {'state': 'done', 'job': job_id, 'code': code})
                if old:
                    self.assertEqual(replies.pop(0), {'state': 'unknown', 'job': old})
                old = job_id
            self.assertEqual(replies, [])
            self.assertEqual((root / 'tmp/executions').read_text(), 'xxxx')
            self.assertEqual((root / 'tmp/rpc-codes').read_text().splitlines(), ['0'] * 20)


if __name__ == '__main__':
    unittest.main()
