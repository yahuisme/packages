"""Complete upgrade migration with private native ucode/libuci and filesystem.

Requires the checksum-pinned OpenWrt runtime from the repository test setup.
No host UCI, defaults, services, compiler or network is used.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

APP = Path(__file__).resolve().parents[1]
SCRIPTS = APP / 'root/etc/homeproxy/scripts'


class Migration(unittest.TestCase):
    def migrate(self, original, fault='', lists=None):
        with tempfile.TemporaryDirectory(prefix='hp-migrate-') as directory:
            root = Path(directory)
            for part in ('config', 'saved', 'hp', 'hp/resources'):
                (root / part).mkdir()
            for path, content in (lists or {}).items():
                target = root / 'hp' / path
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(content)
            config = root / 'config/homeproxy'
            config.write_text(original)
            source = (SCRIPTS / 'migrate_config.uc').read_text().replace(
                "'/etc/config'", repr(str(config.parent))).replace(
                "'/etc/homeproxy/scripts/config-files.uc'", repr(str(SCRIPTS / 'config-files.uc')))
            source = source.replace("import { cursor } from 'uci';", "import { cursor as native_cursor } from 'uci';")
            # Substitute the cursor location and inject faults only at the I/O
            # boundaries. Migration checks, native libuci and commit remain real.
            source = source.replace('unlink, writefile }', 'unlink, writefile as native_writefile }')
            source = source.replace("import { HP_DIR, domainListPath, isEmpty, normalizeDomainList } from 'homeproxy';", '')
            helper = (SCRIPTS / 'homeproxy.uc').read_text()
            helper = helper[helper.index('export function isEmpty'):helper.index('export function splitDomainList')].replace('export function', 'function')
            preamble = 'const HP_DIR=' + json.dumps(str(root / 'hp')) + ';\n' + helper
            preamble += '''
let commits = 0;
function writefile(path, content) {
 if (ARGV[2] === 'write-short' || ARGV[2] === 'buffered-short') {
  const written = native_writefile(path, substr(content, 0, 4));
  return ARGV[2] === 'write-short' ? written : length(content);
 }
 return native_writefile(path, content);
}
function cursor(dir) {
 const native = native_cursor(dir, ARGV[1]);
 return {
  load: (...args) => ARGV[2] === 'load' ? null : native.load(...args),
  get: (...args) => native.get(...args),
  foreach: (...args) => native.foreach(...args),
  commit: (...args) => {
   commits++;
   return ARGV[2] === 'commit' ? null : ARGV[2] === 'commit-no-write' ? true : native.commit(...args);
  },
  set: (...args) => ARGV[2] === 'set' || (ARGV[2] === 'migrated-set' && args[2] === 'hysteria_stream_receive_window') ? null : native.set(...args),
  delete: (...args) => ARGV[2] === 'delete' ? null : native.delete(...args)
 };
}
'''
            # Keep imports before declarations for both supported ucode runtimes.
            split = source.index('function loadPackage')
            source = source[:split] + preamble + source[split:]
            source += "\nprint(sprintf('%J', { commits }));\n"
            script = root / 'migration.uc'
            script.write_text(source)
            result = subprocess.run(['ucode', '-L', os.environ['UCODE_LIB_DIR'], str(script),
                                     str(root / 'config'), str(root / 'saved'), fault],
                                    capture_output=True, text=True, timeout=10)
            if lists is not None:
                files = {str(path.relative_to(root / 'hp')): path.read_bytes()
                         for path in (root / 'hp').rglob('*') if path.is_file()}
                return result, config.read_text(), files
            return result, config.read_text()

    def test_list_merge_keeps_both_inputs_until_staging_matches(self):
        old, new = 'resources/direct_list.txt', 'diversion/direct.txt'
        lists = {old: b'Old.Example\r\nshared.example\r\n', new: b'new.example\nshared.example\n'}
        for fault in ('write-short', 'buffered-short', ''):
            with self.subTest(fault=fault):
                result, config, files = self.migrate(self.legacy(), fault, lists)
                if fault:
                    self.assertNotEqual(result.returncode, 0, 'partial staging must not replace either list')
                    self.assertIn('failed to merge domain lists', result.stderr)
                    self.assertEqual(config, self.legacy())
                    self.assertEqual(files, lists)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(files, {new: b'new.example\nshared.example\nold.example\n'})

    @staticmethod
    def legacy():
        return """config homeproxy 'infra'
 option common_port '22,53,80,143,443,465,587,853,873,993,995,5222,8080,8443,9418'
config homeproxy 'config'
 option routing_mode 'global'
config homeproxy 'routing'
 option tcpip_stack 'system'
config homeproxy 'control'
config homeproxy 'subscription'
config homeproxy 'server'
config node 'legacy'
 option type 'hysteria'
 option hysteria_recv_window_conn '4096'
"""

    def test_ports_follow_package_without_overwriting_overrides(self):
        stock = '22,53,80,143,443,465,587,853,873,993,995,5222,8080,8443,9418'
        for value in (stock, '20,21,22,25,53,80,110,119,123,143,389,443,465,514,563,587,636,853,873,989,990,993,995,1194,1883,3306,3389,5222,5432,5671,5672,5900,6379,6443,6514,8080,8443,8883,9418', '80,17443'):
            with self.subTest(value=value):
                result, after = self.migrate(self.legacy().replace(stock, value))
                self.assertEqual(result.returncode, 0, result.stderr)
                if value == '80,17443':
                    self.assertIn("option common_port '80,17443'", after)
                else:
                    self.assertNotIn('option common_port', after)
                result, repeated = self.migrate(after)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(after, repeated)

    def test_failed_set_preserves_committed_legacy_options(self):
        for fault in ('set', 'migrated-set'):
            with self.subTest(fault=fault):
                result, after = self.migrate(self.legacy(), fault)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertEqual(after, self.legacy())

    def test_failed_delete_preserves_committed_legacy_options(self):
        result, after = self.migrate(self.legacy(), 'delete')
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertEqual(after, self.legacy())

    def test_commit_failure_or_false_success_is_not_accepted(self):
        for fault, diagnostic in [('commit', 'failed to commit'),
                                  ('commit-no-write', 'failed to verify')]:
            with self.subTest(fault=fault):
                result, after = self.migrate(self.legacy(), fault)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertIn(diagnostic, result.stderr)
                self.assertEqual(after, self.legacy())

    def test_failed_load_never_creates_replacement_config(self):
        result, after = self.migrate(self.legacy(), 'load')
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertEqual(after, self.legacy())

    def test_success_moves_options_and_repeat_is_noop(self):
        result, after = self.migrate(self.legacy())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['commits'], 1)
        self.assertIn("option tcpip_stack 'system'", after)
        self.assertIn("option hysteria_stream_receive_window '4096'", after)
        self.assertNotIn('hysteria_recv_window_conn', after)
        result, repeated = self.migrate(after)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['commits'], 0)
        self.assertEqual(repeated, after)


if __name__ == '__main__':
    unittest.main()
