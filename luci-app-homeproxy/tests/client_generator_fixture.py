"""Complete production generator in real ucode; private UCI/ubus/platform fixtures.

Does not start a proxy or touch host configuration. Only platform modules, paths
and validate_data are adapted; route/DNS/outbound generation is unmodified.
"""
import copy
import json
import os
import re
from pathlib import Path
import shlex
import subprocess
import tempfile
from typing import Any

APP = Path(__file__).resolve().parents[1]
SCRIPTS = APP / 'root/etc/homeproxy/scripts'


def probe_config_body():
    """Run the RPC config builder without allocating ports or starting a core."""
    rpc = (APP / 'root/usr/share/rpcd/ucode/luci.homeproxy').read_text()
    builder = rpc[rpc.index('const buildProbeRuntime'):rpc.index('const launchProbeRuntime')]
    body = re.search(r'const config\s*=\s*\{.*?(?=return\s*\{\s*session_dir\s*,)', builder, re.S)
    if not body:
        raise AssertionError('Missing latency config builder or runtime metadata')
    return body.group()


class ClientGenerator:
    def __enter__(self):
        self.temp = tempfile.TemporaryDirectory(prefix='homeproxy-generator-')
        self.root = Path(self.temp.name)
        self.hp = self.root / 'homeproxy'
        self.run = self.root / 'run'
        for path in (self.hp / 'diversion', self.hp / 'resources', self.run):
            path.mkdir(parents=True, exist_ok=True)
        resources = Path(os.environ.get('HOMEPROXY_TEST_RESOURCES', APP / 'root/etc/homeproxy/resources'))
        for name in ('geoip_cn.srs', 'geosite_cn.srs'):
            (self.hp / 'resources' / name).write_bytes((resources / name).read_bytes())
        validator = self.root / 'validate'
        validator.write_text('''#!/usr/bin/python3
import ipaddress, sys
kind, value = sys.argv[1:]
try:
    if kind == 'ip6addr':
        assert ipaddress.ip_address(value).version == 6
    elif kind == 'ip4addr':
        assert ipaddress.ip_address(value).version == 4
    elif kind == 'hostname':
        import re
        assert re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?', value)
    elif kind == 'port':
        assert 0 < int(value) < 65536
    else:
        raise ValueError('Unexpected validation type: ' + kind)
except (ValueError, AssertionError):
    sys.exit(1)
''')
        validator.chmod(0o755)
        helper = (SCRIPTS / 'homeproxy.uc').read_text()
        helper = helper.replace("'/etc/homeproxy'", json.dumps(str(self.hp)))
        helper = helper.replace("'/var/run/homeproxy'", json.dumps(str(self.run)))
        helper = helper.replace('/sbin/validate_data', shlex.quote(str(validator)))
        helper = helper.replace("from 'luci.http'", 'from ' + json.dumps(str(self.root / 'luci/http.uc')))
        (self.root / 'homeproxy.uc').write_text(helper)
        # The cases use DNS URLs without query parameters; fail on unexpected use.
        (self.root / 'luci').mkdir()
        (self.root / 'luci/http.uc').write_text(
            "export function urldecode_params(v) { die('Unexpected query decoder use'); };\n")
        self.sections: dict[str, dict[str, Any]] = {
            'config': {'.type': 'homeproxy', 'main_node': 'node1',
                       'routing_mode': 'bypass_mainland_china', 'ipv6_support': '0',
                       'dns_server': 'tcp://1.1.1.1', 'china_dns_server': 'udp://223.5.5.5'},
            'control': {'.type': 'control'},
            'infra': {'.type': 'infra', 'clash_api_port': '9090', 'udp_timeout': '300'},
            'node1': {'.type': 'node', 'type': 'socks', 'address': '192.0.2.10',
                      'port': '1080', 'label': 'Fixture node'},
        }
        return self

    def __exit__(self, *args):
        self.temp.cleanup()

    def generate(self, sections=None, domains=None, system_config=None, ubus_data=None, with_clash_api=True,
                 forbid_node_scan=False):
        configs = {'homeproxy': copy.deepcopy(self.sections if sections is None else sections),
                   'system': copy.deepcopy(system_config or {})}
        for data in configs.values():
            for name, section in data.items():
                section['.name'] = name
        (self.root / 'ubus.uc').write_text('const data = ' + json.dumps(
            ubus_data if ubus_data is not None else {'interface': []}) + ''';
export function connect() {
    return { call: function(object, method) {
        if (object !== 'network.interface' || method !== 'dump')
            die('Unexpected ubus call');
        return data;
    } };
};
''')
        for path in (self.hp / 'diversion').glob('*.txt'):
            path.unlink()
        for name, text in (domains or {}).items():
            (self.hp / 'diversion' / (name + '.txt')).write_text(text)
        (self.root / 'uci.uc').write_text('const configs = ' + json.dumps(configs) + ''';
export function cursor() { return {
    load: function(c) { return c in configs; },
    get: function(c, s, o) { return o ? configs[c]?.[s]?.[o] : configs[c]?.[s]?.['.type']; },
    get_all: function(c, s) { return configs[c]?.[s]; },
    foreach: function(c, t, cb) {
        if (t === 'node' && getenv('HP_FORBID_NODE_SCAN') === '1') die('Unexpected full node scan');
        for (let name, value in (configs[c] || {})) if (value['.type'] === t) cb(value);
    }
}; };
''')
        script = self.root / 'generate.uc'
        source = (SCRIPTS / 'generate_client.uc').read_text()
        # Native .so modules can precede -L source paths in prebuilt runtimes.
        # Bind only platform fixtures explicitly; keep fs and digest native.
        for module in ('ubus', 'uci', 'homeproxy'):
            source = source.replace("from '" + module + "'",
                                    'from ' + json.dumps(str(self.root / (module + '.uc'))))
        script.write_text(source)
        proc = subprocess.run(['ucode', '-L', str(self.root), '-L',
                               os.environ.get('UCODE_LIB_DIR', '/opt/test-tools/ucode/build'),
                               str(script)], capture_output=True, text=True, timeout=15,
                              env=dict(os.environ, HOMEPROXY_WITH_CLASH_API=str(int(with_clash_api)),
                                       HP_FORBID_NODE_SCAN=str(int(forbid_node_scan))))
        if proc.returncode:
            raise AssertionError(proc.stderr)
        if proc.stderr:
            raise AssertionError('Unexpected generator warning: ' + proc.stderr)
        config = json.loads((self.run / 'sing-box-c.json.new').read_text())
        binary = os.environ.get('SING_BOX_CHECK')
        if binary:
            subprocess.run([binary, 'check', '-c', str(self.run / 'sing-box-c.json.new')],
                           capture_output=True, text=True, check=True, timeout=15)
        return config
