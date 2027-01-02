'use strict';
// Real upstream LuCI form/DOM/widgets; only RPC and page bootstrap are isolated.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const root = process.env.LUCI_RESOURCE_DIR;
if (!root) throw new Error('Set LUCI_RESOURCE_DIR to trusted upstream LuCI resources');
const source = fs.readFileSync(process.env.NPU_SETTINGS_JS || path.join(__dirname,
 '../htdocs/luci-static/resources/view/airoha_npu/settings.js'), 'utf8');

async function scenario(readonly = false, loadFailure = false, capability = 'present', pending = null, recovery = false) {
 const j = new JSDOM('<!doctype html><div id="maincontent"><div id="view"></div></div>',
  { url: 'http://localhost/cgi-bin/luci/admin/system/npu', runScripts: 'outside-only' });
 const w = j.window;
 try {
  w._ = s => s; w.N_ = (n, a, b) => n === 1 ? a : b; w.scrollTo = () => {};
  const read = n => fs.readFileSync(path.join(root, n + '.js'), 'utf8');
  // Avoid cbi's automatic network module fetch; rendering is driven explicitly.
  const add = w.document.addEventListener.bind(w.document);
  w.document.addEventListener = (type, ...args) => { if (type !== 'DOMContentLoaded') add(type, ...args); };
  w.eval(read('cbi'));
  w.document.addEventListener = add;
  require('./l10n')(w);
  w.eval(read('luci').replace('window.LuCI = LuCI;',
   'window.LuCI = LuCI; window.__classes = classes; window.__env = env;'));
  const mods = w.__classes, L = w.L = Object.create(w.LuCI.prototype);
  Object.assign(w.__env, { resource: '/luci-static/resources', media: '/luci-static/bootstrap',
   scriptname: '/cgi-bin/luci', requestpath: ['admin', 'system', 'npu'], sessionid: 'fixture' });
  L.require = n => Promise.resolve(mods[n]); L.hasViewPermission = () => !readonly;
  w.E = mods.dom.create.bind(mods.dom);
  mods.uci = { load: async () => {}, loadPackage: async () => {}, get: () => null };
  const calls = [], notices = [], noticeClasses = []; let rejectSave = false, staged = capability === 'fixed' ? { governor: 'schedutil', freq: '800000' } : pending, fault = null;
  let holdSave = null;
  const runtime = { cpu_governor: 'performance', cpu_max_freq: 1000000 };
  mods.rpc = { declare: spec => async (...args) => {
   calls.push([spec.method, ...args]);
   if (spec.object === 'session') return true;
   if (fault && !fault.afterWrite && fault.method === spec.method) {
    if (fault.transport) throw new Error('<img src=x onerror=alert(1)> transport details');
    return fault.payload || { error: fault.code };
   }
   if (spec.method === capability) throw Error('offline');
   if (spec.method === 'getCpuInfo') return capability === 'present' ? { governors: 'performance schedutil', frequencies: '1000000 800000' } : { governors: '', frequencies: '' };
   if (spec.method === 'getStatus') return capability === 'absent' ? { cpu_governor: '', cpu_max_freq: null } : { ...runtime };
   if (spec.method === 'getSettings') {
    if (loadFailure && calls.filter(c => c[0] === 'getSettings').length === 1) return { error: loadFailure === true ? 'busy' : loadFailure };
    return { result: 'ok', pending: staged };
   }
   if (rejectSave) return { error: 'write_failed' };
   if (spec.method === 'saveSettings' && holdSave) await holdSave;
   if (spec.method === 'saveSettings') {
    if (spec.params.includes('expected')) {
     assert.deepEqual([...spec.params], ['governor', 'freq', 'expected']);
     const reviewed = JSON.parse(args[2]);
     if (reviewed !== null ? reviewed.governor !== staged?.governor || reviewed.freq !== staged?.freq : staged !== null)
      return {error:'busy'};
    }
    staged = { governor: args[0], freq: args[1] };
   }
   if (spec.method === 'applySettings') { assert.deepEqual([...spec.params],['expected']); assert.deepEqual(JSON.parse(args[0]),staged,'native Apply transports its verified pair'); runtime.cpu_governor = staged.governor; runtime.cpu_max_freq = Number(staged.freq); }
   if (fault && fault.afterWrite && fault.method === spec.method) throw Error('response lost after write');
   assert(!spec.method.includes('Flow'), 'CPU settings must never query or manage flow offloading');
   return rejectSave ? { result: 'error', error: 'write_failed' } : { result: 'ok' };
  } };
  mods.fs = {};
  function load(n) {
   const text = n === 'form' && process.env.LUCI_FORM ? fs.readFileSync(process.env.LUCI_FORM, 'utf8') : read(n);
   const deps = [...text.matchAll(/'require ([^';]+)';/g)].map(m => m[1]);
   const C = w.Function(...deps.map(d => d.split(' as ')[1] || d.split('.').at(-1)), text)
    (...deps.map(d => mods[d.split(' as ')[0]]));
   mods[n] = typeof C === 'function' ? new C() : C;
  }
  load('validation'); load('ui'); load('form');
  const notify = mods.ui.addNotification.bind(mods.ui);
  mods.ui.addNotification = (title, node, ...classes) => { notices.push(node.textContent); noticeClasses.push(classes[0]); return notify(title, node, ...classes); };
  // Disable only top-level automatic navigation; use the actual form lifecycle.
  const view = mods.view.extend({ __init__() {} });
  const C = w.Function('view', 'form', 'rpc', 'ui', source)(view, mods.form, mods.rpc, mods.ui);
  const app = new C(), node = await app.render(await app.load());
  w.document.getElementById('view').append(node);
  w.document.getElementById('view').append(app.addFooter());
  assert.equal(calls.filter(c => c[0] === 'getCpuInfo').length, 1);
  assert(!calls.some(c => c[0] === 'getInfo'), 'settings must not scan NPU firmware');
  if (capability !== 'present') {
   assert.equal(node.querySelectorAll('.cbi-map, .cbi-value, select, input').length, 0, 'no unsupported CPU form');
   assert.equal(w.document.querySelectorAll('.cbi-page-actions button').length, 0, 'no unusable settings footer');
   assert.equal(app.settingsMap, undefined);
   assert.equal(app.handleSave, null); assert.equal(app.handleSaveApply, null); assert.equal(app.handleReset, null);
   assert(node.textContent.includes(w._(['getCpuInfo', 'getStatus'].includes(capability)
    ? 'The operation failed. Refresh the page and try again.' : 'The required system interface is unavailable.')));
   assert.equal(calls.filter(c => /^(set|save|apply)/.test(c[0])).length, 0);
   if (capability === 'getCpuInfo') {
    capability = 'present';
    const host = w.document.getElementById('view');
    host.replaceChildren(await app.render(await app.load()));
    host.append(app.addFooter());
    assert(host.querySelector('.cbi-page-actions button'), 'same view recovers native actions after a failed read');
    await app.handleSaveApply();
    assert.equal(calls.filter(c => c[0] === 'applySettings').length, 1);
   }
   return;
  }
  assert(node.querySelector('style'), 'settings style belongs to view root');
  assert.equal(w.document.head.querySelectorAll('style').length, 0, 'no persistent head styles');
  const map = mods.dom.findClassInstance(node);
  if (pending) {
   const governor = map.lookupOption('governor', 'cpu')[0];
   const freq = map.lookupOption('frequency', 'cpu')[0];
   const state = () => node.querySelector('[data-settings-state]').textContent;
   const unsupported = 'Saved settings are no longer supported. Select supported values before saving or applying.';
   assert.equal(governor.formvalue('cpu'), pending.governor, 'unsupported saved governor must not silently select a replacement');
   assert.equal(freq.formvalue('cpu'), pending.freq, 'unsupported saved frequency must not silently select a replacement');
   assert.equal(state(), w._(unsupported));
   if (process.env.NPU_ZH) assert.equal(state(), '已保存的设置不再受支持。请先选择受支持的值，再保存或应用。');
   const start = calls.length;
   await assert.rejects(map.save(true));
   governor.getUIElement('cpu').setValue('schedutil');
   await assert.rejects(map.save());
   assert.equal(calls.length, start, 'incomplete replacement cannot save or apply');
   await map.reset();
   assert.equal(governor.formvalue('cpu'), pending.governor, 'Reset returns to the actual saved pair');
   governor.getUIElement('cpu').setValue('schedutil');
   freq.getUIElement('cpu').setValue('800000');
   await map.save();
   assert.deepEqual(staged, { governor: 'schedutil', freq: '800000' });
   assert.equal(runtime.cpu_governor, 'performance', 'valid replacement Save still stages only');
   await map.reset();
   assert.equal(state(), w._('Settings pending application.'));
   assert.equal(node.querySelector(`option[value="${pending.governor}"]`), null, 'stale governor is no longer offered after reset');
   assert.equal(node.querySelector(`option[value="${pending.freq}"]`), null, 'stale frequency is no longer offered after reset');
   await app.handleSaveApply();
   assert.equal(runtime.cpu_max_freq, 800000);
   return;
  }
  function exportDOM(suffix) {
   if (!process.env.NPU_SETTINGS_EXPORT) return;
   for (const input of node.querySelectorAll('input')) input.setAttribute('value', input.value);
   fs.writeFileSync(process.env.NPU_SETTINGS_EXPORT + suffix + '.html', w.document.documentElement.outerHTML);
  }
  async function saveClick() {
   let pending; const save = map.save;
   map.save = function() { pending = save.call(this); return pending; };
   const button = w.document.querySelector('.cbi-button-save');
   assert.equal(button.textContent, w._('Save')); button.click();
   await pending; await new Promise(r => setImmediate(r)); map.save = save;
  }
  assert.equal(node.querySelector('[data-settings-state]').textContent, loadFailure ? w._('Settings status unknown.') : '');
  assert.equal(node.querySelector('[data-settings-state]').hidden, !loadFailure);
  assert(!node.textContent.includes(w._('CPU settings affect this runtime only and are not restored automatically after reboot.')));
  assert.equal(node.querySelectorAll('.cbi-value').length, 2, 'only native CPU controls must render');
  assert(!node.querySelector('.cbi-section .cbi-section-descr')?.textContent.trim(), 'avoid repeating the CPU page description');
  assert.equal(node.querySelector('.cbi-map-descr').textContent, w._('Adjust CPU governor and maximum frequency. Defaults are restored after reboot.'));
  if (process.env.NPU_ZH) {
   assert.equal(node.querySelector('.cbi-map-descr').textContent, '调整 CPU 调速策略和最高频率，重启后恢复默认。');
   assert.equal(w._('Settings pending application.'), '设置待应用。');
   assert.equal(w._('Settings status unknown.'), '设置状态未知。');
  }
  for (const [name, section, expected] of [['governor', 'cpu', 'performance'], ['frequency', 'cpu', '1000000']]) {
   const option = map.lookupOption(name, section)[0];
   assert.equal(option.formvalue(section), expected, `${name} must show the RPC value`);
   assert.ok(option.getUIElement(section), `${name} needs a real LuCI widget`);
  }
  if (readonly || loadFailure) {
   if (typeof loadFailure === 'string') {
    const guidance=loadFailure==='invalid'?'The saved CPU settings could not be read. Ask an administrator to check /etc/airoha-npu/pending.json, then refresh.':'Cannot access saved settings. Check storage space and permissions, then refresh.';
    assert.equal(notices.at(-1),w._(guidance)+' '+w._('Refresh current state'));
    if (process.env.NPU_ZH) assert.equal(w._(guidance),loadFailure==='invalid'?'无法读取暂存的 CPU 设置。请联系管理员检查 /etc/airoha-npu/pending.json 后刷新。':'无法访问已保存的设置。请检查存储空间和访问权限后刷新。');
   }
   assert.equal(map.readonly, true, 'JSONMap must respect view read-only permission');
   for (const [name, section] of [['governor', 'cpu'], ['frequency', 'cpu']])
    assert.equal(map.lookupOption(name, section)[0].getUIElement(section).options.disabled, true);
   assert.equal(w.document.querySelector('.cbi-button-save').disabled, true);
   map.lookupOption('governor', 'cpu')[0].getUIElement('cpu').setValue('schedutil');
   await map.save();
   await app.handleSaveApply();
   assert.equal(calls.filter(c => /^(set|save|apply)/.test(c[0])).length, 0, 'forced readonly actions must not write');
   if (loadFailure) {
    const refresh = [...w.document.querySelectorAll('.alert-message button')].find(b => b.textContent === w._('Refresh current state'));
    assert.ok(refresh, 'initial lock contention offers read-only recovery');
    refresh.click(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(map.readonly, false);
    assert.equal(w.document.querySelector('.cbi-button-save').disabled, false);
    assert.equal(map.lookupOption('governor', 'cpu')[0].formvalue('cpu'), 'performance');
    assert.equal(calls.filter(c => c[0] === 'getSettings').length, 2);
    assert.equal(calls.filter(c => /^(set|save|apply)/.test(c[0])).length, 0);
   }
   return;
  }
  if (recovery) {
   const governor = map.lookupOption('governor', 'cpu')[0];
   const frequency = map.lookupOption('frequency', 'cpu')[0];
   const writes = () => calls.filter(c => /^(save|apply)/.test(c[0])).length;
   const turn = () => new Promise(resolve => setImmediate(resolve));
   // Interleave another session before this stale page's first write.
   for (const apply of [false, true]) {
    const reviewed = staged;
    governor.getUIElement('cpu').setValue('schedutil');
    frequency.getUIElement('cpu').setValue('800000');
    staged = { governor: apply ? 'performance' : 'schedutil', freq: apply ? '800000' : '1000000' };
    const start = calls.length;
    await assert.rejects(apply ? app.handleSaveApply() : map.save(), { message: w._('Another operation is in progress. Retry later.') });
    assert.deepEqual(calls.slice(start), [['saveSettings','schedutil','800000',JSON.stringify(reviewed)]]);
    assert(governor.getUIElement('cpu').node.querySelector('select').disabled);
    await map.save(); await app.handleSaveApply(); await map.reset();
    assert.equal(calls.length,start+1,'no stale replay after a conflicting Save');
    [...w.document.querySelectorAll('.alert-message .cbi-button-neutral')].at(-1).click(); await turn();
    assert.deepEqual(calls.slice(start+1).map(c => c[0]), ['getSettings','getStatus']);
    assert.equal(governor.formvalue('cpu'), staged.governor);
    assert.equal(frequency.formvalue('cpu'), staged.freq);
   }
   for (const event of ['saveSettings', 'getSettings', 'applySettings', 'getStatus', 'conflict']) {
    governor.getUIElement('cpu').setValue('schedutil');
    frequency.getUIElement('cpu').setValue('800000');
    fault = {method: event, transport: true, afterWrite: /^(save|apply)/.test(event)};
    // A busy Apply can mean another writer replaced the verified pending pair.
    if (event === 'conflict') fault = {method:'applySettings',code:'busy'};
    const task = event === 'saveSettings' || event === 'getSettings' ? map.save() : app.handleSaveApply();
    if (event === 'getStatus') {
     await task;
     assert.equal(noticeClasses.at(-1), 'warning', 'verified Apply with failed refresh is not failed');
    } else await assert.rejects(task);
    assert.deepEqual(staged, {governor:'schedutil',freq:'800000'}, 'write happened before its reply was lost');
    // Another session stages new values before this page can observe results.
    staged = {governor:'performance',freq:'1000000'};
    const before = writes();
    await Promise.allSettled([map.save(), app.handleSaveApply(), map.reset()]);
    assert.equal(writes(), before, 'stale Save, Apply and Reset must not overwrite a newer saved pair');
    assert(governor.getUIElement('cpu').node.querySelector('select').disabled, 'stale inputs locked');
    const refresh = () => [...w.document.querySelectorAll('.alert-message .cbi-button-neutral')].at(-1);
    assert.equal(refresh().textContent, w._('Refresh current state'));
    if (process.env.NPU_ZH) assert.equal(refresh().textContent, '刷新当前状态');
    fault = {method:'getSettings',transport:true};
    refresh().click(); await turn();
    assert.equal(writes(), before);
    assert(governor.getUIElement('cpu').node.querySelector('select').disabled, 'failed read leaves the controls locked');
    fault = null;
    refresh().click(); await turn();
    assert.equal(writes(), before, 'successful recovery also only reads');
    assert.equal(governor.formvalue('cpu'), 'performance', 'read adopts the other session’s staged governor');
    assert.equal(frequency.formvalue('cpu'), '1000000');
    assert(!governor.getUIElement('cpu').node.querySelector('select').disabled);
    assert.equal(noticeClasses.at(-1), 'info');
   }
   governor.getUIElement('cpu').setValue('schedutil');
   const before = writes();
   await map.save();
   assert.equal(writes(), before + 1, 'fresh edits can be explicitly saved after recovery');
   // Revocation between Save and Apply must leave the visible form read-only.
   const saving = app.handleSaveApply();
   await Promise.resolve();
   assert.equal(calls.at(-1)[0], 'saveSettings');
   L.hasViewPermission = () => false;
   await assert.rejects(saving);
   assert.equal(calls.at(-1)[0], 'getSettings');
   assert([...node.querySelectorAll('select')].every(input => input.disabled), 'revoked CPU controls must not look editable');
   assert(w.document.querySelector('.cbi-button-save').disabled);
   assert(w.document.querySelector('.cbi-button-apply').hasAttribute('disabled'));
   return;
  }
  exportDOM('');
  // Hold the native redraw while the discarded controls are still mounted.
  {
   const render = map.renderChildren, before = calls.length;
   let release;
   const gate = new Promise(resolve => { release = resolve; });
   map.renderChildren = async function(...args) { await gate; return render.apply(this, args); };
   map.lookupOption('governor', 'cpu')[0].getUIElement('cpu').setValue('schedutil');
   const resetting = app.handleReset();
   try {
    assert(node.inert, 'pending Reset blocks edits to the old controls');
    await app.handleSaveApply();
    await app.handleSave();
    assert.equal(calls.length, before, 'Reset must prevent writes from the discarded controls');
    assert.equal(notices.at(-1), w._('Another operation is in progress. Retry later.'));
   } finally { release(); await resetting; map.renderChildren = render; }
   assert.equal(map.lookupOption('governor', 'cpu')[0].formvalue('cpu'), 'performance');
  }
  // Native footer disables only the clicked action. Distinct intents must not
  // silently share a Save-only promise or reset a form while saving.
  for (const firstApply of [false, true]) {
   let release;
   holdSave = new Promise(resolve => { release = resolve; });
   const nativeSave = map.save, operations = [];
   map.save = function(...args) { const task = nativeSave.apply(this, args); operations.push(task); return task; };
   const before = calls.length;
   const first = w.document.querySelector(firstApply ? '.cbi-button-apply' : '.cbi-button-save');
   const second = w.document.querySelector(firstApply ? '.cbi-button-save' : '.cbi-button-apply');
   first.click();
   await new Promise(r => setImmediate(r));
   assert(node.inert, 'editing stays locked until the submitted values are verified');
   assert(!second.disabled, 'exercise an actual enabled native sibling action');
   second.click();
   await new Promise(r => setImmediate(r));
   assert.equal(notices.at(-1), w._('Another operation is in progress. Retry later.'), 'different pending intent must be explicitly rejected');
   const input = map.lookupOption('governor', 'cpu')[0].getUIElement('cpu');
   input.setValue('schedutil');
   w.document.querySelector('.cbi-button-reset').click();
   await new Promise(r => setImmediate(r));
   assert.equal(notices.at(-1), w._('Another operation is in progress. Retry later.'));
   assert.equal(map.lookupOption('governor', 'cpu')[0].formvalue('cpu'), 'schedutil', 'busy Reset must leave edits alone');
   release(); await Promise.all(operations); await new Promise(r => setImmediate(r));
   holdSave = null; map.save = nativeSave;
   assert(!node.inert, 'verified operation restores editing');
   assert.equal(calls.slice(before).filter(c => c[0] === 'saveSettings').length, 1);
   assert.equal(calls.slice(before).filter(c => c[0] === 'applySettings').length, firstApply ? 1 : 0);
   assert.equal(notices.at(-1), w._(firstApply ? 'Settings applied.' : 'Settings saved.'));
   await map.reset();
   assert.equal(map.lookupOption('governor', 'cpu')[0].formvalue('cpu'), 'performance');
  }
  {
   await saveClick();
   assert.equal(calls.filter(c => c[0].startsWith('set')).length, 0, 'unchanged form must not write');
   exportDOM('.noop');
   for (const failure of [null,{transport:true},{payload:{cpu_governor:'bogus',cpu_max_freq:1}}]) {
    runtime.cpu_governor='schedutil';
    fault=failure && {method:'getStatus',...failure};
    const start=calls.length;
    await saveClick();
    assert.deepEqual(calls.slice(start).map(c=>c[0]),['saveSettings','getSettings','getStatus']);
    assert.equal(node.querySelector('[data-settings-state]').textContent,w._(failure?'Settings status unknown.':'Settings pending application.'));
    assert.equal(notices.at(-1),w._('Settings saved.'));
   }
   runtime.cpu_governor='performance';fault=null;
   await saveClick();assert(node.querySelector('[data-settings-state]').hidden);
   w.document.querySelectorAll('.alert-message').forEach(n => n.remove());
   for (const [name, section, value] of [['governor', 'cpu', 'schedutil'], ['frequency', 'cpu', '800000']])
    map.lookupOption(name, section)[0].getUIElement(section).setValue(value);
   await saveClick();
   assert.deepEqual(calls.filter(c => c[0].startsWith('set')), [], 'Save must not execute immediate kernel setters');
   assert.equal(notices.at(-1), w._('Settings saved.'));
   assert.deepEqual(runtime, { cpu_governor: 'performance', cpu_max_freq: 1000000 }, 'Save leaves runtime untouched');
   assert.equal(node.querySelector('[data-settings-state]').textContent, w._('Settings pending application.'));
   assert.equal(node.querySelector('[data-settings-state]').hidden, false);
   const fresh = new C();
   await fresh.render(await fresh.load());
   assert.equal(fresh.settingsMap.lookupOption('governor', 'cpu')[0].default, 'schedutil', 'reload retrieves saved baseline');
   exportDOM('.saved');
   async function assertSavedReset() {
    await map.reset();
    assert.equal(node.querySelectorAll(':scope > style').length, 1, 'reset retains one responsive layout style');
    for (const [name, section, value] of [['governor', 'cpu', 'schedutil'], ['frequency', 'cpu', '800000']])
     assert.equal(map.lookupOption(name, section)[0].formvalue(section), value, 'reset keeps last confirmed ' + name);
   }
   map.lookupOption('frequency', 'cpu')[0].getUIElement('cpu').setValue('1000000');
   await assertSavedReset();
   await saveClick();
   assert.equal(calls.filter(c => c[0].startsWith('set')).length, 0, 'reset then save must not execute kernel setters');
   w.document.querySelectorAll('.alert-message').forEach(n => n.remove());
   rejectSave = true; map.lookupOption('governor', 'cpu')[0].getUIElement('cpu').setValue('performance');
   let globalApply = 0;
   mods.ui.changes.apply = () => { globalApply++; };
   await assert.rejects(app.handleSaveApply(new w.Event('click'), '0'), /./,
    'failed direct RPC save must remain rejected through native Save & Apply');
   assert(!node.inert, 'a failed write must release the form');
   assert.equal(globalApply, 0, 'failed save must never apply unrelated global changes');
   assert.equal(notices.at(-1), w._('The change failed. Previous settings were restored.'));
   exportDOM('.failed');
   rejectSave = false;
   await app.handleSaveApply(new w.Event('click'), '0');
   assert.equal(globalApply, 0, 'direct RPC success also must not apply unrelated global changes');
   assert.deepEqual(runtime, { cpu_governor: 'performance', cpu_max_freq: 800000 });
   assert.equal(notices.at(-1), w._('Settings applied.'));
   map.lookupOption('governor', 'cpu')[0].getUIElement('cpu').setValue('schedutil');
   await map.save();
   await assertSavedReset();
   for (const method of ['saveSettings', 'getSettings', 'applySettings']) {
    for (const failure of [{transport:true}, {code:'<img src=x onerror=alert(1)>'}, {code:'toString'}]) {
     fault = {method, ...failure};
     await assert.rejects(app.handleSaveApply());
     const recovery = failure.transport || method === 'getSettings';
     const action = w._('Refresh current state');
     assert.equal(notices.at(-1), w._('The operation failed. Refresh the page and try again.') + (recovery ? ' ' + action : ''),
      'transport and unknown codes must produce only the localized fallback and applicable recovery');
     assert.equal(w.document.querySelectorAll('.alert-message img').length, 0);
     if (recovery) {
      fault = null;
      [...w.document.querySelectorAll('.alert-message .cbi-button-neutral')].at(-1).click();
      await new Promise(resolve => setImmediate(resolve));
     }
    }
   }
   fault = {method:'applySettings', code:'rollback_failed'};
   await assert.rejects(app.handleSaveApply());
   assert.equal(notices.at(-1), w._('The change failed and recovery could not be verified. Check the system settings.') + ' ' + w._('Refresh current state'));
   const afterRollback = calls.length;
   await map.save();
   await app.handleSaveApply();
   await map.reset();
   assert.equal(calls.length, afterRollback, 'unverified rollback blocks writes and reset until a read-only refresh');
   fault = null;
   [...w.document.querySelectorAll('.alert-message .cbi-button-neutral')].at(-1).click();
   await new Promise(resolve => setImmediate(resolve));
   assert.deepEqual(calls.slice(afterRollback).map(c => c[0]).sort(), ['getSettings', 'getStatus']);
   assert.equal(notices.at(-1), w._('Current state refreshed.'));
   for (const failure of [{transport:true}, {code:'unavailable'},
                          {payload:{cpu_governor:'performance',cpu_max_freq:1000000}}]) {
    fault = {method:'getStatus', ...failure};
    const before = calls.filter(c => c[0] === 'applySettings').length;
    await app.handleSaveApply();
    assert.equal(calls.filter(c => c[0] === 'applySettings').length, before + 1);
    assert.deepEqual(runtime, {cpu_governor:'schedutil',cpu_max_freq:800000},
     'Apply succeeded before the independent readback fault');
    assert.equal(notices.at(-1), w._('Settings applied, but the current status could not be refreshed.') + ' ' + w._('Refresh current state'));
    assert.equal(noticeClasses.at(-1), 'warning', 'confirmed Apply refresh failure is a warning, not an error');
    assert.equal(node.querySelector('[data-settings-state]').textContent, w._('Settings status unknown.'),
     'failed refresh must not fabricate a current runtime reading');
    assert.equal(node.querySelector('[data-settings-state]').hidden, false);
    assert(!notices.at(-1).includes(w._('The operation failed. Refresh the page and try again.')),
     'a confirmed Apply must not invite a duplicate retry');
    fault = null;
    [...w.document.querySelectorAll('.alert-message .cbi-button-neutral')].at(-1).click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.filter(c => c[0] === 'applySettings').length, before + 1, 'refresh must not apply again');
    assert.equal(notices.at(-1), w._('Current state refreshed.'));
   }
   assert.equal(node.querySelector('[data-settings-state]').hidden, true, 'matching state is hidden again after refresh');
   assert.equal(node.querySelector('[data-settings-state]').textContent, '');
   assert.equal(globalApply, 0);
   const writes = calls.filter(c => /^(set|save|apply)/.test(c[0])).length;
   L.hasViewPermission = () => false;
   map.lookupOption('governor', 'cpu')[0].getUIElement('cpu').setValue('performance');
   await map.save();
   assert.equal(calls.filter(c => /^(set|save|apply)/.test(c[0])).length, writes,
    'permission revoked after render blocks further writes');
   // Leaving the view while Save is in flight leaves a staged pair only.
   L.hasViewPermission = () => true;
   let release;
   holdSave = new Promise(resolve => { release = resolve; });
   const before = calls.length;
   const live = { ...runtime };
   const detached = app.handleSaveApply();
   await new Promise(resolve => setImmediate(resolve));
   assert.deepEqual(calls.slice(before).map(c => c[0]), ['saveSettings']);
   const noticeCount = notices.length;
   node.remove();
   release();
   await detached;
   assert.deepEqual(staged, { governor: 'performance', freq: '800000' });
   assert.deepEqual(calls.slice(before).map(c => c[0]), ['saveSettings', 'getSettings']);
   assert.deepEqual(runtime, live, 'the detached view must not start a new Apply');
   assert.equal(notices.length, noticeCount, 'detached view must not notify the next page');
  }
  node.remove();
  assert.equal(w.document.querySelectorAll('style').length, 0, 'view removal cleans settings styles; notifications use native theme');
 } finally { w.close(); }
}
(async () => {
 await scenario(false, false, 'absent'); await scenario(false, false, 'fixed');
 await scenario(false, false, 'getCpuInfo'); await scenario(false, false, 'getStatus');
 await scenario(false, false, 'present', { governor: 'ondemand', freq: '900000' });
 await scenario(false, false, 'present', null, true);
 await scenario(false, 'storage'); await scenario(false, 'invalid');
 await scenario(true); await scenario(false, true); await scenario();
 console.log('PASS real LuCI form: CPU-only controls, RPC defaults, no-op/save/reset, failure and read-only');
})().catch(e => { console.error(e); process.exitCode = 1; });
