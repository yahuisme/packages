"""Native ucode download reader with a private curl stdout/exit fixture."""
import json
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest

from client_generator_fixture import SCRIPTS


def run_download(pipe, checks=''):
    source = (SCRIPTS / 'homeproxy.uc').read_text()
    source = source[source.index('export function shellQuote'):source.index('/* Utilities end */')]
    source = source.replace('export function ', 'function ')
    call = "\nprint(sprintf('%J', { body: wGET('https://subscription.example/fixture') }));"
    result = subprocess.run(['ucode', '-e', pipe + source + call + checks],
                            capture_output=True, text=True, check=True, timeout=15)
    return json.loads(result.stdout)['body']


class SubscriptionDownloads(unittest.TestCase):
    def test_download_uses_one_literal_subscription_url(self):
        pipe = """
function popen(command) {
    assert(index(command, '--globoff ') >= 0);
    return null;
}
"""
        self.assertIsNone(run_download(pipe))

    def test_retry_keeps_only_the_successful_response(self):
        body = 'trojan://fixture@proxy.example:443#New'
        prefix = 'trojan://fixture@stale.example:443#Partial\n'
        for attempts, expected, count in [
            ([(0, body)], body, 1),
            ([(18, prefix), (0, body)], body, 2),
            ([(28, prefix)] * 4, None, 4),
            ([(63, prefix), (0, body)], None, 1),
            ([(0, '\x00binary')], None, 1),
            ([(0, 'x' * (4 * 1024 * 1024 + 1))], None, 1),
        ]:
            with self.subTest(expected=expected, count=count), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                counter = root / 'calls'
                responses = []
                for idx, (status, data) in enumerate(attempts):
                    response = root / str(idx)
                    response.write_text(data)
                    responses.append((status, str(response)))
                curl = root / 'curl'
                # Model curl's documented stdout contract: built-in retries
                # append each partial response to the same pipe. No sockets.
                curl.write_text('#!/usr/bin/env python3\n' + f'''
import sys
from pathlib import Path
counter = Path({str(counter)!r})
responses = {responses!r}
index = int(counter.read_text()) if counter.exists() else 0
while index < len(responses):
    status, response = responses[index]
    index += 1
    counter.write_text(str(index))
    sys.stdout.buffer.write(Path(response).read_bytes())
    if not status or '--retry' not in sys.argv:
        sys.exit(status)
sys.exit(28)
''')
                curl.chmod(0o700)
                pipe = "import { popen as native_popen } from 'fs';\n" + (
                    "function popen(command) { return native_popen(replace(command, '/usr/bin/curl', %s)); }\n"
                    % json.dumps(shlex.quote(str(curl))))
                self.assertEqual(run_download(pipe), expected)
                self.assertEqual(int(counter.read_text()), count)

    def test_pipe_read_error_discards_prefix_even_when_curl_exits_zero(self):
        for recovery, expected in ((True, 'complete response'), (False, None)):
            with self.subTest(recovery=recovery):
                pipe = 'const recover = ' + json.dumps(recovery) + r''';
let tries = 0, closes = 0;
function sleep(ms) { assert(ms === 1000); }
function popen(command) {
    tries++;
    let reads = 0;
    const healthy = recover && tries > 1;
    return {
        read: (size) => ++reads === 1 ? (healthy ? 'complete response' : 'unread tail') : (healthy ? '' : null),
        close: () => { closes++; return 0; }
    };
}
'''
                checks = '\nassert(tries === (recover ? 2 : 4) && closes === tries);'
                self.assertEqual(run_download(pipe, checks), expected)
