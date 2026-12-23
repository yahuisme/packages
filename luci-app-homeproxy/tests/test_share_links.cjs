const fs = require('fs'), path = require('path'), assert = require('assert/strict');
const src = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/view/homeproxy/node.js'), 'utf8');
const helper = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/homeproxy.js'), 'utf8');
// Compile only tracked repository helper source, never share-link input.
const passthrough = { extend: data => data };
const hp = new Function('baseclass', 'rpc', 'form', '_', helper)(passthrough, {declare: () => () => {}}, {DynamicList: passthrough}, s => s);
const parse = new Function('hp', '_', src.slice(src.indexOf('function normalizeHysteriaHoppingPort'), src.indexOf('const NODE_LATENCY_ROW_STATES')) + ';return parseShareLink;')(hp, s => s);
const features = {with_quic: true};
String.prototype.format = function(v) { return this.replace('%s', v); };
for (const rate of ['0', '-5', 'abc', '10.5', '2147483648', '10Mbps']) {
 for (const [up, down] of [[rate, 20], [10, rate]])
  assert.equal(parse(`hysteria://example.com:443?upmbps=${up}&downmbps=${down}`, features), null, rate);
}
for (const port of ['1', '443', '65535']) {
 const [range] = parse('hy2://secret@example.com:0?mport=' + port, features).hysteria_hopping_port;
 assert.equal(range, `${port}:${port}`);
 assert.equal(hp.validatePortRange('n1', range), true, 'an imported single port must be editable');
}
for (const range of ['0:0', '2:1', '65536:65536', ':', 'x:443']) {
 assert.notEqual(hp.validatePortRange('n1', range), true);
 assert.equal(parse('hy2://secret@example.com:443?mport=443,' + range, features), null,
  'a malformed range must not enter UCI through manual import');
}
for (const [query, expected] of [ ['', null], ['&alpn=h3', ['h3']], ['&alpn=h3%2Chysteria', ['h3', 'hysteria']] ]) {
 const node = parse('hysteria://example.com:443?upmbps=10&downmbps=20' + query, features);
 assert.deepEqual(node.tls_alpn, expected, 'Hysteria ALPN uses the same list as the native editor');
}
for (const [tls, flags, expected] of [
 ['tls', {allowInsecure: ' YES ', insecure: false}, '1'],
 ['tls', {allowInsecure: 'false', insecure: true}, '0'],
 ['tls', {allowInsecure: 'invalid', insecure: 1}, '1'],
 ['tls', {}, '0'], ['', {allowInsecure: true}, '0']
]) {
 const vmess = {v: '2', add: 'example.com', port: 443, id: '11111111-1111-4111-8111-111111111111',
  aid: 0, net: 'tcp', tls, ...flags};
 const node = parse('vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64'), features);
 assert.equal(node.tls_insecure, expected);
 assert.equal(node.port, '443');
 assert.equal(node.vmess_alterid, '0');
}
for (const id of [undefined, null, '', '  ', false, ['11111111-1111-4111-8111-111111111111']]) {
 const vmess = {v: '2', add: 'example.com', port: 443, id, net: 'tcp'};
 assert.equal(parse('vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64'), features), null);
}
for (const scheme of ['tuic', 'vless'])
 assert.equal(parse(`${scheme}://example.com:443`, features), null);
for (const [port, expected] of [[0, null], [false, null], [true, null], ['0', null],
 [65536, null], [1.5, null], [['443'], null], ['443x', null], [1, '1'], ['65535', '65535']]) {
 const vmess = {v: '2', add: 'example.com', port, id: '11111111-1111-4111-8111-111111111111',
  aid: 0, net: 'tcp'};
 const node = parse('vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64'), features);
 assert.equal(node ? node.port : null, expected, JSON.stringify(port));
}
for (const [type, key, accepted] of [ ['none', '', true], ['none', 'configured-key', false],
 ['aes-128-gcm', '', false] ]) {
 const vmess = {v: '2', add: 'example.com', port: 443, id: '11111111-1111-4111-8111-111111111111',
  aid: 0, net: 'quic', type, path: key};
 const link = 'vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64');
 assert.equal(parse(link, features)?.transport ?? null, accepted ? 'quic' : null,
  'QUIC with legacy transport encryption settings must not silently import without them');
}
assert.equal(parse('https://example.com:000', features), null);
assert.deepEqual(parse('hy2://secret@example.com:0?mport=1000-2000', features).hysteria_hopping_port, ['1000:2000']);
for (const scheme of ['tuic', 'vless']) {
 const link = `${scheme}://11111111-1111-4111-8111-111111111111@example.com:443?security=tls&alpn=h3%2Ctest%252F1`;
 assert.deepEqual(parse(link, features).tls_alpn, ['h3', 'test%2F1']);
}
for (const [path, expected, early] of [['/ws?ed=2048', '/ws', '2048'],
 ['/ws?ed=512&token=a%2Fb', '/ws?token=a%2Fb', '512'], ['/ws?ed=abc', '/ws?ed=abc', undefined]]) {
 const id = '11111111-1111-4111-8111-111111111111';
 const vmess = {v: '2', add: 'example.com', port: 443, id, net: 'ws', path};
 const endpoint = `@example.com:443?type=ws&path=${encodeURIComponent(path)}`;
 for (const link of ['trojan://secret' + endpoint, 'vless://' + id + endpoint,
                     'vmess://' + Buffer.from(JSON.stringify(vmess)).toString('base64')]) {
  const node = parse(link, features);
  assert.equal(node.ws_path, expected);
  assert.equal(node.websocket_early_data, early);
  assert.equal(node.websocket_early_data_header, early && 'Sec-WebSocket-Protocol');
 }
}
for (const scheme of ['https', 'hy2', 'hysteria2']) {
  for (const port of ['', ':80', ':443', ':8443']) {
    const n = parse(`${scheme}://secret@example.com${port}/#test`, features);
    assert.equal(n.port, port.slice(1) || '443');
    assert.equal(n.label, 'test');
  }
}
for (const [credentials, accepted] of [['none:', true], ['aes-128-gcm:', false], ['aes-128-gcm:p:a', true]]) {
 const link = 'ss://' + Buffer.from(credentials).toString('base64') + '@example.com:443';
 assert.equal(!!parse(link, features), accepted, credentials);
}
for (const [plugin, expected, options] of [
 ['simple-obfs', 'obfs-local', 'obfs=http;obfs-host=cdn.example'],
 ['obfs-local', 'obfs-local', 'obfs=tls;obfs-host=cdn.example'],
 ['v2ray-plugin', 'v2ray-plugin', 'mode=websocket;host=cdn.example']
]) {
 const link = 'ss://aes-128-gcm:fixture@example.com:443/?plugin=' + encodeURIComponent(`${plugin};${options}`);
 const n = parse(link, features);
 assert.equal(n.shadowsocks_plugin, expected, plugin);
 assert.equal(n.shadowsocks_plugin_opts, options, 'preserve all plugin arguments');
}
for (const [scheme, version] of [['socks4a', '4a'], ['socks4', '4'], ['socks5', '5'], ['SOCKS4a', '4a'], ['SOCKS4', '4'], ['SOCKS5', '5']]) {
 const n = parse(`${scheme}://user:pass@example.com:1080`, features);
 assert.equal(n.socks_version, version);
 assert.equal(n.username, 'user');
 assert.equal(n.password, 'pass');
}
for (const scheme of ['trojan','vless']) {
 const credential = scheme === 'trojan' ? 'p%40ss' : '11111111-1111-4111-8111-111111111111';
 for (const transport of ['ws','httpupgrade']) {
  const n = parse(`${scheme}://${credential}@example.com:443?type=${transport}&path=%2Ffoo%252Fbar%25`, features);
  assert.equal(n[transport === 'ws' ? 'ws_path' : 'http_path'], '/foo%2Fbar%');
  if(scheme === 'trojan') assert.equal(n.password,'p@ss');
 }
}
for (const scheme of ['trojan', 'vless']) {
 const ech = 'AP+A'; // Binary bytes must not be interpreted as UTF-8 text.
 const credential = scheme === 'trojan' ? 'secret' : '11111111-1111-4111-8111-111111111111';
 const n = parse(`${scheme}://${credential}@example.com:443?security=tls&ech=${encodeURIComponent(ech)}`, features);
 assert.equal(n.tls_ech, '1');
 assert.deepEqual(n.tls_ech_config, ['-----BEGIN ECH CONFIGS-----', ech, '-----END ECH CONFIGS-----']);
}
for (const scheme of ['trojan', 'vless']) {
 const credential = scheme === 'trojan' ? 'secret' : '11111111-1111-4111-8111-111111111111';
 for (const server of ['udp://resolver.example:5353', 'https://resolver.example/dns-query?token=a%2Fb']) {
  for (const value of [server, encodeURIComponent(server)]) {
   const n = parse(`${scheme}://${credential}@example.com:443?security=tls&ech=${value}`, features);
   assert.equal(n.tls_ech_query_server, value === server ? decodeURIComponent(server) : server, 'nested URL must survive the scheme split and decode exactly once');
  }
 }
}
console.log('PASS: share-link ports, labels, encoded passwords, single-decode paths and binary/query ECH');
