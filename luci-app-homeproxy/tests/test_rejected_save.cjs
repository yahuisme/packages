'use strict';
// Exercise real LuCI grid actions and Map.save with private RPC transport.
const assert = require('node:assert/strict');
const { pageBoot } = require('../../tests/helpers/test_page_lifecycle.cjs');
const { walk } = require('../../tests/homeproxy-editor-parity.cjs');

async function check(page, remove) {
 const node = page === 'node';
 const h = await pageBoot(page, {}, {values: {
  subscription: {auto_update: '0', user_agent: 'homeproxy'},
  config: {routing_port: 'common', ipv6_support: '1'},
  diversion: {direct_list: 'direct.example\n', proxy_list: 'proxy.example\n'},
  route_test: {'.type': 'domain_route', enabled: '1', label: 'Keep', node: 'n1', domain_list: 'keep.example\n'}
 }});
 try {
  const id = node ? 'n1' : 'route_test';
  const grid = walk(h.map).find(o => o.section?.sectiontype === (node ? 'node' : 'domain_route')).section;
  const { uci } = h.mods;
  const set = (sid, name, value) => {
   const option = h.map.lookupOption(name, sid)[0];
   option.getUIElement(sid).setValue(value);
   option.triggerValidation(sid);
   h.map.checkDepends();
  };
  const writes = () => h.calls.filter(c => c.obj === 'uci' && ['set', 'delete', 'add'].includes(c.method));
  uci.set('homeproxy', 'config', 'previous', 'preserve');
  if (node) {
   set('subscription', 'auto_update', '1');
   set('subscription', 'user_agent', 'discard me');
   set('subscription', 'auto_update_time', '99 * * * *');
  } else {
   set('config', 'ipv6_support', '0');
   set('config', 'routing_port', '');
   set('diversion', '_proxy_list', 'sub.direct.example');
  }
  await assert.rejects(remove ? grid.handleRemove(id) : h.map.save(null, true), node ? /invalid input/i : /conflicts/);
  assert.deepEqual(writes(), []);
  await h.map.reset();
  assert(h.root().querySelector(`tr[data-sid="${id}"]`), `Reset lost ${id} after rejected removal`);
  assert.equal(uci.get('homeproxy', 'config', 'previous'), 'preserve');
  assert.equal(uci.get('homeproxy', 'subscription', 'user_agent'), 'homeproxy');
  assert.equal(uci.get('homeproxy', 'subscription', 'auto_update'), '0');
  assert.equal(uci.get('homeproxy', 'config', 'routing_port'), 'common');
  assert.equal(uci.get('homeproxy', 'config', 'ipv6_support'), '1');
  const sid = node ? 'subscription' : 'config';
  const field = node ? 'user_agent' : 'routing_port';
  assert.equal(h.map.lookupOption(field, sid)[0].formvalue(sid), node ? 'homeproxy' : 'common');
  const next = node ? 'update_via_proxy' : 'dashboard_enabled';
  set(sid, next, '1');
  const save = h.map.save(null, true);
  await assert.rejects(grid.handleRemove(id), /Save already in progress/);
  await save;
  assert(writes().some(c => c.p.section === sid && c.p.values?.[next] === '1'));
  assert(writes().some(c => c.p.values?.previous === 'preserve'));
  assert(!writes().some(c => c.method === 'delete' && (c.p.section === id || c.p.options?.includes('routing_port'))));
  assert(!writes().some(c => c.p.values?.user_agent === 'discard me' || c.p.values?.main_node === 'nil'));
  const before = writes().length;
  await grid.handleRemove(id);
  assert(writes().slice(before).some(c => c.method === 'delete' && c.p.section === id && !c.p.options));
  if (node) assert(writes().slice(before).some(c => c.p.values?.main_node === 'nil'));
  console.log(`PASS ${page} rejected ${remove ? 'removal' : 'save'}, Reset, unrelated Save, valid Remove`);
 } finally { h.w.close(); }
}

(async () => {
 for (const page of ['node', 'client'])
  for (const remove of [true, false])
   await check(page, remove).catch(e => { console.error(page, {remove}, e); process.exitCode = 1; });
})();
