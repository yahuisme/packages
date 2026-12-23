'use strict';
const assert=require('assert/strict');
const {pageBoot,tick}=require('./helpers/test_page_lifecycle.cjs');
const {walk}=require('./homeproxy-editor-parity.cjs');
(async()=>{
 const h=await pageBoot('node');
 try {
  const grid=walk(h.map).find(o=>o.option==='_test_latency').section;
  const calls=[],progress=[];let active=0;
  const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   const [,obj,method,p]=req.params;
   if(method!=='node_latency_test')return post(url,req);
   calls.push([...p.nodes]);assert.equal(active++,0,'batches remain sequential');
   await tick();active--;
   return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{results:p.nodes.map(node=>({node,state:'timeout',status:'timeout'}))}]}))};
  };
  const nodes=Array.from({length:35},(_,i)=>'n'+i);
  const get=h.mods.uci.get;
  let reads=0;
  h.mods.uci.get=function(...args){
   if(args[1]==='n1' && args[2]==='address') reads++;
   return get.apply(this,args);
  };
  const find=h.map.findElement;
  let searches=0;
  h.map.findElement=function(...args){searches++;return find.apply(this,args);};
  await grid.handleNodeLatencyTests(nodes,(done,total)=>progress.push([done,total]));
  h.map.findElement=find;
  h.mods.uci.get=get;
  assert.equal(reads,2,'fingerprint once on start and once on response, not again on write');
  assert.equal(searches,0,'latency updates must not search the map per node');
  assert.deepEqual(calls.map(c=>c.length),[16,16,3],'one 5-second backend wave per RPC, not all nodes');
  assert.deepEqual(calls.flat(),nodes);
  assert.deepEqual(progress,[[0,35],[16,35],[32,35],[35,35]]);
  const row=h.root().querySelector('[data-sid="n1"]');
  const button=Array.from(row.querySelectorAll('button')).find(b=>b.textContent==='Test');
  assert(button,'actual per-row Test button');
  let release;
  h.mods.request.post=async(url,req)=>{
   if(req.params[2]!=='node_latency_test')return post(url,req);
   calls.push(Array.from(req.params[3].nodes));
   await new Promise(resolve=>release=resolve);
   return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{results:[{node:'n1',state:'timeout',status:'timeout'}]}]}))};
  };
  button.click();
  const deadline=performance.now()+3000;
  while(!release){assert(performance.now()<deadline,'row click dispatches');await new Promise(r=>setTimeout(r,5));}
  try {
   assert.deepEqual(calls.at(-1),['n1'],'native click must send the section ID, not its MouseEvent');
   assert(button.disabled,'row action disabled while its request is pending');
   // A bulk run started during the row test must only probe the other nodes.
   const beforeOverlap=calls.length;
   const held=h.mods.request.post;
   h.mods.request.post=async(url,req)=>{
    if(req.params[2]!=='node_latency_test')return post(url,req);
    calls.push(Array.from(req.params[3].nodes));
    return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{results:[]}]}))};
   };
   await grid.handleNodeLatencyTests(['n1','n2','n1']);
   h.mods.request.post=held;
   assert.deepEqual(calls.slice(beforeOverlap),[['n2']]);
   assert(button.disabled,'overlap cannot release the pending row');
  } finally { release(); }
  while(!row.textContent.includes('Timeout')){assert(performance.now()<deadline,'requested row receives its own result');await new Promise(r=>setTimeout(r,5));}
  assert(!button.disabled,'row action recovers after request');
  release=null;
  const uci=h.mods.uci;
  const state=()=>grid.getNodeLatencyRowState('n1').state;
  uci.set('homeproxy','n1','label','renamed');await h.map.reset();
  assert.equal(state(),'timeout','non-connection changes preserve results');
  uci.set('homeproxy','n1','address','replacement.example.invalid');await h.map.reset();
  assert.equal(state(),'untested','a reused section ID is not a connection identity');
  const late=grid.handleNodeLatencyTest('n1');
  await tick();assert(release);
  uci.set('homeproxy','n1','port','1081');await h.map.reset();
  assert.equal(state(),'untested');
  h.app.node_latency_row_state.set('n1','success',{latency_ms:17});
  release();await late;
  assert.equal(state(),'success','a late timeout cannot overwrite a new result');
  release=null;
  const duringLoad=grid.handleNodeLatencyTest('n1');
  await tick();assert(release);
  // Subscription refresh installs a new UCI snapshot before the async map redraw.
  const base=h.mods.uci.state.values.homeproxy;
  const previous=base.n1;
  base.n1={...previous,tls:'1'};
  release();await duringLoad;
  assert.equal(state(),'untested','a reply during reload must release the old test state');
  base.n1=previous;
  await h.map.reset();assert.equal(state(),'untested','restoring the old settings cannot revive a pending test');
  release=null;
  const before=calls.length,pending=grid.handleNodeLatencyTests(nodes);
  const detachDeadline=performance.now()+3000;
  while(!release){assert(performance.now()<detachDeadline,'detached test reaches the first RPC');await tick();}
  h.root().remove();await tick();
  const releaseFirst=release;
  h.mods.request.post=async(url,req)=>{
   if(req.params[2]!=='node_latency_test')return post(url,req);
   calls.push(Array.from(req.params[3].nodes));
   return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{results:[]}]}))};
  };
  releaseFirst();await pending;
  assert.deepEqual(calls.slice(before).map(c=>c.length),[16],'detached page cannot send more latency batches');
  console.log('PASS: sequential 16/16/3 batches with progress; actual row Test click sends n1 and updates its row');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
