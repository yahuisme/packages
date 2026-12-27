const assert = require('node:assert/strict');
const { boot } = require('./integration.cjs');
const tick = () => new Promise(r => setTimeout(r, 10));
async function until(f) { for (let i = 0; i < 500 && !f(); i++) await tick(); assert(f()); }
async function exercise(lostReply) {
 // The session starts with a staged disable; the committed radio is enabled.
 const h = await boot({
  config:{radio0:{'.name':'radio0','.type':'wifi-device',band:'2g',channel:'13',disabled:'1'},
          radio1:{'.name':'radio1','.type':'wifi-device',band:'5g',channel:'36'}},
  freqlist:(db,id)=>id==='radio0' ? (db.radio0.disabled==='1' ? [] : [{channel:11,mhz:2462}]) : [{channel:36,mhz:5180}]
 });
 try {
  delete h.db().committed.radio0.disabled;
  const post = h.mods.request.post;
  h.mods.request.post = async (url, req) => {
   const [, obj, method] = req.params;
   if (obj === 'uci' && method === 'revert') {
    const db = h.db(); for (const k of Object.keys(db.staged)) delete db.staged[k];
    Object.assign(db.staged, structuredClone(db.committed));
    return { ok: true, status: 200, json: () => h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0', id:req.id, result:[0]})) };
   }
   return post(url, req);
  };
  h.field('radio0', 'power').value = '24'; h.state.applyCode = 6; await h.clickSave();
  assert.equal(h.db().staged.radio0.txpower, '24');
  const channels = () => Array.from(h.field('radio0','channel').options, o => o.value);
  assert.deepEqual(channels(), ['auto','13']);
  const beforeReset = h.calls.length;
  await h.tab(2); await until(() => h.q('[data-mlo-action="reset"]'));
  h.q('[data-mlo-action="reset"]').click(); await until(() => !h.save.disabled); await tick();
  assert.equal(h.db().staged.radio0.txpower, undefined);
  assert.equal(h.notifications.at(-1).text, 'Wireless changes reset; radio drafts were discarded.');
  assert.equal(h.field('radio0', 'power').value, '', 'reset reconciles the parent input');
  assert(h.field('radio0','enabled').checked);
  assert.deepEqual(channels(), ['auto','11','13'], 'Reset must rediscover channels on a re-enabled radio');
  assert.deepEqual(h.calls.slice(beforeReset).filter(c => c.method === 'freqlist').map(c => c.params.device), ['radio0']);
  h.field('radio1', 'power').value = '20'; h.state.applyCode = 0; await h.clickSave();
  assert.equal(h.db().committed.radio0.txpower, undefined, 'unrelated save must not reintroduce reverted power');
  assert.equal(h.db().committed.radio1.txpower, '20');
  console.log('PASS failed radio Apply → MLO Reset → unrelated radio Apply');
  let reverted = 0, failedRead = 0;
  const rpc = h.mods.request.post;
  h.mods.request.post = async (url, req) => {
   const [, obj, method, params] = req.params;
   if (obj === 'uci' && method === 'revert') {
    reverted++;
    if (lostReply) { await rpc(url, req); throw new Error('fixture lost reply'); }
   }
   if (reverted && obj === 'uci' && method === 'get' && params.config === 'wireless') {
    failedRead++;
    throw new Error('fixture readback failure');
   }
   return rpc(url, req);
  };
  h.field('radio0', 'power').value = '25';
  const reset = h.q('[data-mlo-action="reset"]');
  h.db().staged.radio0.txpower = '23';
  reset.click(); await until(() => reverted && h.notifications.at(-1).type !== 'info');
  assert.equal(h.db().staged.radio0.txpower, undefined);
  assert.equal(!!failedRead, !lostReply);
  assert.equal(reverted, 1);
  if (!lostReply) assert.equal(h.mods.uci.state.values.wireless, undefined, 'native cache was invalidated');
  assert(h.save.disabled && h.q('[data-mlo-action="apply"]').disabled && reset.disabled,
   'an uncertain revert or missing baseline must block stale Apply and repeat Reset');
  assert.match(h.notifications.at(-1).text, /Reload this page/);
  const before = h.writes().length;
  for (const button of [h.save, reset, h.q('[data-mlo-action="apply"]')]) button.dispatchEvent(new h.w.Event('click'));
  await tick(); assert.equal(h.writes().length, before); assert.equal(reverted, 1);
  console.log('PASS Reset blocks stale writes after', lostReply ? 'lost reply' : 'failed readback');
 } finally { h.w.close(); }
}
exercise(false).then(() => exercise(true)).catch(e => { console.error(e); process.exitCode = 1; });
