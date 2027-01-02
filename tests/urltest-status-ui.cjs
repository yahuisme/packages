'use strict';
const assert=require('assert/strict');
const {pageBoot,tick}=require('./helpers/test_page_lifecycle.cjs');
(async()=>{
 const h=await pageBoot('client', {}, { with_clash_api:false, values:{config:{main_node:'urltest'}} });
 try {
  let current;
  h.setHandler((obj,method)=>{
   if(obj==='service') return {homeproxy:{instances:{'sing-box-c':{running:true}}}};
   if(method==='current_node_get') return current;
  });
  const status=()=>h.root().querySelector('#service_status');
  for(const [response,label] of [
   [{mode:'urltest',active:{id:'urltest'},error:'clash_api_unavailable'},'URLTest: Status unavailable'],
   [{mode:'urltest',active:{id:'urltest'},error:'missing_current_proxy'},'URLTest: Waiting for node selection'],
   [{mode:'urltest',active:{id:null,label:'removed-tag'},error:null},'URLTest: Unavailable node: removed-tag'],
   [{mode:'urltest',active:{id:'n1',label:'Fixture'},error:null},'URLTest:'],
  ]){
   current=response;await Promise.all(h.polls().map(f=>f()));await tick();
   assert(status().textContent.includes(label),status().textContent);
   assert(!status().textContent.includes('Invalid node'));
   const children=[...status().childNodes];
   await Promise.all(h.polls().map(f=>f()));await tick();
   assert(children.every((c,i)=>c===status().childNodes[i]),'equal error state must preserve DOM');
  }
  const main = h.map.lookupOption('main_node', 'config')[0];
  const poll = async response => {
   current = response;
   await Promise.all(h.polls().map(f => f())); await tick();
  };
  main.getUIElement('config').setValue('urltest');
  await poll({mode:'n1'});
  assert(!status().textContent.includes('URLTest:'), 'draft URLTest must not stand in for another live mode');
  main.getUIElement('config').setValue('n1');
  await poll({mode:'urltest',active:{id:'n1',label:'Fixture'}});
  assert(status().textContent.includes('URLTest:'), 'a non-URLTest draft must not hide live selection');
  await poll({mode:'urltest',selected:true,active:{id:null,label:'<live> outbound',type:null}});
  assert.match(status().textContent, /URLTest: <live> outbound/);
  assert(!status().textContent.includes('Unavailable node') && !status().querySelector('live'),
   'confirmed runtime membership displays the literal live tag');
  const longName = 'A'.repeat(100);
  await poll({mode:'urltest',selected:true,active:{id:null,label:longName}});
  const selected = status().querySelector('em strong');
  assert(selected.textContent.endsWith(longName));
  assert.equal(selected.closest('[style*="overflow-wrap"]')?.style.overflowWrap, 'anywhere', 'long names wrap inside status');
  await poll({mode:null,error:'runtime_unavailable'});
  assert(!status().textContent.includes('URLTest:'), 'unknown reply must not retain stale selection');
  assert.match(status().textContent, /Current node status unavailable/);
  assert.equal(status().querySelector('strong').textContent, 'RUNNING', 'unknown mode does not mean stopped');
  const requests = h.calls.filter(call => call.method === 'current_node_get');
  assert(requests.length > 0 && requests.every(call => call.p.urltest_only === true),
   'poll must request the live URLTest-only fast path');
  console.log('PASS: live mode transitions independent of the draft, unavailable/waiting/missing-reference/live states and stable DOM');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
