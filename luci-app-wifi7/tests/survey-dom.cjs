// Real LuCI view and RPC; survey transport fixture only, no wireless writes.
const assert=require('assert/strict');
const {boot}=require('./integration.cjs');
async function radioDetails(ath) {
 const fw = 'Firmware Version: v1, Build Time: 20261001';
 const firmware = {code:0,stdout:ath ? '@@ ath12k\n' : `WM ${fw}\nDSP ${fw}\nWA Firmware Version: v2\n`};
 let raw = `@@ devices 0
Interface ap-mld
 - link ID 7 link addr aa:bb:cc:dd:ee:03
 channel 36 (5180 MHz), width: 80 MHz, center1: 5210 MHz
 - link ID 9 link addr aa:bb:cc:dd:ee:04
 channel 37 (6135 MHz), width: 160 MHz
@@ survey ap-mld 0
 frequency: 5180 MHz [in use]
 noise: -94 dBm
 channel active time: 100 ms
 channel busy time: 10 ms
 frequency: 5200 MHz [in use]
 noise: -71 dBm
 channel active time: 100 ms
 channel busy time: 25 ms
@@ hostapd ap-mld_link7 0
state=ENABLED
freq=5180
bss[0]=ap-mld
num_sta[0]=2
bss[1]=guest
num_sta[1]=0
@@ hostapd guest 0
state=ENABLED
freq=5180
bss[0]=guest
num_sta[0]=0
@@ temperature ath12k 50150
@@ temperature mt76 45000
@@ temperature ath12k 49000
`;
 let up=true;
 const h=await boot({readonly:true,firmware,reply:(o,m,p)=>{
  if(m==='getWirelessDevices')return [0,{radio1:{up,interfaces:[]}}];
  if(m==='getBoardJSON')return [0,{model:{id:'askey,sbe1v1k'}}];
  if(m==='exec' && p.command.includes('wifi7-status'))return [0,{code:0,stdout:raw}];
  if(m==='info')return [0,{frequency:5180,channel:36,country:'US',noise:-89}];
 }});
 try {
  await h.poll();
  const info=()=>Array.from(h.node.querySelectorAll('.wifi7-info-value'),e=>e.textContent);
  const values=()=>Array.from(h.node.querySelectorAll('.wifi7-card')[1].querySelectorAll('.wifi7-value'),e=>e.textContent);
  if(!ath)assert.equal(info()[0],`WM, DSP ${fw}\nWA Firmware Version: v2`);
  assert.deepEqual(info().slice(2),[ath?'Qualcomm QCN9274 × 3':'MediaTek MT7996',ath?'50.2 °C':'45 °C','5 GHz + 6 GHz']);
  assert.deepEqual(values().slice(3),['5180 MHz','-94 dBm','2','US']);
  raw=raw.replaceAll('time: 100 ms','time: 200 ms').replace('time: 10 ms','time: 30 ms').replace('time: 25 ms','time: 100 ms');
  await h.poll();
  const survey=values()[2];
  raw+='@@ hostapd other 0\nstate=ENABLED\nfreq=5200\nchan_util_avg=255\nbss[0]=other\nnum_sta[0]=5\n';
  await h.poll();
  assert.deepEqual([survey,values()[2],values()[5]],['20%','—','2'],'only current-channel survey and hostapd readings belong on this card');
  raw=raw.replace('freq=5200','freq=5180').replace('chan_util_avg=255','chan_util_avg=0').replace('num_sta[0]=5','num_sta[0]=0');
  await h.poll();assert.equal(values()[2],'0%');
  // netifd can report a stopped radio before iw and hostapd drop their readings.
  const active=values();
  up=false;await h.poll();
  assert.deepEqual(values(),Array(7).fill('—'),'disabled radio must clear all live metrics');
  up=true;await h.poll();assert.deepEqual(values(),active,'readings recover when the radio returns');
  raw=raw.replace('noise: -94','noise: 0').replace('num_sta[0]=2','num_sta[0]=0').replace('@@ temperature mt76 45000','@@ temperature mt76 0');
  await h.poll();assert.deepEqual(values().slice(3),['5180 MHz','-89 dBm','0','US']);
  if(!ath)assert.equal(info()[3],'0 °C');
  raw=raw.replace('num_sta[0]=0','num_sta[0]=bad').replace('6135 MHz','bad');
  await h.poll();assert.equal(values()[5],'—');assert.equal(info()[4],'—');
  raw='@@ devices 1\n';await h.poll();assert.deepEqual(info().slice(3),['—','—']);
  assert(!h.calls.some(c=>c.method==='assoclist'||c.params.command==='/usr/libexec/wifi7-status'));
  assert.deepEqual(h.writes(),[]);
 } finally {h.w.close();}
}
(async()=>{
 await radioDetails(false);await radioDetails(true);
 let now=0;
 const h=await boot({setup(w){w.performance.now=()=>now;}});
 try {
  const previous=h.mods.request.post;let generation=0,missing=false,additional='';
  h.mods.request.post=async(url,req)=>{
   const [,object,method,p]=req.params;
   if(object==='file'&&method==='exec'&&p.command==='/usr/libexec/wifi7-status-summary'){
    const stdout=missing?'':`@@ survey shared-mld 0\n`+[2412,5180,6135].map((f,i)=>`Survey data from shared-mld\n frequency: ${f} MHz [in use]\n channel active time: ${1000+generation*100} ms\n channel busy time: ${[0,200,500][i]+generation*[0,20,50][i]} ms\n`).join('')+additional;
    return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{code:0,stdout}]}))};
   }
   return previous(url,req);
  };
  const values=()=>[...h.node.querySelectorAll('.wifi7-card')].map(n=>n.querySelectorAll('.wifi7-value')[2].textContent);
  await h.poll();assert.deepEqual(values(),['—','—','—']);
  generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%']);
  missing=true;await h.poll();assert.deepEqual(values(),['—','—','—']);
  missing=false;generation++;await h.poll();assert.deepEqual(values(),['—','—','—']);
  generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%']);
  const visibility=value=>{
   Object.defineProperty(h.w.document,'visibilityState',{configurable:true,value});
   h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  };
  visibility('hidden');
  now+=600000;generation+=100;
  await h.poll();
  visibility('visible');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(values(),['—','—','—'],'do not average across a suspended page');
  now+=5000;generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%']);
  now+=600000;generation++;await h.poll();assert.deepEqual(values(),['—','—','—'],'discard stale deltas even without visibility events');
  now+=5000;generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%']);
  // A newly added BSS has no delta yet, unlike the existing same-channel BSS.
  additional='@@ survey guest 0\n frequency: 5180 MHz [in use]\n channel active time: 10 ms\n channel busy time: 1 ms\n';
  generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%'],'a new BSS must not erase a valid same-channel delta');
  additional='@@ hostapd guest 0\nfreq=5180\nchan_util_avg=   \n';
  generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%'],'blank utilization cannot replace a valid survey');
  additional='';
  generation=0;await h.poll();assert.deepEqual(values(),['—','—','—']);
  assert.equal(h.calls.filter(c=>c.method==='assoclist'||c.params.command==='/usr/libexec/wifi7-status').length,0);
  const states=()=>[...h.node.querySelectorAll('.wifi7-status-badge')];
  h.node.style.color='#333'; // Explicit theme baseline for unchanged neutral labels.
  function computedColor(node) {
   // jsdom leaves explicit `inherit` unresolved; follow the CSS inheritance chain.
   const color=h.w.getComputedStyle(node).color;
   return color==='inherit'||color===''?computedColor(node.parentElement):color;
  }
  function assertStates(labels) {
   assert.deepEqual(states().map(n=>n.textContent),labels);
   for(const state of states()) {
    const up=state.textContent==='↑Enabled';
    const color=h.w.getComputedStyle(state.firstChild).color;
    assert(up ? color.includes('--success') : color.includes('--cbi-text-color'),'theme-aware arrow color');
    assert.equal(computedColor(state.lastChild),up?'var(--success,light-dark(#15803d,#16a34a))':'rgb(51, 51, 51)','label computed color');
    assert.equal(h.w.getComputedStyle(state.firstChild).fontWeight,'600');
    assert.equal(state.firstChild.getAttribute('aria-hidden'),'true');
   }
  }
  const runtimePost=h.mods.request.post;
  assertStates(['↑Enabled','↑Enabled','↑Enabled']);
  h.mods.request.post=async(url,req)=>req.params[1]==='luci-rpc'&&req.params[2]==='getWirelessDevices'
   ? {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{radio0:{up:false,interfaces:[]}}]}))}
   : runtimePost(url,req);
  generation++;await h.poll();assertStates(['↓Disabled','—Unknown','—Unknown']);
  assert.equal(values()[0],'—');
  h.mods.request.post=runtimePost;
  generation++;await h.poll();assertStates(['↑Enabled','↑Enabled','↑Enabled']);
  assert.deepEqual(values(),['—','20%','50%'],'never average survey counters across a confirmed shutdown');
  generation++;await h.poll();assert.deepEqual(values(),['0%','20%','50%']);
  console.log('PASS three-band summary-only surveys, zero busy, delta units, reset/outage, no station scans');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
