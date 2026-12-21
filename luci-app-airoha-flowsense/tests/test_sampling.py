"""Execute backend functions with isolated producers; never read device PPE or write UCI."""
import os
import json
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'root/usr/libexec/rpcd/luci.airoha_flowsense').read_text()
FUNCTIONS = SOURCE[SOURCE.index('json_number()'):SOURCE.index('case "$1:$2" in')]

class SamplingTest(unittest.TestCase):
    def run_shell(self, script, args=()):
        with tempfile.TemporaryDirectory() as td:
            env = dict(os.environ, TMPDIR=td)
            # Guard before creation: even a broken redirect must not touch /tmp.
            guard = '''mktemp() {
 case "$2" in "$TMPDIR"/*) command mktemp "$@";;
 *) printf 'unsafe temporary path: %s\\n' "$2" >&2; return 1;; esac
}
'''
            script = script.replace('/tmp/flowsense-committed', td + '/flowsense-committed')
            common = (ROOT / 'root/usr/libexec/flowsense-common.sh').read_text()
            result = subprocess.run(['busybox', 'ash', '-c', guard + common + '\n' + script, 'test', *args],
                                    text=True, capture_output=True, env=env, check=True)
            self.assertEqual(result.stderr, '')
            self.assertEqual(list(pathlib.Path(td).iterdir()), [])
            return result.stdout

    def test_decimal_json_and_bounds(self):
        for value in ['1..2', '.', '01', '00.2', '-1', 'NaN', '1e2', '60000.1', '1\n2', '']:
            result = self.run_shell(FUNCTIONS + '\njson_decimal "$1"', [value])
            self.assertIsNone(json.loads(result), value)
        for value in ['0', '0.0', '1.25', '60000']:
            self.assertEqual(json.loads(self.run_shell(FUNCTIONS + '\njson_decimal "$1"', [value])), float(value))
        self.assertIsNone(json.loads(self.run_shell(FUNCTIONS + '\njson_decimal 100.1 100')))

    def test_published_fields_are_printed_without_per_field_subshells(self):
        self.assertNotRegex(SOURCE, r'\$\(\s*json_(?:decimal|number)\b',
                            'jitter fields must be emitted in place, not captured')
        self.assertNotIn('awk', FUNCTIONS[FUNCTIONS.index('json_decimal()'):FUNCTIONS.index('interface_read()')],
                         'published decimals must not spawn awk')

    def test_default_probe_avoids_external_validation(self):
        script = '''
awk() { echo awk >&2; }
fs_target 223.5.5.5 && printf valid
'''
        self.assertEqual(self.run_shell(script), 'valid')
        for target in ('223.5.5.500', '223.05.5.5', '-bad', 'a..b', 'a' * 64):
            self.assertEqual(self.run_shell('fs_target "$1" || printf invalid', [target]), 'invalid')
        self.assertEqual(self.run_shell('fs_target example.com && printf valid'), 'valid')

    def test_overview_contract(self):
        script = FUNCTIONS + """
uci() { printf '1'; }
fs_target() { return 0; }
get_jitter() { printf null; }
get_interfaces() { printf '[]'; }
get_overview
"""
        result = json.loads(self.run_shell(script))
        self.assertIn('interfaces', result)
        self.assertNotIn('ppe', result)
        self.assertNotIn('get_ppe', SOURCE)
        self.assertNotIn('getPpeEntries', SOURCE)

if __name__ == '__main__':
    unittest.main()
