// SPDX-License-Identifier: GPL-2.0-or-later
// Load the production view with LuCI's dependency parser and native DOM helpers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/view/easymesh.js'), 'utf8');
const resources = process.env.LUCI_RESOURCE_DIR;
const fixture = {
  ok: true, bridge: true, stp: true, ports: ['lan1'], radios: [
    { id: 'radio0', band: '5g', aps: [] },
    { id: 'radio1', band: '2g', aps: [{ ssid: '<img src=x>', id: 'ap1' }] }
  ]
};
async function boot(readonly, fail = false) {
  const j = new JSDOM('<html><body><div id="maincontent"><div id="view"></div></div></body></html>',
    { url: 'http://localhost/cgi-bin/luci/admin/network/easymesh', runScripts: 'outside-only' });
  const w = j.window, doc = w.document, calls = [];
  const read = name => fs.readFileSync(path.join(resources, name + '.js'), 'utf8');
  w.eval(read('cbi')); w.TR = {};
  w.eval(read('luci').replace('window.LuCI = LuCI;', 'window.LuCI = LuCI;window.mods=classes;window.env=env;'));
  const L = w.L = Object.create(w.LuCI.prototype), m = w.mods;
  w.E = m.dom.create.bind(m.dom);
  Object.assign(w.env, { base_url: '/luci-static/resources', nodespec: { satisfied: true, readonly },
    resource: '/luci-static/resources', scriptname: '/cgi-bin/luci', requestpath: ['admin','network','easymesh'] });
  L.loaded = true;
  let status = structuredClone(fixture), callback;
  m.request.get = async url => ({ ok: true, url, status: 200, text: () => url.endsWith('/view/easymesh.js') ? source : read(path.basename(url, '.js')) });
  m.poll.add = fn => { callback = fn; };
  m.poll.remove = fn => { if (callback === fn) callback = null; };
  m.rpc = { declare: spec => async (...args) => {
    calls.push(spec.method);
    if (fail) throw Error('offline');
    if (spec.method === 'status') return w.JSON.parse(JSON.stringify(status));
    if (spec.method === 'preview') return {ok:true, revision:'reviewed', plan: {role:args[0], selected:fixture.radios, ssid:'Home'}};
    if (spec.method === 'apply') assert.equal(args.at(-1), 'reviewed');
    if (spec.method === 'apply') status = {...status, pending:true, remaining:160,
      plan: {role:'agent', policy:'auto', ssid:'Home', selected:fixture.radios}, state:{ready:false}};
    return {ok:true};
  } };
  m.ui = { showModal: (title, nodes) => doc.body.append(w.E('div', w.JSON.parse('{"id":"modal"}'), nodes)),
    hideModal: () => doc.querySelector('#modal')?.remove(), addNotification: () => {} };
  await L.require('view.easymesh');
  await new Promise(resolve => setImmediate(resolve));
  return { j, w, doc, calls, status, poll: () => callback?.(), hasPoll: () => !!callback };
}
(async () => {
  for (const readonly of [true, false]) {
    const h = await boot(readonly), q = s => h.doc.querySelector(s);
    assert.ok(q('#em-root'));
    assert.equal(q('img'), null);
    if (readonly) assert.equal(q('#em-preview'), null);
    else {
      const role = q('#em-role'); role.value = 'agent'; role.dispatchEvent(new h.w.Event('change'));
      q('#em-ssid').value = 'Home'; q('#em-key').value = 'a trial password';
      h.status.ports.push('lan2');
      await h.poll();
      assert.equal(q('#em-ssid').value, 'Home');
      assert.equal(q('#em-role').value, 'agent');
      assert.equal(q('#em-key').value, 'a trial password');
      assert.equal(q('#em-port').options.length, 2);
      const second = q('#em-second');
      second.value = 'radio1'; second.dispatchEvent(new h.w.Event('change'));
      assert.ok(q('#em-preview').disabled);
      assert.equal(q('#em-take').closest('label')?.htmlFor, 'em-take');
      q('label[for=em-take]').click();
      assert.ok(!q('#em-preview').disabled);
      q('#em-preview').click(); q('#em-preview').click();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h.calls.filter(x => x === 'preview').length, 1);
      assert.ok(q('#em-apply'));
      assert.ok(!q('#modal').textContent.includes('a trial password'));
      q('#em-apply').click();
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(q('#em-confirm').disabled);
      assert.ok(q('#em-rollback'));
      assert.equal(q('#em-key'), null);
    }
    q('#em-root').remove(); await h.poll(); assert.equal(h.hasPoll(), false);
    h.j.window.close();
  }
  const empty = await boot(false);
  empty.status.radios = [];
  await empty.poll();
  assert.equal(empty.doc.querySelector('#em-key'), null);
  assert.equal(empty.doc.querySelector('#em-preview'), null);
  assert.match(empty.doc.querySelector('#em-root').textContent, /Select an enabled radio/);
  empty.j.window.close();
  const h = await boot(false, true);
  assert.ok(h.doc.querySelector('#em-retry'));
  assert.equal(h.doc.querySelector('#em-preview'), null);
  h.j.window.close();
  console.log('LuCI loader, permissions, pending state, single flight, offline and teardown passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
