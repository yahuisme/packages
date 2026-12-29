// Real LuCI RPC/UCI + embedded MLO with offline SBE1V1K replies.
const assert = require('node:assert/strict');
const { boot } = require('./integration.cjs');
const path = 'pci0003:00/0003:01:00.0';
function device(id, index, radio, band, channel, htmode, extra) {
 return { '.name': id, '.type': 'wifi-device', '.index': index, path, type: 'mac80211',
  radio: String(radio), band, channel, htmode, country: 'US', ...extra };
}
const config = {
 high: device('high', 0, 1, '6g', '37', 'EHT320', {disabled:'1',txpower:'25'}),
 low: device('low', 1, 2, '2g', '1', 'EHT20', {txpower:'23'}),
 mid: device('mid', 2, 0, '5g', '36', 'EHT160', {background_radar:'1'}),
 multi: {'.name':'multi','.type':'wifi-iface','.index':3,device:['mid','low'],mlo:'1',mode:'ap',ssid:'Multi',network:'lan',encryption:'sae',ieee80211w:'2'}
};
const board = {model:{id:'askey,sbe1v1k'},wlan:{phy7:{path,info:{
 bands: {'2G':{modes:['HT20','HE40','EHT20']}, '5G':{modes:['VHT80','HE160','EHT160']}, '6G':{modes:['HE80','EHT160','EHT320']}},
 radios:[{index:2,bands:{'2G':{}},freq_ranges:[[2400000,2500000]]},
         {index:0,bands:{'5G':{}},freq_ranges:[[5150000,5850000]]},
         {index:1,bands:{'6G':{}},freq_ranges:[[5955000,7125000]]}]
}}}};
const firmware = {code:0,stdout:'@@ ath12k\n0003:01:00.0: fw_version 0x123 fw_build_id build-A\n'};
const mld = {section:'multi',ifname:'shared',config:{ssid:'Multi',mlo_bands:['5g','2g']}};
const runtime = {mid:{up:true,interfaces:[mld]},low:{up:true,interfaces:[mld,
 {section:'local',ifname:'ap-test',iwinfo:{frequency:2412,channel:1,txpower:0}}]},high:{up:false,interfaces:[]}};
const snapshot = `@@ devices 0
phy#7
 Interface shared
 - link ID  9 link addr aa:bb:cc:dd:ee:01
 channel 36 (5180 MHz), width: 160 MHz
 txpower 21.50 dBm
 - link ID  4 link addr aa:bb:cc:dd:ee:02
@@ stations shared 0
Station aa:bb:cc:dd:ee:11 (on shared)
 Link 9:
 tx bitrate: 1200.0 MBit/s 160MHz EHT-MCS 11
@@ hostapd shared_link9 0
freq=5180
state=ENABLED
chan_util_avg=0
`;
let raw = snapshot;
function reply(object, method, p) {
 if (method === 'getBoardJSON') return [0,board];
 if (method === 'getWirelessDevices') return [0,runtime];
 if (method === 'get' && p.config === 'network') return [0,{values:{lan:{'.name':'lan','.type':'interface','.index':0}}}];
 if (method === 'exec' && p.command.includes('wifi7-status')) return [0,{code:0,stdout:raw}];
 if (method === 'devices') return [0,{devices:[]}];
 if (method === 'info') return [0,{frequency:5180,channel:36,txpower:26,htmode:'HE40',
  htmodes:['HT20','VHT80','HE80','HE160','EHT20','EHT160','EHT320']}];
 if (method === 'freqlist') return [0,{results:[{channel:1,mhz:2412},{channel:36,mhz:5180},
  {channel:40,mhz:5200},{channel:184,mhz:4920},{channel:1,mhz:5955},{channel:37,mhz:6135},
  {channel:41,mhz:6155,restricted:true,flags:['no_ir']}]}];
}
const opts = (h, id, key) => Array.from(h.field(id,key).options, o => o.value);
(async () => {
 const unknown = await boot({config,firmware:{code:1},reply:(o,m,p)=>m==='getBoardJSON'?[6]:reply(o,m,p)});
 try {
  await unknown.tab(1);
  assert.doesNotMatch(unknown.node.textContent,/MT76|Background Radar/);
  assert(unknown.save.disabled && unknown.field('low','country').disabled && unknown.field('mid','channel').disabled);
  unknown.field('low','country').value='CA'; unknown.save.disabled=false; unknown.save.click();
  await unknown.tab(2);
  assert(unknown.q('[data-mlo-action="apply"]').disabled && unknown.q('[data-mlo-action="reset"]').disabled);
  assert.deepEqual(unknown.writes(),[]);
 } finally { unknown.w.close(); }
 let ready=false;
 const retry=await boot({config,firmware,reply:(o,m,p)=>m==='freqlist' && !ready && p.device!=='mid'
  ? (p.device==='low'?[0,{results:[]}]:[6]) : reply(o,m,p)});
 try {
  await retry.tab(1);
  assert.deepEqual(opts(retry,'high','channel'),['auto','37']);
  const before=retry.calls.length;
  ready=true;
  retry.field('mid','power').value='19'; await retry.clickSave();
  assert.deepEqual(opts(retry,'high','channel'),['auto','1','37']);
  retry.field('high','enabled').checked=true; await retry.clickSave();
  retry.field('mid','power').value='20'; await retry.clickSave();
  assert.deepEqual(retry.calls.slice(before).filter(c=>c.method==='freqlist').map(c=>c.params.device),['high','low','high']);
 } finally { retry.w.close(); }
 const identified = await boot({firmware:{code:0},reply:(o,m)=>m==='getBoardJSON'?[0,{model:{id:'w1700k'}}]:undefined});
 try {
  assert.match(identified.q('.wifi7-info-label').textContent,/MT76/);
  assert(!identified.field('radio1','radar').disabled && !identified.save.disabled);
 } finally { identified.w.close(); }
 const w = await boot();
 try {
  assert.match(w.node.textContent,/MT76 Firmware/);
  assert(w.field('radio1','radar'));
  assert(!w.calls.some(c=>c.method==='getBoardJSON'));
 } finally { w.w.close(); }
 const a = 'fw_version 0x160484db fw_build_timestamp 2025-12-09 19:48 fw_build_id build-A';
 const b = a.replace('build-A','build-B');
 const c = a.replace('19:48','19:49');
 const ids = ['0002:01:00.0','0003:01:00.0','0001:01:00.0'];
 for (const [versions,expected] of [
  [[a,a,a],`${ids.join(', ')}: ${a}`],
  [[a,b,a],`${ids[0]}, ${ids[2]}: ${a}\n${ids[1]}: ${b}`],
  [[a,b,c],`${ids[0]}: ${a}\n${ids[1]}: ${b}\n${ids[2]}: ${c}`]
 ]) {
  const stdout = '@@ ath12k\n' + versions.map((v,i)=>`${ids[i]}: ${v}\n`).join('');
  const page = await boot({config,firmware:{code:0,stdout},reply});
  try {
   assert.equal(page.q('.wifi7-info-value').textContent,expected);
  } finally { page.w.close(); }
 }
 const h = await boot({config,firmware,reply});
 try {
  await h.poll();
  assert.equal(h.q('.wifi7-info-label').textContent,'ath12k Firmware');
  assert.doesNotMatch(h.node.textContent,/MT76|Background Radar|@@ ath12k/);
  assert.match(h.q('.wifi7-info-value').textContent,/build-A/);
  assert.deepEqual(opts(h,'mid','channel'),['auto','36','40']);
  assert.deepEqual(opts(h,'high','channel'),['auto','1','37']);
  assert.deepEqual(opts(h,'low','channel'),['auto','1']);
  assert.deepEqual(opts(h,'high','width'),['HE80','EHT160','EHT320']);
  assert.deepEqual(opts(h,'mid','width'),['VHT80','HE160','EHT160']);
  assert.deepEqual(opts(h,'low','width'),['HT20','HE40','EHT20']);
  const values = () => Array.from(h.node.querySelectorAll('.wifi7-card'), card =>
   Array.from(card.querySelectorAll('.wifi7-value'), node => node.textContent));
  assert.deepEqual(values(),[['—','—','—','—','—','—','—'],['1 / —','0 dBm','—','2412 MHz','—','—','—'],['36 / 160 MHz','21.5 dBm','0%','5180 MHz','—','—','—']]);
  // A second BSS on the same channel can supply only a partial iwinfo snapshot.
  runtime.mid.interfaces.push({section:'other',ifname:'ap5',iwinfo:{frequency:5180,channel:36,txpower:21}});
  await h.poll();
  assert.deepEqual(values()[2],['36 / 160 MHz','21.5 dBm','0%','5180 MHz','—','—','—'],'do not replace iw link data with iwinfo');
  runtime.mid.interfaces.pop();
  raw = '@@ devices 1\n';
  await h.poll();
  assert.deepEqual(values()[2],['36 / 40 MHz','26 dBm','—','5180 MHz','—','—','—']);
  raw = snapshot;
  await h.tab(1);
  h.field('mid','channel').value='40'; h.field('low','power').value='0';
  h.field('high','enabled').checked=true; h.field('high','width').value='EHT160';
  await h.clickSave();
  assert.deepEqual(JSON.parse(JSON.stringify(h.db().committed)),{...config,
   high:{...config.high,disabled:'0',htmode:'EHT160'},low:{...config.low,txpower:'0'},mid:{...config.mid,channel:'40'}});
  assert.equal(h.writes().filter(c=>c.method==='apply').length,1);
  await h.clickSave();
  assert.equal(h.writes().filter(c=>c.method==='apply').length,1);
  h.field('low','country').value='ca';
  h.field('low','country').dispatchEvent(new h.w.Event('change'));
  assert(h.field('high','channel').disabled && h.field('mid','channel').disabled);
  await h.clickSave();
  assert.equal(h.db().committed.low.country,'CA');
  assert.equal(h.calls.filter(c=>c.method==='freqlist').length,7,'refresh enabled radio then all bands on shared regulatory change');
  assert.deepEqual(opts(h,'mid','channel'),['auto','36','40']);
  await h.tab(2);
  const beforeMlo=h.calls.length; await h.poll();
  assert.deepEqual(h.calls.slice(beforeMlo).map(c=>c.params.command||c.method),
   ['getWirelessDevices','/usr/libexec/wifi7-status-links'],'ath12k requires real link evidence, not per-radio info');
  assert.match(h.q('.mlo-overview').textContent,/Multi/);
  assert.match(h.q('.mlo-summary').textContent,/shared/);
  raw = '@@ devices 1\n';
  await h.poll();
  assert.doesNotMatch(h.q('.mlo-summary').textContent,/shared/);
  assert.match(h.q('.mlo-summary').textContent,/Unavailable/,'netifd mlo_bands alone cannot determine active links');
  raw = '@@ devices 0\nInterface shared\n channel 36 (5180 MHz), width: 160 MHz\n';
  await h.poll();
  assert.match(h.q('.mlo-summary').textContent,/Inactive/);
  raw = snapshot;
  delete mld.ifname;
  for (const explicit of [false, true]) {
   mld.mld = explicit;
   await h.poll();
   assert.match(h.q('.mlo-summary').textContent,/Unavailable/,'a nameless live MLO interface is not evidence of inactivity');
  }
  delete mld.mld;
  mld.iwinfo = {ifname:'shared'};
  await h.poll();
  assert.match(h.q('.mlo-summary').textContent,/shared/);
  delete mld.iwinfo;
  mld.ifname = 'shared';
  mld.error = 'setup failed';
  await h.poll();
  assert.match(h.q('.mlo-overview').textContent,/Down/,'netifd interface error overrides parent up');
  assert.doesNotMatch(h.q('.mlo-summary').textContent,/shared/);
  delete mld.error;
  await h.tab(3); await h.poll();
  assert.match(h.q('details').textContent,/Multi.*MLO 9.*5 GHz/);
  assert.equal(h.calls.filter(c=>c.method==='getBoardJSON').length,1);
  assert(!h.calls.some(c=>c.params.device==='phy0'));
 } finally { h.w.close(); }
 const fallback = await boot({config,firmware:{code:1},reply:(o,m,p)=>
  m==='freqlist' && p.device!=='phy7' ? [6] : reply(o,m,p)});
 try {
  assert(!fallback.field('mid','radar'));
  assert.deepEqual(opts(fallback,'high','channel'),['auto','1','37']);
  assert.equal(fallback.calls.filter(c=>c.method==='freqlist' && c.params.device==='phy7').length,1);
 } finally { fallback.w.close(); }
 const denied = await boot({config,readonly:true,firmware:{code:0,stdout:'@@ ath12k\n'},
  reply:(o,m,p)=>m==='getBoardJSON'?[6]:reply(o,m,p)});
 try {
  assert.equal(denied.q('.wifi7-info-value').textContent,'Unavailable');
  assert(!denied.field('mid','radar'));
  assert(denied.save.disabled && denied.field('high','width').disabled);
  assert.deepEqual(opts(denied,'high','width'),['HE80','HE160','EHT20','EHT160','EHT320']);
  assert.deepEqual(denied.writes(),[]);
 } finally { denied.w.close(); }
 console.log('PASS SBE1V1K radio capabilities, status, UCI, MLO and W1700K control');
})().catch(e=>{console.error(e);process.exitCode=1;});