const assert = require('assert/strict');
const { boot } = require('./integration.cjs');
async function zero() {
 const h = await boot({zeroPower:true});
 try {
  assert.equal(h.field('radio0','power').value, '0');
  assert(h.field('radio0','power').checkValidity(), 'existing zero power must remain valid');
  h.field('radio1','power').value = '25';
  await h.clickSave();
  assert.equal(h.db().committed.radio0.txpower, '0');
  assert.equal(h.db().committed.radio1.txpower, '25');
  for (const invalid of ['-1', '31', '0.5']) {
   h.field('radio1','power').value = invalid;
   assert(!h.field('radio1','power').checkValidity(), invalid);
   const writes = h.writes().length;
   await h.clickSave();
   assert.equal(h.writes().length, writes);
  }
  const power = h.field('radio1','power');
  const otherPower = h.field('radio0','power');
  power.value = '10.00000001';
  otherPower.value = '12';
  // Chromium can report near-integer values as valid despite step=1.
  power.reportValidity = () => true;
  const writes = h.writes().length;
  try {
   await h.clickSave();
   assert.equal(h.writes().length, writes, 'a near-integer power must block all UCI writes');
   assert.equal(h.mods.uci.get('wireless', 'radio0', 'txpower'), '0', 'a sibling edit must not be staged');
   assert.equal(h.mods.uci.get('wireless', 'radio1', 'txpower'), '25', 'invalid input must not be staged');
   assert.match(h.notifications.at(-1).text, /whole number from 0 to 30/);
  } finally {
   delete power.reportValidity;
   otherPower.value = '0';
  }
  for (const [input, canonical] of [['1e1', '10'], ['0.0', '0']]) {
   power.value = input;
   assert(power.checkValidity(), 'HTML number control accepts this representation');
   await h.clickSave();
   assert.equal(h.db().committed.radio1.txpower, canonical, 'UCI must receive a decimal integer, not the raw input');
   assert.equal(power.value, canonical, 'readback shows the committed value');
   const writes = h.writes().length;
   await h.clickSave();
   assert.equal(h.writes().length, writes, 'canonical readback is a no-op');
  }
  h.field('radio1','power').value = '';
  await h.clickSave();
  assert.equal(h.db().committed.radio1.txpower, undefined, 'blank still removes the power override');
  console.log('PASS zero baseline, unrelated Apply, bounded integer power and decimal serialization');
 } finally { h.w.close(); }
}
const tick = () => new Promise(r => setTimeout(r, 10));
async function until(fn) { for (let i=0; i<500 && !fn(); i++) await tick(); assert(fn()); }
async function retainedChoices() {
 const h = await boot();
 try {
  const post = h.mods.request.post;
  h.mods.request.post = async (url, req) => {
   // Simulate a different LuCI session changing the radio before our readback.
   if (req.params[1] === 'uci' && req.params[2] === 'confirm') {
    for (const config of Object.values(h.db())) {
     Object.assign(config.radio1, {channel:'149', htmode:'VENDOR_NEW'});
     delete config.radio2.htmode;
    }
   }
   return post(url, req);
  };
  h.field('radio0','power').value = '23';
  await h.clickSave();
  h.mods.request.post = post;
  assert.equal(h.db().committed.radio0.txpower, '23');
  assert.equal(h.field('radio1','channel').value, '149', 'show read-back channel even if absent from the original choices');
  assert.equal(h.field('radio1','width').value, 'VENDOR_NEW', 'show an unlisted read-back mode');
  assert.equal(h.field('radio2','width').selectedOptions[0].textContent, 'Auto', 'show an unset mode as Auto');
  h.field('radio0','power').value = '24';
  await h.clickSave();
  assert.equal(h.db().committed.radio0.txpower, '24');
  assert.equal(h.db().committed.radio1.channel, '149');
  assert.equal(h.db().committed.radio1.htmode, 'VENDOR_NEW');
  assert.equal(h.db().committed.radio2.htmode, undefined);
  console.log('PASS readback preserves unlisted channel/mode on an unrelated Apply');
 } finally { h.w.close(); }
}
async function channelAvailability() {
 const h = await boot({frequencyFailure:true});
 try {
  const country = h.field('radio0', 'country'), channel = h.field('radio0', 'channel');
  const description = () => channel.nextElementSibling.textContent;
  assert.equal(description(), 'Channel discovery unavailable; only the current setting is preserved.');
  h.state.frequencyFailure = false;
  country.value = 'US'; country.dispatchEvent(new h.w.Event('change'));
  await h.clickSave();
  assert([...channel.options].some(o => o.value === '11'), 'country readback discovers the new choices');
  assert.equal(description(), 'Channels reported by the driver; current configuration is preserved.');
  h.state.frequencyFailure = true;
  country.value = '00'; country.dispatchEvent(new h.w.Event('change'));
  await h.clickSave();
  assert(![...channel.options].some(o => o.value === '11'), 'old country choices are discarded on discovery failure');
  assert.equal(channel.value, '13', 'retain the configured channel');
  assert.equal(description(), 'Channel discovery unavailable; only the current setting is preserved.');
  console.log('PASS country-dependent channel options and help recover and fail in sync');
 } finally { h.w.close(); }
}
async function countryAndChannelDraft() {
 const h = await boot();
 try {
  const country = h.field('radio1', 'country'), channel = h.field('radio1', 'channel');
  channel.value = '36';
  country.value = 'au'; country.dispatchEvent(new h.w.Event('change'));
  assert.equal(channel.value, '36', 'a case-only edit of the country must not discard the channel draft');
  assert(!channel.disabled);
  await h.clickSave();
  assert.equal(h.db().committed.radio1.channel, '36');
  assert.equal(h.db().committed.radio1.country, 'AU');
  channel.value = '104';
  country.value = 'US'; country.dispatchEvent(new h.w.Event('change'));
  assert.equal(channel.value, '36', 'a genuinely different country invalidates the old channel draft');
  assert(channel.disabled);
  await h.clickSave();
  assert.equal(h.db().committed.radio1.country, 'US');
  assert.equal(h.db().committed.radio1.channel, '36');
  console.log('PASS channel drafts are preserved only for an unchanged regulatory country');
 } finally { h.w.close(); }
}
async function mlo() {
 const h = await boot();
 try {
  const iface = {'.name':'test','.type':'wifi-iface','.index':3,mode:'ap',mlo:'1',device:['radio1','radio2'],ssid:'Before',encryption:'sae',key:'test-password',ieee80211w:'2'};
  h.db().staged.test=structuredClone(iface); h.db().committed.test=structuredClone(iface);
  const transport=h.mods.request.post;
  h.mods.request.post=async(url,req)=> req.params[1]==='uci' && req.params[2]==='get' && req.params[3].config==='network'
   ? {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{values:{lan:{'.name':'lan','.type':'interface','.index':0}}}]}))}
   : transport(url,req);
  h.mods.uci.unload('wireless'); await h.mods.uci.load('wireless');
  await h.tab(2); await until(()=>h.q('.mlo-overview'));
  const map=h.mods.dom.findClassInstance(h.q('.mlo-map')), section=map.children[0];
  await section.renderMoreOptionsModal('test');
  const input=h.w.document.getElementById('widget.cbid.wireless.test.ssid');
  input.value='Unsaved draft'; input.dispatchEvent(new h.w.Event('change',{bubbles:true}));
  const modal=h.mods.dom.findClassInstance(section.getActiveModalMap());
  const radioWidget=modal.lookupOption('device','test')[0].getUIElement('test');
  radioWidget.setValue(h.w.Array.of('radio0','radio1'));
  await h.tab(1); h.field('radio1','channel').value='36';
  let release; const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='uci' && req.params[2]==='apply') await new Promise(r=>release=r);
   return post(url,req);
  };
  const saving=h.clickSave(); await until(()=>release);
  assert(h.q('[data-mlo-action="reset"]').disabled);
  await section.handleRemove('test');
  assert(h.mods.uci.get('wireless','test'));
  release(); await saving;
  await h.tab(2); await h.poll();
  assert.equal(h.db().committed.radio1.channel,'36');
  assert.match(h.q('.mlo-overview-radios').textContent,/channel 36/,'loaded MLO label must use applied radio snapshot');
  assert.doesNotMatch(h.q('.mlo-overview-radios').textContent,/channel 104/);
  assert.equal(h.w.document.getElementById('widget.cbid.wireless.test.ssid'),input);
  assert.equal(input.value,'Unsaved draft','refresh must not reset the open native editor');
  assert.deepEqual(Array.from(radioWidget.getValue()).sort(),['radio0','radio1'],'unsaved radio selection retained');
  assert.equal(h.db().committed.test.ssid,'Before');
  assert.match(h.w.document.querySelector('.wifi7-mlo-modal').textContent,/channel 36/,'open editor radio labels refresh without discarding drafts');
  assert.doesNotMatch(h.w.document.querySelector('.wifi7-mlo-modal').textContent,/channel 104/);
  h.mods.ui.hideModal(); await section.renderMoreOptionsModal('test');
  assert.match(h.w.document.querySelector('.wifi7-mlo-modal').textContent,/channel 36/,'next editor uses fresh radio choices');
  assert.doesNotMatch(h.w.document.querySelector('.wifi7-mlo-modal').textContent,/channel 104/);
  h.mods.ui.hideModal(); h.mods.request.post=post; await h.tab(1);
  delete h.db().staged.test.device; delete h.db().committed.test.device;
  h.db().staged.test.ssid = 'Renamed';
  h.field('radio0','power').value='24'; await h.clickSave();
  let overview=h.q('[data-mlo-overview-section="test"]');
  assert.equal(overview.querySelector('.mlo-overview-radios').textContent,'None',
   'no radios must retain an explicit empty-state label, not the string null');
  assert.doesNotMatch(overview.textContent,/null/);
  assert.equal(overview.querySelector('.mlo-overview-primary').textContent, 'Renamed', 'SSID must follow the same readback as the radio labels');
  assert.equal(h.q('[data-mlo-summary-status] small').textContent, '1 incomplete', 'count updates while the MLO poll is paused');
  h.db().staged.test.device=['radio1','radio2'];
  h.db().committed.test.device=['radio1','radio2'];
  h.field('radio0','power').value='25'; await h.clickSave();
  overview=h.q('[data-mlo-overview-section="test"]');
  assert.match(overview.querySelector('.mlo-overview-radios').textContent,/channel 36/,
   'radios restored after an empty state must refresh in place');
  assert.doesNotMatch(overview.querySelector('.mlo-overview-radios').textContent,/None|null/);
  assert.equal(h.q('[data-mlo-summary-status] small').textContent, '0 incomplete');
  console.log('PASS MLO applied snapshot, editor choices, unsaved input and shared lock');
 } finally { h.w.close(); }
}
(async()=>{ if(process.argv[2]!=='mlo') { await zero(); await retainedChoices(); await channelAvailability(); await countryAndChannelDraft(); } if(process.argv[2]!=='zero') await mlo(); })().catch(e => { console.error(e); process.exitCode=1; });
