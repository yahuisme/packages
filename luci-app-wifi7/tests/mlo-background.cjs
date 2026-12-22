'use strict';
const assert = require('assert/strict');
const { boot } = require('./integration.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));
(async () => {
 const h = await boot();
 try {
  await h.poll();
  await h.tab(2); await h.poll();
  Object.defineProperty(h.w.document, 'visibilityState', { configurable: true, value: 'hidden' });
  let before = h.calls.length;
  await h.poll();
  assert.equal(h.calls.length, before, 'hidden MLO sends no shared telemetry requests');
  Object.defineProperty(h.w.document, 'visibilityState', { configurable: true, value: 'visible' });
  before = h.calls.length;
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await flush();
  assert.deepEqual(h.calls.slice(before).map(c=>c.method),['getWirelessDevices'],'immediate foreground runtime read');
  before = h.calls.length;
  await h.poll();
  assert.equal(h.calls.slice(before).filter(c => c.method === 'getWirelessDevices').length, 1, 'foreground resumes one shared runtime sample');
  const post=h.mods.request.post;
  let release;
  h.mods.request.post=async(url,req)=>{
   if(req.params[2]==='getWirelessDevices' && !release)await new Promise(r=>release=r);
   return post(url,req);
  };
  const pending=h.poll(); await flush(); assert(release);
  before=h.calls.length;
  await h.tab(0); assert.equal(h.calls.length,before,'a held runtime read remains single-flight');
  release(); await pending; await flush();
  assert.deepEqual(h.calls.slice(before).map(c=>c.params.command||c.method),
   ['getWirelessDevices','getWirelessDevices','/usr/libexec/wifi7-status-summary','info','info','info'],
   'a runtime-only reply cannot replace the overview resample');
  h.node.remove(); await flush();
  assert.equal(h.polls.size, 0, 'detach removes both view callbacks');
  console.log('PASS MLO background suspension, shared foreground sampling and detach');
 } finally { h.w.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
