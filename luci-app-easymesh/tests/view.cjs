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
async function boot(readonly, fail = false, nativePoll = false) {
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
  let status = structuredClone(fixture), callback, requests = [];
  m.request.get = async url => ({ ok: true, url, status: 200, text: () => url.endsWith('/view/easymesh.js') ? source : read(path.basename(url, '.js')) });
  const frames = [];
  w.requestAnimationFrame = fn => frames.push(fn);
  if (nativePoll) m.poll.start(); // Empty, initialized queue: add() ticks synchronously.
  else {
    m.poll.add = fn => { callback = fn; };
    m.poll.remove = fn => { if (callback === fn) callback = null; };
  }
  const native = { changes:{}, applied:[], writes:[], refuse:false, offline:fail };
  m.uci = { callSet: async (pkg, section, values) => {
    if (native.refuse) throw Error('denied');
    native.writes.push([pkg,section,values]);
    native.changes[pkg] = Object.entries(values).map(([k,v])=>['set',section,k,v]);
    if (native.list && pkg==='network') native.changes.network=[['remove',section,'ipaddr'],['list-add',section,'ipaddr',values.ipaddr[0]]];
    if (native.race) native.changes.system = [['set','system','hostname','other']];
  } };
  m.rpc = { declare: spec => async (...args) => {
    if (spec.object==='uci' && spec.method==='get') {
      if (native.noaccess) throw Error('no network access');
      if (args[1]==='cfg123') return {values:{'.type':'device',type:'bridge',name:native.moved?'br-other':'br-lan',
        stp: (native.partial || !native.writes.length) ? '0' : '1'}};
      const values = Object.fromEntries((native.changes[args[0]] || []).map(c => [c[2],c[3]]));
      if (args[0]==='network' && (native.list || native.cidr)) {
        const address = values.ipaddr || '192.168.1.1/24';
        return {values:{'.type':'interface',device:'br-lan',proto:'static',ipaddr:native.list?[address]:address}};
      }
      if (native.partial) delete values.ra;
      if (native.wrongType) values['.type']='device';
      return {values:{...args[0]==='network'?{'.type':'interface',device:'br-lan',proto:'static',ipaddr:'192.168.1.1',netmask:'255.255.255.0'}:{'.type':'dhcp',interface:'lan'},...values}};
    }
    if (spec.object==='uci' && spec.method==='changes') return {changes:native.changes};
    calls.push(spec.method);
    if (spec.method === 'topology') return {ok:true, nodes:native.nodes};
    requests.push(Object.fromEntries((spec.params || []).map((k,i) => [k,args[i]])));
    if (native.offline) throw Error('offline');
    if (spec.method === 'status') {
      const snapshot = w.JSON.parse(JSON.stringify(status));
      if (native.holdStatus) await native.holdStatus;
      return snapshot;
    }
    if (spec.method === 'preview' && native.wait) await native.wait;
    if (spec.method === 'apply' && native.rejectApply) return {ok:false,error:'changed'};
    if (spec.method === 'preview') {
      const selected = [args[3],args[4],args[15]].filter(Boolean).map(id => status.radios.find(r => r.id === id));
      return {ok:true, revision:'reviewed', plan: {role:args[0], selected, ssid:'Home', policy:args[1],port:args[2], networks:selected.map((r,i)=>i?'Home-24':'Home')}};
    }
    if (spec.method === 'apply') assert.equal(args.at(-1), 'reviewed');
    if (spec.method === 'apply') status = {...status, pending:true, remaining:160, transaction:'trial-a',
      plan: {role:'agent', policy:'auto', ssid:'Home', selected:fixture.radios}, state:{ready:false}};
    return {ok:true};
  } };
  m.ui = { showModal: (title, nodes) => {
    doc.querySelector('#modal')?.remove();
    const dialog = w.E('div', w.JSON.parse('{"id":"modal"}'), nodes);
    doc.body.append(dialog);
    return dialog;
  },
    hideModal: () => { doc.querySelector('#modal').hidden = true; }, addNotification: () => {} };
  m.ui.changes = { renderChangeIndicator: v => { native.indicator = v; },
    apply: checked => native.applied.push(checked), init: async () => {} };
  await L.require('view.easymesh');
  await new Promise(resolve => setImmediate(resolve));
  frames.splice(0).forEach(fn => fn());
  await new Promise(resolve => setImmediate(resolve));
  return { j, w, doc, native, calls, requests, get status() { return status; }, poll: () => callback?.(), hasPoll: () => !!callback };
}
(async () => {
  {
    const h = await boot(false), el = id => h.doc.querySelector('#em-' + id);
    h.status.radios.push({id:'radio6',band:'6g',aps:[]});
    await h.poll();
    assert.ok(el('band-6g').checked);
    el('advanced').open = true;
    assert.ok(el('radio').querySelector('[value=radio1]').disabled, 'primary must belong to a selected band');
    el('band-2g').click();
    assert.ok(!el('radio').querySelector('[value=radio1]').disabled);
    el('mode').value = 'split';
    el('mode').dispatchEvent(new h.w.Event('change', {bubbles:true}));
    const oldKey = el('key3');
    oldKey.value = 'two-password';
    oldKey.dispatchEvent(new h.w.Event('input', {bubbles:true}));
    h.status.ports.push('lan2');
    await h.poll();
    assert.equal(el('key3').value, 'two-password');
    assert.equal(oldKey.value, '', 'discard passwords in detached forms');
    h.j.window.close();
  }
  const mounted = await boot(false, false, true);
  try {
    const poll = mounted.w.mods.poll;
    assert.deepEqual(mounted.calls, ['status']);
    assert.ok(poll.active(), 'status poll survives the first synchronous tick');
    mounted.status.ports.push('lan2');
    for (let i = 0; i < 5; i++) poll.step();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(mounted.calls, ['status', 'status']);
    assert.equal(mounted.doc.querySelector('#em-port').options.length, 3);
    mounted.doc.querySelector('#em-root').remove();
    for (let i = 0; i < 5; i++) poll.step();
    assert.ok(!poll.active());
  } finally { mounted.j.window.close(); }
  const retry = await boot(false, true, true);
  try {
    assert.deepEqual(retry.calls, ['status', 'status'], 'retry a failed load at mount');
    assert.ok(retry.doc.querySelector('#em-retry'));
    retry.native.offline = false;
    for (let i = 0; i < 5; i++) retry.w.mods.poll.step();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(retry.doc.querySelector('#em-preview'));
    assert.equal(retry.doc.querySelector('#em-retry'), null);
  } finally { retry.j.window.close(); }
  for (const readonly of [true, false]) {
    const h = await boot(readonly), q = s => h.doc.querySelector(s);
    assert.ok(q('#em-root'));
    assert.equal(q('img'), null);
    if (readonly) {
      assert.equal(q('#em-preview'), null);
      Object.assign(h.status,{pending:true,remaining:45,plan:{role:'controller',selected:[{band:'5g'}],networks:['Main']},state:{ready:false}});
      await h.poll();
      assert.equal(q('#em-trial progress').value,45);
      assert.ok(!q('#em-trial button'));
      assert.doesNotMatch(q('#em-trial').textContent,/before keeping/);
    }
    else {
      assert.equal(h.doc.querySelectorAll('#em-role input[type=radio]').length,2);
      assert.ok(q('#em-controller').checked);
      assert.ok(q('#em-mode').closest('[hidden]'), 'only one configuration method');
      assert.ok(q('#em-radio').closest('[hidden]') && q('#em-second').closest('[hidden]'));
      assert.ok(q('#em-next').hidden && q('#em-preview').disabled);
      q('label[for=em-agent]').click();
      q('#em-ssid').value = 'Home'; q('#em-key').value = 'a trial password';
      h.status.ports.push('lan2');
      await h.poll();
      assert.equal(q('#em-ssid').value, 'Home');
      assert.ok(q('#em-agent').checked);
      assert.equal(q('#em-key').value, 'a trial password');
      assert.deepEqual(Array.from(q('#em-port').options, o => o.value).filter(Boolean), ['lan1','lan2']);
      assert.ok(q('#em-band-5g').checked && q('#em-band-5g').disabled);
      assert.ok(!q('#em-band-2g').checked);
      assert.ok(!q('#em-advanced').contains(q('#em-band-2g')));
      q('#em-band-2g').click();
      assert.equal(q('#em-second').value,'radio1');
      assert.ok(!q('#em-band-5g').disabled);
      assert.equal(q('#em-mode').closest('[hidden]'),null);
      assert.equal(q('#em-mode').selectedOptions[0].textContent,'Use the same name and password');
      assert.equal(q('#em-mode option[value=split]').textContent,'Set names and passwords separately');
      assert.equal(q('#em-radio').closest('[hidden]'),null);
      assert.ok(q('#em-second').closest('[hidden]'));
      assert.ok(q('#em-preview').disabled);
      assert.equal(q('#em-take').closest('label')?.htmlFor, 'em-take');
      q('label[for=em-take]').click();
      assert.ok(!q('#em-preview').disabled);
      q('#em-preview').click(); q('#em-preview').click();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h.calls.filter(x => x === 'preview').length, 1);
      assert.ok(q('#em-apply'));
      assert.match(q('#modal').textContent,/180 seconds.*attempt to restore/i);
      assert.match(q('#modal .em-review').textContent,/Agent.*Ethernet.*lan1.*5 GHz.*Primary.*Home.*2.4 GHz.*Home-24/i);
      assert.ok(!q('#modal').textContent.includes('a trial password'));
      q('#em-apply').click();
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(q('#em-confirm').disabled);
      assert.ok(q('#em-connection').contains(q('#em-confirm')) === false);
      q('#em-connection').open = true;
      const keep=q('#em-confirm'), progress=q('#em-trial progress');
      assert.equal(progress.max,180);
      assert.equal(progress.value,160);
      assert.match(q('#em-trial').textContent,/main router/i);
      h.status.remaining--; await h.poll();
      assert.equal(keep,q('#em-confirm'));
      assert.equal(progress.value,159);
      assert.match(q('#em-countdown').textContent,/159 seconds left to confirm/);
      assert.ok(q('#em-connection').open);
      assert.ok(q('#em-rollback'));
      assert.equal(h.doc.querySelectorAll('#em-overview > div').length,4);
      Object.assign(h.status.state,{link:'wireless',signal:-57,associated:true,ready:true});
      h.status.plan.station='wlan0-sta'; await h.poll();
      assert.match(q('#em-overview').textContent,/Wireless/);
      assert.match(q('#em-overview').textContent,/-57 dBm/);
      assert.ok(q('#em-connection').open);
      assert.equal(q('#em-confirm').disabled,false);
      const summary = q('#em-connection summary');
      summary.focus();
      h.status.state.signal = -61; await h.poll();
      assert.equal(q('#em-connection summary') === summary, true, 'signal update rebuilt the page');
      assert.equal(h.doc.activeElement === summary, true);
      assert.match(q('#em-overview').textContent,/-61 dBm/);
      h.status.state.signal=null;await h.poll();
      assert.equal(q('#em-signal').textContent,'—');
      assert.ok(!q('#em-signal').hasAttribute('data-bars'));
      h.native.offline=true; await h.poll();
      assert.equal(q('#em-overview'),null);
      assert.ok(q('#em-retry'));
      h.native.offline=false; await h.poll();
      q('#em-confirm').click(); await new Promise(resolve=>setImmediate(resolve));
      assert.equal(h.requests.find(r=>r.transaction)?.transaction,'trial-a');
      h.status.state.ready=false;
      Object.assign(h.status.state,{bridged:true,passing:false,link:'wired'}); await h.poll();
      assert.match(q('#em-connection').textContent,/forwarding/i);
      assert.doesNotMatch(q('#em-trial').textContent,/forwarding/i);
      assert.match(q('#em-trial').textContent,/cable/);
      assert.ok(q('#em-confirm').disabled);
      assert.equal(q('#em-key'), null);
      assert.ok(!q('#em-overview').textContent.includes('-57'));
      Object.assign(h.status.state,{link:'wireless',associated:true,four:false}); await h.poll();
      assert.doesNotMatch(q('#em-trial').textContent,/cable/);
      assert.match(q('#em-trial').textContent,/Wi-Fi connected/);
      assert.match(q('#em-connection').textContent,/Four-address/);
      Object.assign(h.status.state,{ready:true,passing:true,four:true});
      h.status.remaining=0; await h.poll();
      assert.equal(q('#em-confirm'),null);
      assert.equal(q('#em-trial progress'),null);
      assert.ok(q('#em-rollback'));
      const callsBefore=h.calls.length;
      q('#em-refresh').click();await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(h.calls.slice(callsBefore),['status']);
      assert.match(q('#em-trial').textContent,/ended/);
      for (const [issue, detail] of [['conflict', /pending changes/], ['changed', /outside EasyMesh/]]) {
        Object.assign(h.status, {blocked:true,issue}); await h.poll();
        assert.match(q('#em-trial').textContent,/ended/);
        assert.match(q('#em-trial').textContent,detail);
        assert.match(q('#em-overview').textContent,/Check recovery/);
        assert.equal(q('#em-confirm'),null);
        assert.ok(q('#em-refresh') && q('#em-rollback'));
      }
      Object.assign(h.status,{blocked:false,issue:'',pending:false,active:true}); await h.poll();
      assert.equal(q('#em-trial'),null);
      assert.ok(q('#em-connection').compareDocumentPosition(q('#em-disable')) & 4);
      q('#em-disable').click(); assert.ok(q('#em-stop'));
      assert.match(q('#modal').textContent,/Wi-Fi and prplMesh.*DHCP.*STP/);
      q('#em-cancel').click(); assert.ok(!h.calls.includes('disable'));
      h.status.plan.role='controller'; await h.poll();
      const gw = 'AB:00:00:00:00:01';
      h.native.nodes=[{kind:'GW',mac:gw,connected:true},
        {kind:'IRE',mac:'02:00:00:00:00:02',parent:gw.toLowerCase(),connected:true},
        {kind:'Client',mac:'02:00:00:00:00:03',parent:'02:00:00:00:00:04',connected:true},
        {kind:'Client',mac:'02:00:00:00:00:04',parent:gw,connected:false}];
      assert.ok(!h.calls.includes('topology'));
      assert.ok(q('#em-nodes').compareDocumentPosition(q('#em-disable')) & 4);
      assert.notEqual(q('#em-pair').closest('.cbi-section'),q('#em-disable').closest('.cbi-section'));
      assert.equal(q('#em-count').textContent,'');
      q('#em-nodes').click(); await new Promise(resolve=>setImmediate(resolve));
      assert.equal(h.doc.querySelectorAll('.em-device').length,4);
      assert.match(q('#em-count').textContent,/4/);
      assert.equal(h.doc.querySelectorAll('.em-path').length,1);
      const child=q('details.em-device.em-path');
      assert.match(child.querySelector('summary').textContent,/Agent/);
      assert.ok(!child.open && !child.querySelector('summary').textContent.includes(gw));
      child.querySelector('summary').click();
      assert.ok(child.open && child.textContent.toLowerCase().includes(gw.toLowerCase()));
      child.querySelector('summary').focus();
      h.status.state.ap = true;
      await h.poll();
      assert.equal(h.doc.activeElement,child.querySelector('summary'),'keyboard focus stays in the device list');
      assert.equal(h.calls.filter(x=>x==='topology').length,1);
      assert.equal(q('details.em-device.em-path'),child,'status changes keep the requested device list');
      assert.ok(child.open,'status changes keep the expanded device');
      assert.match(q('#em-count').textContent,/4/);
      h.status.transaction='another-mesh'; await h.poll();
      assert.equal(q('.em-device'),null,'a different mesh must not show devices from the old one');
      q('#em-nodes').click(); await new Promise(resolve=>setImmediate(resolve));
      assert.match(q('#em-count').textContent,/4/);
      h.native.nodes=null;
      q('#em-nodes').click();await new Promise(resolve=>setImmediate(resolve));
      assert.equal(q('#em-count').textContent,'');
      assert.equal(q('.em-device'),null);
    }
    q('#em-root').remove(); await h.poll(); assert.equal(h.hasPoll(), false);
    h.j.window.close();
  }
  {
    const tri = await boot(false), el = id => tri.doc.querySelector('#em-'+id);
    tri.status.radios.unshift({id:'radio6',band:'6g',aps:[]});
    tri.status.radios.forEach((r,i)=>{r.aps=[{id:'ap'+i,ssid:i===0?'Six':'Home'}];r.reusable=true;});
    await tri.poll();
    const pick = (id,v) => { el(id).value=v; el(id).dispatchEvent(new tri.w.Event('change',{bubbles:true})); };
    assert.equal(el('radio').value,'radio0');
    assert.ok(el('band-6g').checked);
    assert.match(el('setup').textContent,/6 GHz.*WPA3/);
    assert.match(el('summary').textContent,/Home.*Six/);
    pick('radio','radio6');assert.match(el('summary').textContent,/5 GHz.*2\.4 GHz.*6 GHz/);
    pick('radio','radio0');
    pick('mode','split');
    for (const [suffix,name] of [['','Five'],['2','Two'],['3','Six']]) {
      el('ssid'+suffix).value=name; el('key'+suffix).value=name+'-password';
    }
    const shown = () => Array.from(tri.doc.querySelectorAll('.em-credentials:not([hidden])'), box =>
      [box.getAttribute('aria-label'), box.querySelector('input').value]);
    const order = [['5 GHz','Five'],['2.4 GHz','Two'],['6 GHz','Six']];
    assert.deepEqual(shown(),order);
    pick('radio','radio6');
    assert.deepEqual(shown(),order);
    assert.deepEqual(['','2','3'].map(x=>el('ssid'+x).value),['Six','Two','Five']);
    el('agent').click();el('wireless').click();assert.match(el('guide').textContent,/6 GHz/);
    el('take').click();el('preview').click();await new Promise(r=>setImmediate(r));
    const request=tri.requests.at(-1);
    assert.deepEqual([request.radio,request.third,request.key3],['radio6','radio0','Five-password']);
    assert.match(el('apply').closest('#modal').textContent,/6 GHz.*WPA3/);
    el('cancel').click();
    tri.status.ports.push('lan2');await tri.poll();assert.equal(el('key3').value,'Five-password');
    assert.deepEqual(shown(),order);
    el('band-2g').click();assert.equal(el('key2').value,'Five-password');assert.equal(el('key3').value,'');
    el('band-6g').click();assert.equal(el('key').value,'Five-password');assert.equal(el('mode').value,'manual');
    el('band-6g').click();pick('mode','split');assert.equal(el('key2').value,'');
    tri.status.radios.shift();await tri.poll();assert.equal(el('band-6g'),null);
    tri.status.plan={role:'controller',selected:[{band:'6g'}],networks:['Six']};
    tri.status.state={ready:true};tri.status.active=true;await tri.poll();
    assert.ok(el('disable'));assert.equal(el('pair'),null);
    tri.j.window.close();
  }
  const same = await boot(false), find = s => same.doc.querySelector(s);
  same.status.radios.forEach((r, i) => { r.reusable = true; r.aps = [{id:'home'+i, ssid:'<ZHU>'}]; });
  await same.poll();
  assert.match(find('#em-root h2 + .cbi-map-descr')?.textContent || '', /Mesh network.*Wi-Fi coverage/);
  assert.equal(find('#em-summary').textContent.split('<ZHU>').length, 2);
  assert.match(find('#em-summary').textContent, /5 GHz.*2\.4 GHz/);
  assert.ok(!find('#em-summary zhu'));
  assert.equal(find('#em-roaming').getAttribute('role'), 'switch');
  same.status.channels = {radio0:{channel:149,width:'80'},radio1:{channel:11,width:'20'}};
  await same.poll();
  const metrics = () => [...same.doc.querySelectorAll('#em-summary .em-channel')].map(el=>el.textContent);
  assert.match(metrics().join(' '), /149.*80 MHz.*11.*20 MHz/);
  const focus = find('#em-mode');
  find('#em-take').click(); focus.focus();
  same.status.channels = {radio0:{channel:44,width:'40'}};
  await same.poll();
  assert.equal(same.doc.activeElement, focus);
  assert.ok(find('#em-take').checked);
  assert.match(metrics()[0], /44.*40 MHz/);
  assert.doesNotMatch(metrics().join(' '), /149|11|20 MHz/);
  assert.match(metrics()[1], /—/);
  find('#em-agent').click();
  assert.match(find('#em-summary').textContent, /main router/);
  find('#em-band-5g').click();
  assert.doesNotMatch(find('#em-summary').textContent, /5 GHz/);
  same.j.window.close();
  const local = await boot(false), get = s => local.doc.querySelector(s);
  local.status.radios.forEach((r, i) => { r.reusable = true; r.aps = [{id:'home'+i,ssid:i?'Devices':'Main'}]; });
  await local.poll();
  assert.equal(get('#em-mode').value, 'reuse');
  assert.ok(get('#em-policy').closest('[hidden]'));
  assert.match(get('.em-support').textContent, /additional router/i);
  assert.match(get('#em-root h2 + .cbi-map-descr').textContent, /Ethernet or Wi-Fi/);
  assert.doesNotMatch(get('#em-summary').textContent, /password/i);
  assert.ok(get('#em-summary').textContent.includes('Main') && get('#em-summary').textContent.includes('Devices'));
  assert.ok(!get('#em-advanced').open);
  assert.ok(get('#em-take').closest('.em-footer').contains(get('#em-preview')));
  assert.equal(get('#em-second').value, 'radio1');
  assert.ok(get('#em-key').closest('[hidden]'));
  assert.ok(get('#em-preview').disabled);
  const firstBand = get('#em-summary .em-band');
  get('#em-take').click();
  assert.equal(get('#em-summary .em-band'), firstBand, 'consent does not rebuild the network summary');
  get('#em-preview').click();
  await new Promise(resolve => setImmediate(resolve));
  const req = local.requests.at(-1);
  assert.ok(req.reuse && req.take && !req.key && !req.ssid && !req.key2);
  get('#em-cancel').click();
  assert.equal(get('#em-apply'), null, 'hidden LuCI dialog must release the preview callback');
  function change(id,value) { const el = get('#em-'+id); el.value=value; el.dispatchEvent(new local.w.Event('change')); }
  get('#em-agent').click();
  assert.ok(get('#em-wired').checked);
  assert.ok(get('.em-support').hidden);
  assert.match(get('#em-summary').textContent, /main router/);
  get('#em-wireless').click();
  assert.ok(get('#em-port').closest('[hidden]'));
  assert.match(get('#em-guide').textContent,/5 GHz/);
  get('#em-take').click(); get('#em-preview').click(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(local.requests.at(-1).policy,'wireless');
  assert.equal(local.requests.at(-1).port,'');
  get('#em-cancel').click();
  get('#em-wired').click();
  assert.equal(get('#em-port').value,'lan1');
  assert.ok(!get('#em-port').closest('[hidden]') || get('#em-root').textContent.includes('lan1'));
  assert.ok(!get('#em-take').checked);
  change('mode','split');
  assert.doesNotMatch(get('#em-summary').textContent, /password/i);
  const current = id=>get('#em-'+id).closest('.em-credentials').querySelector('.em-current').textContent;
  assert.ok(get('#em-summary').hidden);
  assert.match(current('ssid'), /Main/);
  assert.match(current('ssid2'), /Devices/);
  assert.equal(get('#em-key2').closest('[hidden]'),null);
  assert.equal(local.doc.querySelectorAll('#em-key-help').length,1);
  change('ssid','Main5'); change('key','first-pass');
  get('#em-ssid2').value='Main5'; get('#em-ssid2').dispatchEvent(new local.w.Event('input',{bubbles:true}));
  assert.equal(get('#em-ssid2').getAttribute('aria-invalid'),'true');
  assert.match(get('#em-ssid2-error').textContent,/different names/);
  change('ssid2','Other2'); change('key2','second-pass');
  get('#em-reveal').click(); get('#em-take').click();
  change('radio','radio1');
  assert.equal(get('#em-second').value,'radio0');
  assert.match(current('ssid'), /Devices/);
  assert.match(current('ssid2'), /Main/);
  assert.equal(get('#em-mode').value,'split');
  assert.equal(get('#em-key').type,'password');
  assert.ok(!get('#em-take').checked);
  local.status.ports.push('lan2'); await local.poll();
  get('#em-take').click(); get('#em-preview').click();
  await new Promise(resolve=>setImmediate(resolve));
  const swapped = local.requests.at(-1);
  assert.deepEqual([swapped.radio,swapped.ssid,swapped.key,swapped.second,swapped.ssid2,swapped.key2],
    ['radio1','Other2','second-pass','radio0','Main5','first-pass']);
  get('#em-cancel').click();
  change('radio','radio0');
  assert.equal(get('#em-key2').value,'second-pass');
  change('mode','unify');
  assert.ok(!get('#em-summary').hidden);
  assert.match(get('#em-summary').textContent,/Main.*Devices/);
  assert.match(get('.alert-message.warning').textContent,/Main/);
  change('mode','split');
  change('ssid','Five');change('key','abc12345');change('ssid2','Two');change('key2','abc54321');
  get('#em-take').click(); get('#em-band-5g').click();
  assert.equal(get('#em-radio').value,'radio1');
  assert.equal(get('#em-second').value,'');
  assert.equal(get('#em-mode').value,'manual');
  assert.equal(get('#em-mode').selectedOptions[0].textContent,'Enter a new name and password');
  assert.equal(get('#em-ssid').value,'Two');
  assert.equal(get('#em-key').value,'abc54321');
  assert.ok(!get('#em-take').checked && get('#em-band-2g').disabled);
  change('mode','reuse');
  assert.equal(get('#em-key2').value,'');
  get('#em-band-5g').click();
  change('radio','radio0');
  change('mode','split');
  change('ssid','Five'); change('key','first-pass');
  change('ssid2','Two'); change('key2','second-pass');
  local.status.radios.push({id:'radio2',band:'5g',aps:[],reusable:false});
  local.status.radios.shift();
  await local.poll();
  assert.equal(get('#em-radio').value,'radio1');
  assert.equal(get('#em-ssid').value,'Two', 'keep credentials on their original band');
  assert.equal(get('#em-key').value,'second-pass');
  assert.ok(!get('#em-take').checked);
  assert.equal(get('#em-mode').value,'manual');
  local.status.radios.shift();
  await local.poll();
  assert.equal(get('#em-radio').value,'radio2');
  assert.equal(get('#em-ssid').value,'', 'a replacement must not inherit the last radio’s draft');
  assert.equal(get('#em-key').value,'');
  assert.ok(get('#em-preview').disabled);
  local.status.radios.push({id:'radio1',band:'2g',aps:[]});
  await local.poll();
  get('#em-band-2g').click();
  change('ssid','Five'); change('key','first-pass');
  change('mode','split');
  change('ssid2','Guest'); change('key2','other-pass');
  local.status.radios = [{id:'radio3',band:'5g',aps:[]}];
  await local.poll();
  assert.equal(get('#em-ssid').value,'');
  assert.equal(get('#em-key').value,'');
  local.j.window.close();
  for (const replacement of [{id:'new',ssid:'Original'}, {id:'ap',ssid:'Other'}]) {
    const h = await boot(false), q = id => h.doc.querySelector('#em-'+id);
    h.status.radios[0].aps = [{id:'ap',ssid:'Original'}];
    await h.poll();
    q('ssid').value='Home'; q('key').value='test password';
    q('take').click();
    assert.ok(!q('preview').disabled);
    h.status.radios[0].aps = [replacement];
    q('preview').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.calls.filter(x => x==='preview').length,1);
    assert.equal(q('apply'),null);
    assert.ok(!q('take').checked && q('preview').disabled);
    assert.ok(q('setup').textContent.includes(replacement.ssid));
    assert.equal(q('ssid').value,'Home');
    q('take').click(); q('preview').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(q('apply'));
    h.j.window.close();
  }
  for (const scenario of ['ok','invalid','cancel','busy','race','denied','stale','active','partial','wrongType','noaccess','list','cidr','readonly']) {
    const h = await boot(scenario==='readonly'), q = s => h.doc.querySelector(s);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    Object.assign(h.status,{dhcp:true,prepare:'192.168.1.1'});
    await h.poll();
    if (scenario==='readonly') { assert.equal(q('#em-prepare'),null); h.j.window.close(); continue; }
    assert.ok(q('#em-prepare')?.closest('[hidden]'));
    assert.ok(!q('#em-setup').textContent.includes('radio0') || q('#em-advanced').textContent.includes('radio0'));
    q('#em-agent').click();
    assert.ok(!q('#em-prepare').closest('[hidden]'));
    assert.ok(q('#em-mode').closest('[hidden]'));
    assert.ok(q('#em-advanced').closest('[hidden]'));
    assert.ok(q('#em-preview').disabled);
    const ip=q('#em-address');
    for (const bad of ['','192.168.1.1','192.168.1.255','192.168.1.0','192.168.1.02','192.168.8.2']) {
      ip.value=bad; ip.dispatchEvent(new h.w.Event('input')); assert.ok(q('#em-prepare').disabled,bad);
    }
    if (scenario==='invalid') { h.j.window.close(); continue; }
    ip.value='192.168.1.2'; ip.dispatchEvent(new h.w.Event('input'));
    if (scenario==='ok') {
      h.status.ports.push('lan2'); await h.poll();
      assert.equal(q('#em-address').value,ip.value);
      assert.ok(!q('#em-prepare').disabled);
    }
    q('#em-prepare').click(); assert.ok(q('#modal').textContent.includes(ip.value));
    h.native.list = scenario==='list'; h.native.cidr = scenario==='cidr';
    if (scenario==='busy') h.native.changes.firewall=[['set','zone','name','custom']];
    if (scenario==='race') h.native.race=true;
    if (scenario==='partial') h.native.partial=true;
    if (scenario==='noaccess') h.native.noaccess=true;
    if (scenario==='wrongType') h.native.wrongType=true;
    if (scenario==='denied') h.native.refuse=true;
    if (scenario==='stale') h.status.prepare='192.168.1.8';
    if (scenario==='active') h.status.active=true;
    q(scenario==='cancel'?'#em-cancel':'#em-prepare-apply').click(); await flush(); await flush();
    assert.deepEqual(h.native.applied,['list','cidr','ok'].includes(scenario)?[true]:[],scenario);
    if (h.native.list || h.native.cidr) {
      assert.equal(h.native.indicator.network.at(-1)[3],ip.value+'/24');
      h.j.window.close();continue;
    }
    if (scenario==='ok') {
      assert.equal(h.native.indicator.network[0][3],ip.value);
      assert.deepEqual(Object.keys(h.native.indicator).sort(),['dhcp','network']);
      assert.equal(h.native.indicator.dhcp.length,5);
    } else if (!['race','partial'].includes(scenario)) assert.equal(h.native.writes.length,0,scenario);
    h.j.window.close();
  }
  for (const scenario of ['ok','cancel','race','partial','denied','pending','moved','stale','complex','active']) {
    const h=await boot(false), q=id=>h.doc.querySelector('#em-'+id);
    Object.assign(h.status,{stp:false,stpSection:'cfg123',prepared:true});
    if (scenario==='complex') delete h.status.stpSection;
    await h.poll();
    assert.ok(q('wired').checked);
    q('auto').click();
    assert.ok(q('preview').disabled);
    if (scenario==='complex') { assert.ok(q('protect').closest('[hidden]')); h.j.window.close(); continue; }
    assert.ok(!q('protect').closest('[hidden]'));
    assert.ok(q('ssid').closest('[hidden]'));
    q('protect').click(); assert.equal(h.native.writes.length,0);
    assert.match(h.doc.querySelector('#modal').textContent,/br-lan/);
    if (scenario==='race') h.native.race=true;
    if (scenario==='partial') h.native.partial=true;
    if (scenario==='denied') h.native.refuse=true;
    if (scenario==='pending') h.native.changes.dhcp=[['set','lan','ignore','0']];
    if (scenario==='stale') h.status.stpSection='cfg456';
    if (scenario==='moved') h.native.moved=true;
    if (scenario==='active') h.status.active=true;
    q(scenario==='cancel'?'cancel':'protect-apply').click();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(h.native.applied,scenario==='ok'?[true]:[],scenario);
    if (scenario==='ok') {
      assert.deepEqual(JSON.parse(JSON.stringify(h.native.writes)),[['network','cfg123',{stp:'1'}]]);
      h.status.stp=true; delete h.status.stpSection; await h.poll();
      assert.ok(q('auto').checked && q('protect').closest('[hidden]'));
      assert.equal(q('ssid').closest('[hidden]'),null);
    } else if (!['race','partial'].includes(scenario)) assert.equal(h.native.writes.length,0,scenario);
    h.j.window.close();
  }
  for (const scenario of ['edit', 'refused']) {
    const h = await boot(false), get = id => h.doc.querySelector('#em-' + id);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    function input(id, value) {
      get(id).value = value;
      get(id).dispatchEvent(new h.w.Event('input', {bubbles:true}));
    }
    input('ssid','Home'); input('key','original test');
    let finish;
    h.native.wait = new Promise(resolve=>{ finish=resolve; });
    get('preview').click();
    if (scenario==='edit') input('key','another test');
    finish(); await flush();
    if (scenario==='edit') {
      assert.equal(!!get('apply'),false,'stale preview');
      const notice = h.doc.querySelector('#em-root .alert-message.warning');
      assert.match(notice.textContent,/Settings changed.*review/i);
      assert.doesNotMatch(notice.textContent,/outside EasyMesh/);
      assert.ok(!h.calls.includes('apply'));
    } else {
      h.native.rejectApply=true;
      get('apply').click(); await flush();
      assert.equal(get('key').value,'');
      assert.ok(get('preview').disabled);
      assert.ok(!get('next').hidden);
    }
    h.j.window.close();
  }
  // Completing an older status read must not delay the trial dashboard.
  const delayed = await boot(false);
  try {
    const get = id => delayed.doc.querySelector('#em-'+id);
    const flush = () => new Promise(resolve=>setImmediate(resolve));
    get('ssid').value='Home'; get('key').value='first-pass';
    get('key').dispatchEvent(new delayed.w.Event('input',{bubbles:true}));
    let finish;
    delayed.native.holdStatus = new Promise(resolve=>{finish=resolve;});
    const older = delayed.poll();
    get('preview').click(); await flush();
    get('apply').click(); await flush();
    assert.deepEqual(delayed.calls, ['status','status','preview','apply']);
    finish(); await older; await flush();
    assert.ok(get('trial'), 'fetch fresh status after an overlapping apply');
    assert.equal(delayed.calls.filter(m=>m==='status').length,3);
  } finally { delayed.j.window.close(); }
  const wizard = await boot(false), el = id => wizard.doc.querySelector('#em-'+id);
  assert.ok(el('preview').disabled);
  assert.ok(el('next').hidden);
  for (const [id,value] of [['ssid','Home'],['key','12345678']]) {
    el(id).value=value; el(id).dispatchEvent(new wizard.w.Event('input',{bubbles:true}));
    if (id==='ssid') assert.match(el('next').textContent,/name and password/i);
  }
  assert.ok(!el('preview').disabled);
  el('ssid').value='一'.repeat(11); el('ssid').dispatchEvent(new wizard.w.Event('input',{bubbles:true}));
  assert.ok(el('preview').disabled);
  assert.match(el('ssid-error').textContent,/32 bytes/);
  assert.equal(el('ssid').getAttribute('aria-invalid'),'true');
  el('key').value='short'; el('key').dispatchEvent(new wizard.w.Event('input',{bubbles:true}));
  assert.match(el('key-error').textContent,/8–63/);
  assert.ok(el('key-help').hidden);
  el('key').value='12345678'; el('key').dispatchEvent(new wizard.w.Event('input',{bubbles:true}));
  assert.ok(el('key-error').hidden);
  assert.ok(!el('key-help').hidden);
  assert.match(el('key-help').textContent, /password/i);
  el('ssid').value='Home'; el('ssid').dispatchEvent(new wizard.w.Event('input',{bubbles:true}));
  el('agent').click();
  wizard.status.dhcp=true; await wizard.poll();
  assert.ok(el('preview').disabled);
  assert.ok(!el('setup').textContent.includes('Connect one LAN port'));
  assert.match(el('next').textContent,/Disconnect/);
  const count = wizard.calls.length;
  Object.defineProperty(wizard.doc, 'visibilityState', {value:'hidden'});
  await wizard.poll(); assert.equal(wizard.calls.length,count);
  wizard.j.window.close();
  const ports = await boot(false), field = id=>ports.doc.querySelector('#em-'+id);
  ports.status.ports.push('lan2'); ports.status.prepared = true; await ports.poll();
  assert.equal(field('port').value,'');
  assert.match(field('port').selectedOptions[0]?.textContent || '', /select|choose/i);
  assert.ok(field('preview').disabled);
  ports.status.ports = []; await ports.poll();
  assert.ok(field('port').closest('[hidden]'));
  assert.match(field('next').textContent,/br-lan/);
  field('wireless').click(); assert.match(field('next').textContent,/name and password/i);
  ports.j.window.close();
  const multi = await boot(false), radioField = id => multi.doc.querySelector('#em-'+id);
  multi.status.radios.push({id:'radio2',band:'5g',aps:[]}); await multi.poll();
  assert.equal(radioField('radio').closest('[hidden]'),null);
  radioField('band-2g').click();
  assert.ok(radioField('second').closest('[hidden]'), 'no selector for one eligible 2.4 GHz radio');
  radioField('radio').value='radio1';
  radioField('radio').dispatchEvent(new multi.w.Event('change',{bubbles:true}));
  assert.equal(radioField('second').closest('[hidden]'),null);
  radioField('band-5g').click();
  assert.ok(radioField('radio').closest('[hidden]'), 'only one selected device');
  radioField('band-5g').click();
  radioField('radio').value='radio0';
  radioField('radio').dispatchEvent(new multi.w.Event('change',{bubbles:true}));
  assert.equal(multi.doc.querySelectorAll('#em-bands input').length,2);
  // Reusing the same UCI id on another band must not move a draft there.
  radioField('mode').value='split';
  radioField('mode').dispatchEvent(new multi.w.Event('change',{bubbles:true}));
  radioField('ssid').value='Five'; radioField('key').value='first-pass';
  radioField('ssid2').value='Two'; radioField('key2').value='second-pass';
  radioField('take').click();
  multi.status.radios[0].band='2g';
  await multi.poll();
  assert.equal(radioField('radio').value, 'radio1');
  assert.equal(radioField('ssid').value, 'Two');
  assert.equal(radioField('key').value, 'second-pass');
  assert.ok(!radioField('take').checked);
  multi.j.window.close();
  const offline = await boot(false), control = id => offline.doc.querySelector('#em-'+id);
  try {
    control('ssid').value='Home'; control('key').value='keep this draft';
    control('key').dispatchEvent(new offline.w.Event('input',{bubbles:true}));
    assert.ok(!control('preview').disabled);
    offline.native.offline=true; await offline.poll();
    assert.ok(control('preview').disabled, 'offline preview must not appear actionable');
    control('roaming').click();
    assert.match(control('root').textContent, /unreachable/);
    assert.ok(control('preview').disabled);
    offline.native.offline=false; control('retry').click(); await new Promise(resolve=>setImmediate(resolve));
    assert.equal(control('retry'), null);
    assert.equal(control('key').value, 'keep this draft');
    assert.ok(!control('preview').disabled);
  } finally { offline.j.window.close(); }
  const restricted = await boot(false), pick = id=>restricted.doc.querySelector('#em-'+id);
  Object.assign(restricted.status,{prepared:true,stp:false,stpSection:'cfg123'});
  restricted.status.radios[0].restricted=true;
  await restricted.poll(); pick('auto').click();
  assert.ok(pick('protect').closest('[hidden]'));
  assert.match(pick('next').textContent,/custom channel list/);
  restricted.j.window.close();
  const ready = await boot(false);
  ready.status.prepared = true; ready.status.dhcp = false;
  await ready.poll(); assert.ok(ready.doc.querySelector('#em-agent').checked);
  ready.j.window.close();
  const stock = await boot(false);
  stock.status.radios.forEach(r=>{r.disabled=true;r.stock=true;r.aps=[{id:'default_'+r.id,ssid:'OpenWrt'}];});
  await stock.poll(); assert.equal(stock.doc.querySelector('#em-second').value,'radio1');
  assert.ok(stock.doc.querySelector('#em-preview').disabled);
  assert.ok(stock.doc.querySelector('#em-setup').textContent.includes('Enable'));
  stock.j.window.close();
  const empty = await boot(false);
  empty.status.radios = [];
  await empty.poll();
  assert.equal(empty.doc.querySelector('#em-key'), null);
  assert.equal(empty.doc.querySelector('#em-preview'), null);
  assert.match(empty.doc.querySelector('#em-root').textContent, /Select an enabled radio/);
  empty.status.radios = structuredClone(fixture.radios);
  await empty.poll();
  assert.ok(empty.doc.querySelector('#em-preview'));
  assert.doesNotMatch(empty.doc.querySelector('#em-root').textContent,/Select an enabled radio/);
  empty.j.window.close();
  const h = await boot(false, true);
  assert.ok(h.doc.querySelector('#em-retry'));
  assert.equal(h.doc.querySelector('#em-preview'), null);
  h.j.window.close();
  console.log('LuCI loader, permissions, pending state, single flight, offline and teardown passed');
})().catch(e => { console.error(e); process.exitCode = 1; });