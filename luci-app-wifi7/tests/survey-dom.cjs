// Real LuCI view and RPC; survey transport fixture only, no wireless writes.
const assert=require('assert/strict');
const {boot}=require('./integration.cjs');
(async()=>{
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
  await h.poll();assertStates(['↓Disabled','—Unknown','—Unknown']);
  h.mods.request.post=runtimePost;
  await h.poll();assertStates(['↑Enabled','↑Enabled','↑Enabled']);
  console.log('PASS three-band summary-only surveys, zero busy, delta units, reset/outage, no station scans');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
