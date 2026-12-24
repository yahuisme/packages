"""Execute runtime updater against local HTTP fixtures and real ucode hashing.
No proxy starts; the SRS decoder/init boundary is stubbed in this focused test.
"""
import hashlib
import http.server
import json
import os
import shutil
import shlex
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
import io
import zipfile

APP = Path(__file__).resolve().parents[2] / "luci-app-homeproxy"

class Versions(unittest.TestCase):
    def test_default_metadata_requests_limit_changed_files(self):
        script = (APP / 'root/etc/homeproxy/scripts/update_resources.sh').read_text()
        defaults = script[:script.index('set_result()')]
        values = subprocess.check_output(['busybox', 'ash', '-c', defaults +
            'printf "%s\\n" "$GEOIP_VERSION_URL" "$GEOSITE_VERSION_URL" "$DASHBOARD_VERSION_URL"'],
            env={'PATH': os.environ['PATH']}, text=True).splitlines()
        self.assertEqual(values, ['https://api.github.com/repos/SagerNet/' + repo + '/commits/' + branch + '?per_page=1'
                                  for repo, branch in [('sing-geoip', 'rule-set'), ('sing-geosite', 'rule-set-unstable'),
                                                       ('sing-box-dashboard', 'gh-pages')]])

    def test_update_migration_digest_failure_and_rollback(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            sha = 'a' * 40
            data = b'SRS\x01fixture'
            def digest(data):
                return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()
            blob = digest(data)
            metadata = {'sha': sha, 'commit': {'committer': {'date': '2024-02-03T04:05:06Z'}}}
            archive = io.BytesIO()
            with zipfile.ZipFile(archive, 'w') as z:
                z.writestr('dashboard/index.html', 'fixture dashboard')
            paths = []
            class Handler(http.server.BaseHTTPRequestHandler):
                def do_GET(self):
                    paths.append(self.path)
                    if self.path.endswith('/version'):
                        body = json.dumps(metadata).encode()
                    elif '/digest?' in self.path:
                        body = json.dumps({'sha': blob}).encode()
                    elif self.path.endswith('.srs'):
                        body = data
                    else:
                        body = archive.getvalue()
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(body)
                def log_message(self, format, *args):
                    pass
            server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                resources, dashboard = base/'resources', base/'dashboard'
                resources.mkdir(); dashboard.mkdir()
                diversion = base/'diversion'
                diversion.mkdir()
                for name in ['direct', 'proxy', 'orphan']:
                    (diversion/f'{name}.txt').write_text(name+'.example\n')
                (resources/'direct_list.txt').write_text('user.example\n')
                (resources/'diversion').mkdir()
                (resources/'diversion/orphan.txt').write_text('disabled-or-orphan.example\n')
                for kind in ['geoip', 'geosite']:
                    (resources/f'{kind}_cn.ver').write_text(sha+'\n')
                    (resources/f'{kind}_cn.srs').write_bytes(data)
                (dashboard/'dashboard.ver').write_text('20240203040506\n')
                (dashboard/'index.html').write_text('old')
                stub = base/'stub'
                stub.write_text('#!/bin/sh\nexit 0\n'); stub.chmod(0o755)
                init = base/'init'
                init.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$CALLS"\n[ "$1" != transaction_state ] || exit 12\n')
                init.chmod(0o755)
                calls = base/'calls'
                env = dict(os.environ, RESOURCES_DIR=str(resources), DASHBOARD_DIR=str(dashboard), RUN_DIR=str(base/'run'), SING_BOX=str(stub),
                           HOMEPROXY_INIT=str(init), CALLS=str(calls),
                           HOMEPROXY_SERVICE_LOCK=str(base/'procd_homeproxy.lock'))
                # Optional host-only module search path; firmware has ucode-mod-digest.
                if os.environ.get('UCODE_LIB_DIR'):
                    wrapper = base/'ucode'
                    runtime = shutil.which('ucode')
                    assert runtime is not None, 'ucode runtime is required'
                    wrapper.write_text('#!/bin/sh\nexec ' + shlex.quote(runtime) +
                                       ' -L "$UCODE_LIB_DIR" "$@"\n')
                    wrapper.chmod(0o755)
                    env['PATH'] = str(base)+':'+env['PATH']
                for kind in ['GEOIP', 'GEOSITE', 'DASHBOARD']:
                    env[kind+'_SOURCE'] = url+'/'+kind.lower()
                    env[kind+'_VERSION_URL'] = url+'/'+kind.lower()+'/version'
                    if kind!='DASHBOARD': env[kind+'_DIGEST_URL'] = url+'/'+kind.lower()+'/digest'
                def run(code):
                    result = subprocess.run(['busybox', 'ash', str(APP/'root/etc/homeproxy/scripts/update_resources.sh')], env=env, capture_output=True, text=True)
                    self.assertEqual(result.returncode, code, result.stderr)
                    for name in ['direct', 'proxy', 'orphan']:
                        self.assertEqual((diversion/f'{name}.txt').read_text(), name+'.example\n')
                    self.assertEqual((resources/'direct_list.txt').read_text(), 'user.example\n')
                    self.assertEqual((resources/'diversion/orphan.txt').read_text(), 'disabled-or-orphan.example\n')
                run(0)
                for p in [resources/'geoip_cn.ver', resources/'geosite_cn.ver']:
                    self.assertEqual(p.read_text(), '20240203040506 '+sha+'\n')
                self.assertEqual(paths, [f'/{kind}/{request}' for kind in ('geoip', 'geosite')
                                         for request in ('version', 'digest?ref='+sha)])
                before = {p.name: p.read_bytes() for p in resources.iterdir() if p.is_file()}
                self.assertEqual(before['geoip_cn.srs'], data)
                self.assertEqual(before['geosite_cn.srs'], data)
                run(3)
                self.assertEqual(calls.read_text().splitlines(), ['transaction_state'])
                calls.unlink()

                def assert_unchanged():
                    self.assertEqual({p.name: p.read_bytes() for p in resources.iterdir() if p.is_file()}, before)
                    self.assertEqual((dashboard/'dashboard.ver').read_text(), '20240203040506\n')
                    self.assertFalse(list(base.glob('resources.old.*')))

                commit = 'b'*40
                metadata['sha'] = commit
                changed = b'SRS\x01replacement'
                blob = digest(changed)
                expected_payloads = [f'/{kind}/{commit}/{kind}-cn.srs' for kind in ('geoip', 'geosite')]
                # The requested new blob really differs from installed bytes;
                # first serve the wrong bytes and require a download + rejection.
                paths.clear()
                run(1)
                self.assertEqual([p for p in paths if p.endswith('.srs')], expected_payloads)
                assert_unchanged()
                self.assertFalse(calls.exists())
                metadata['commit']['committer']['date'] = None
                paths.clear()
                run(1)
                self.assertFalse(any(p.endswith('.srs') for p in paths), paths)
                assert_unchanged()
                metadata['commit']['committer']['date'] = '2024-02-04T04:05:06Z'
                data = changed
                init.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$CALLS"\n[ "$1" != transaction_state ] || exit 12\n[ "$1" != reload ]\n')
                paths.clear()
                run(1)
                self.assertEqual([p for p in paths if p.endswith('.srs')], expected_payloads)
                self.assertEqual(calls.read_text().splitlines(), ['transaction_state', 'reload', 'reload'])
                assert_unchanged()
                init.write_text('#!/bin/sh\n[ "$1" != transaction_state ] || exit 12\n')
                # Every directory installation boundary rolls back both resources.
                mover = base/'mv'
                mover.write_text('#!/bin/sh\nif [ "${1:-}" != -f ]; then\n flock -n 1000 || exit 91\n if flock -n "$HOMEPROXY_SERVICE_LOCK" true; then exit 92; fi\n n=$(cat "$MV_COUNT" 2>/dev/null || printf 0)\n n=$((n + 1)); printf "%s" "$n" > "$MV_COUNT"\n [ "$n" != "$MV_FAIL_AT" ] || exit 1\nfi\nexec /bin/mv "$@"\n')
                mover.chmod(0o755)
                env['PATH'] = str(base)+':'+env['PATH']
                env['MV_COUNT'] = str(base/'mv-count')
                for failure in range(1, 3):
                    env['MV_FAIL_AT'] = str(failure)
                    (base/'mv-count').write_text('0')
                    run(1)
                    self.assertEqual(int((base/'mv-count').read_text()), failure if failure == 1 else 3)
                    assert_unchanged()
                mover.unlink()
                run(0)
                for kind in ('geoip', 'geosite'):
                    self.assertEqual((resources/f'{kind}_cn.srs').read_bytes(), changed)
                    self.assertEqual((resources/f'{kind}_cn.ver').read_text(), f'20240204040506 {commit}\n')
                run(3)
                self.assertFalse(any('/dashboard' in p for p in paths), paths)
                self.assertEqual((dashboard/'index.html').read_text(), 'old')
            finally:
                server.shutdown(); server.server_close(); thread.join()

if __name__ == '__main__':
    unittest.main()
