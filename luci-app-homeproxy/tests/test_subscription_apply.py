"""Real subscription main/exit -> native ash reload, private platform boundaries.

UCI/download are fixtures (not router libuci); runtime assertions reuse the
production init/rc.common/procd regression. No host init or daemon is invoked.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import test_reload as runtime
import test_subscription_reconcile as reconcile
from test_subscription_parsing import BASE


class SubscriptionApply(unittest.TestCase):
    def run_subscription(self, root, command, *, changed=True, commit=True,
                         running=True, payload=reconcile.GOOD,
                         env=None, trace_log=False):
        """Reuse the real-parser/main fixture, replacing only its apply stub."""
        production = (BASE / 'update_subscriptions.uc').read_text()
        helper = production[production.index('function service_command'):production.index('function publish_subscription_changes')]
        # This fixture stubs commit and the parent lock. Execute the helper
        # in BusyBox ash with a harmless inherited descriptor in their place.
        helper = helper.replace("['/bin/sh',", "['busybox', 'ash',")
        helper = helper.replace('function reload_service(lock_fd) {',
                                'function reload_service(lock_fd) {\n if (!service_running) return 0;')
        real_run = subprocess.run
        captured = []

        def run(args, **kwargs):
            if args[0] != 'ucode':
                return real_run(args, **kwargs)
            source = Path(args[-1]).read_text()
            if trace_log:
                # Exercise the real logger and exit path. Trace native append handles
                # around downloads and the inherited-descriptor service handoff.
                logger = production[production.index('\n', production.index('system(`mkdir')):production.index('function log_missing_quic')]
                source = source.replace('function flush_log() {}', '')
                source = source.replace("function log_error(...args){warn(sprintf('%J',args));}", '')
                source = source.replace('function log(...args) {}', "import * as fs from 'fs';\nconst RUN_DIR=" + json.dumps(str(root)) + r''';
function getTime(){return 'TIME';}
function open(path, mode){
    warn('OPEN\n');
    const fd=fs.open(path, mode);
    if(!fd) return null;
    return {write:(text)=>fd.write(text),close:function(){warn('CLOSE\n');return fd.close();}};
}
''' + logger)
            else:
                source = source.replace('function log(...args) {}', "function log(...args) { warn(join(' ', args) + '\\n'); }")
            source = source.replace('function reload_service(){return 0;}\n', '')
            source = source.replace('function commit_subscription_changes()',
                                    helper + 'function commit_subscription_changes()', 1)
            source = 'const service_running=' + json.dumps(running) + ';\n' + source
            source = source.replace('changes:()=>({changed:true})', 'changes:()=>(' + ('{changed:true}' if changed else '{}') + ')')
            source = source.replace('commits++;return true;', "commits++;warn('COMMIT\\n');return " + json.dumps(commit) + ';')
            # Keep the production catch/exit path; print fixture state only when
            # the updater actually reaches normal completion.
            source = source[:source.index('main(); print(')] + production[production.index('if (!isEmpty(subscription_urls))'):]
            source = source.replace("const ubus = connect();\n\t\tsing_features = ubus?.call('luci.homeproxy', 'singbox_get_features', {});", '')
            source = source.replace('/etc/init.d/homeproxy', command)
            script = root / 'subscription.uc'
            script.write_text(source)
            result = real_run(args[:-1] + [str(script)], env=env, capture_output=True, text=True)
            captured.append(result)
            # Reconcile's wrapper only decodes JSON; our caller checks real status.
            return subprocess.CompletedProcess(args, 0, '{}', '')

        with patch.object(reconcile.subprocess, 'run', run):
            reconcile.SubscriptionReconcile().run_main(payload)
        return captured[0]

    def test_bounded_log_batches_before_reload_and_on_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            command = root / 'service'
            log = root / 'homeproxy.log'
            log.write_text('previous\n')
            command.write_text(f'''#!/bin/sh
cp '{log}' '{root / 'before'}'
printf 'cleared\\n' > '{log}'
''')
            command.chmod(0o700)
            nodes = [dict(remarks=f'node{i}', server=f'n{i}.example', server_port=443,
                          method='aes-128-gcm', password='fixture') for i in range(512)]
            result = self.run_subscription(root, str(command), payload=json.dumps(nodes), trace_log=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            before = (root / 'before').read_text().splitlines()
            self.assertEqual(before[0], 'previous')
            self.assertEqual(before[-512:], [f'TIME [SUBSCRIBE] Adding node: node{i}.' for i in range(512)])
            self.assertEqual(log.read_text().splitlines(), ['cleared', 'TIME [SUBSCRIBE] 512 added, 0 updated, 2 removed.',
                                                           'TIME [SUBSCRIBE] Successfully updated subscriptions.'])
            trace, after = result.stderr.split('COMMIT\n')
            opens = trace.count('OPEN\n')
            self.assertEqual(trace, 'OPEN\nCLOSE\n' * opens)
            self.assertEqual(after.count('OPEN\n'), after.count('CLOSE\n'))
            self.assertGreater(opens, 1)
            self.assertLessEqual(opens, 16)

    def test_logging_failure_does_not_abort_and_fatal_error_flushes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / 'homeproxy.log'
            log.mkdir()
            result = self.run_subscription(root, 'true', trace_log=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('COMMIT', result.stderr)
            log.rmdir()
            result = self.run_subscription(root, 'true', commit=False, trace_log=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn('[FATAL ERROR]', log.read_text())
            self.assertIn('failed to commit subscription changes', log.read_text())

    def test_subscription_failure_retains_runtime(self):
        real_run = subprocess.run
        for fault in ['runtime-init', 'cleanup', 'generate', 'generate-server', 'check',
                      'install', 'firewall-pre', 'fw4', 'dns-prepare', 'dns', 'ubus', '']:
            with self.subTest(fault=fault):
                def run(args, **kwargs):
                    if args[:2] != ['busybox', 'ash']:
                        return real_run(args, **kwargs)
                    script = Path(args[2])
                    root = script.parent
                    code = script.read_text()
                    code = code.replace('reload\nexit $?\n', runtime.fn(runtime.RC, 'start', '\t') +
                                        runtime.fn(runtime.RC, 'restart') + '"$1"\nexit $?\n')
                    script.write_text(code)
                    result = self.run_subscription(root, 'busybox ash ' + str(script), env=kwargs['env'])
                    self.assertIn('COMMIT\n', result.stderr)
                    if fault:
                        self.assertEqual(result.returncode, 1, result.stderr)
                        self.assertIn('Failed to reload HomeProxy', result.stderr)
                        self.assertNotIn('Successfully updated subscriptions.', result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn('Successfully updated subscriptions.', result.stderr)
                    return subprocess.CompletedProcess(args, result.returncode, result.stdout, '')
                with patch.object(runtime.subprocess, 'run', run):
                    # Checks byte equality, preparation inodes, client/server logs,
                    # no kill, return status, submission count and watched files.
                    runtime.Reload().run_case(fault, 'both')

    def test_rejected_responses_never_commit_or_reload(self):
        cases = [('invalid subscription', 'no valid node found'),
                 (reconcile.GOOD + reconcile.BAD, 'incomplete response contains unmatched nodes')]
        for payload, message in cases:
            with self.subTest(message=message), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                command = root / 'service'
                command.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "' + str(root / 'calls') + '"\n')
                command.chmod(0o755)
                result = self.run_subscription(root, str(command), payload=payload)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertNotIn('COMMIT\n', result.stderr)
                self.assertNotIn('Successfully updated subscriptions.', result.stderr)
                self.assertIn(message, result.stderr)
                self.assertFalse((root / 'calls').exists())

    def test_commit_noop_and_stopped_contract(self):
        cases = [
            # changed, commit result, running, commit/apply/exit
            (True, True, True, True, True, 0),
            (True, False, True, True, False, 1),
            (False, True, True, False, False, 0),
            (True, True, False, True, False, 0),
        ]
        for changed, commit, running, want_commit, want_apply, status in cases:
            with self.subTest(case=(changed, commit, running)), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                command = root / 'service'
                command.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "' + str(root / 'calls') + '"\n')
                command.chmod(0o755)
                result = self.run_subscription(root, str(command), changed=changed, commit=commit,
                                               running=running)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual('COMMIT\n' in result.stderr, want_commit)
                calls = (root / 'calls').read_text().splitlines() if (root / 'calls').exists() else []
                self.assertEqual(calls, ['reload'] if want_apply else [])
                if status:
                    self.assertNotIn('Successfully updated subscriptions.', result.stderr)


if __name__ == '__main__':
    unittest.main()
