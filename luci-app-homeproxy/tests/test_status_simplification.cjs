'use strict';
// Complete production status + native LuCI modules. Only RPC/files are fixtures.
const assert = require('assert/strict');
const {boot, tick} = require('../../tests/helpers/test_connection_lifecycle.cjs');
async function until(check) { const end=performance.now()+3000; while(!check()) { assert(performance.now()<end,'UI settled'); await new Promise(r=>setTimeout(r,5)); } }
(async()=>{
 const h=await boot();
 try {
  assert.equal(h.root().querySelector('h2')?.textContent, 'Service Status');
  assert.equal(h.root().querySelector('h2 + .cbi-map-descr')?.textContent, 'Test connections, update resources and view logs.');
  await h.settle({results:[]});
  h.button('Test all').click();await tick();
  assert.equal(h.pending.length,1);
  assert(h.button('Test all').disabled,'manual test stays disabled until RPC settles');
  await h.settle({results:[]});
  assert(!h.button('Test all').disabled);
  for(const button of h.root().querySelectorAll('button'))assert.equal(button.type,'button','status actions must not submit a containing form');
  assert.equal(h.root().querySelectorAll('textarea').length,1,'one selected-source log viewer');
  const source=()=>h.root().querySelector('select[aria-label="Log source"]');
  assert(source(),'accessible source selector');
  assert.equal(source().value,'homeproxy','orchestration log is the default source');
  assert.deepEqual([...source().options].map(o=>o.value),['homeproxy','sing-box-c','sing-box-s']);
  const logCalls=()=>h.calls.filter(c=>c.method==='log_read').map(c=>({type:c.p.type,offset:c.p.offset}));
  let held;
  h.log.text='line one\nline two\nline three';
  for(const poll of h.polls) await poll();
  assert.deepEqual(logCalls(),[{type:'homeproxy',offset:0}],'only the selected log is read, from the start');
  assert.equal(h.root().querySelector('textarea').value,'line one\nline two\nline three','first poll fills the viewer');
  assert(h.root().querySelector('[aria-label="Log level"]').hidden,'default orchestration source has no core log-level control');
  source().value='sing-box-c';source().dispatchEvent(new h.w.Event('change',{bubbles:true}));await tick();await tick();
  assert.equal(logCalls().at(-1).type,'sing-box-c','explicit client source reads its own log');
  assert.equal(logCalls().at(-1).offset,0,'a switched source restarts at offset zero');
  assert(!h.root().querySelector('[aria-label="Log level"]').hidden,'client source enables core log-level control');
  const area=()=>h.root().querySelector('textarea');
  area().focus();area().setSelectionRange(2,7,'backward');area().scrollTop=12;area().scrollLeft=6;
  const consumed=h.log.text.length;
  h.log.text+='\nnew';
  for(const poll of h.polls) await poll();
  assert.equal(logCalls().at(-1).offset,consumed,'poll asks only for the appended bytes');
  assert.equal(area().value,'line one\nline two\nline three\nnew','appended bytes extend the viewer');
  assert.equal(area().selectionStart,2);assert.equal(area().selectionEnd,7);assert.equal(area().selectionDirection,'backward');assert.equal(area().scrollTop,12);assert.equal(area().scrollLeft,6);
  source().value='homeproxy';source().dispatchEvent(new h.w.Event('change',{bubbles:true}));await tick();await tick();
  assert.equal(logCalls().at(-1).type,'homeproxy');
  assert(h.root().querySelector('[aria-label="Log level"]').hidden,'orchestration log has no core log-level control');
  source().value='sing-box-c';source().dispatchEvent(new h.w.Event('change',{bubbles:true}));await tick();await tick();
  assert.equal(logCalls().at(-1).type,'sing-box-c');
  assert(!h.root().querySelector('[aria-label="Log level"]').hidden,'client source restores core log-level control');
  assert.equal(h.root().querySelectorAll('select[aria-label="Log level"]').length,1);
  h.log.reply=()=>new Promise(r=>held=r);
  const pending=Promise.all(h.polls.map(f=>f()));await tick();
  const old=area(),n=logCalls().length;
  source().value='sing-box-s';source().dispatchEvent(new h.w.Event('change',{bubbles:true}));
  const before=old.value;
  for(const poll of h.polls) await poll();assert.equal(logCalls().length,n,'source switching keeps the in-flight lock');
  const map=h.mods.dom.findClassInstance(h.root());await map.reset();await tick();
  assert.equal(source().value,'sing-box-s','reset retains selected log source');
  assert.equal(logCalls().length,n,'reset keeps the in-flight lock');
  h.log.reply=null;h.log.text='server fresh';held(h.logBytes('STALE CLIENT'));await pending;await until(()=>area().value==='server fresh');
  assert.equal(old.value,before,'stale response cannot write detached textarea');
  assert.equal(logCalls().at(-1).type,'sing-box-s');
  const detached=h.root();detached.remove();await tick();assert.equal(h.polls.length,0);
  const fresh=await h.app.render();h.w.document.querySelector('#view').append(fresh);await tick();
  for(const poll of h.polls)await poll();assert.equal(h.root().querySelectorAll('textarea').length,1);assert.equal(h.polls.length,1);
  const table=h.root().querySelector('table');assert.equal(table.rows[0].cells.length,3,'URL merged into website name');
  assert.equal(table.style.width,'100%','connection and resource tables share the available width');
  assert.equal(table.style.tableLayout,'fixed','connection and resource tables use matching equal column tracks');
  assert.deepEqual(Array.from(table.rows).slice(1).map(row => {
   const link = row.cells[0].querySelector('a');
   return [link.textContent, link.href];
  }), [
   ['Baidu', 'https://www.baidu.com/'], ['Bilibili', 'https://www.bilibili.com/'],
   ['Google', 'https://www.google.com/'], ['YouTube', 'https://www.youtube.com/']
  ]);
  // A burst larger than the window keeps the newest bytes and shifts the caret.
  const viewer=()=>h.root().querySelector('textarea');
  const fill='a'.repeat(130000), dropped=fill.length+2000-131072;
  h.log.reply=()=>({status:'ok',reset:true,offset:fill.length,data:fill});
  for(const poll of h.polls)await poll();
  viewer().focus();viewer().setSelectionRange(1000,1000);
  h.log.reply=()=>({status:'ok',reset:false,offset:fill.length,data:'b'.repeat(2000)});
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value.length,131072,'viewer holds a bounded window');
  assert(viewer().value.endsWith('b'.repeat(2000)),'newest bytes survive the trim');
  assert.equal(viewer().selectionStart,1000-dropped,'a trimmed head shifts the caret by the dropped bytes');
  assert.equal(viewer().value[viewer().selectionStart],'a','the caret keeps its character');
  h.log.reply=()=>({status:'ok',reset:false,offset:132001,data:'\n'});
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value.length,131072,'terminating an oversized line must not empty a populated log');
  assert(viewer().value.endsWith('b'.repeat(2000)+'\n'));
  h.log.reply=()=>({status:'ok',reset:true,offset:10,data:'after\nclear'});
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value,'after\nclear','a truncated log replaces the buffer instead of appending');
  // A window starting exactly at a line boundary must not discard another line.
  const prefix='drop\n', retained='keep\n'+'x'.repeat(131067);
  h.log.reply=()=>h.logBytes(prefix+retained);
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value.length,131072,'keep the entire window when the cut follows a newline');
  assert(viewer().value.startsWith('keep\n'));
  const glyphs=Buffer.from('中😀');
  const result=(bytes, offset, cursor, reset=false)=>({status:'ok', reset, offset, cursor, data_b64:bytes.toString('base64')});
  h.log.reply=()=>result(glyphs.subarray(0,2),2,'partial',true);
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value,'Log is empty.','pending UTF-8 bytes are not rendered as replacement glyphs');
  h.log.reply=(type,offset,cursor)=>{
   assert.equal(offset,2);assert.equal(cursor,'partial');
   return result(glyphs.subarray(2),glyphs.length,'whole');
  };
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value,'中😀');
  const status=h.root().querySelector('.hp-runtime-log [role="status"]');
  const announcement=status.firstChild;
  const value=Object.getOwnPropertyDescriptor(h.w.HTMLTextAreaElement.prototype,'value');
  let reads=0;
  Object.defineProperty(viewer(),'value',{...value,get(){reads++;return value.get.call(this);}});
  h.log.reply=()=>result(Buffer.alloc(0),glyphs.length,'whole');
  for(const poll of h.polls)await poll();
  assert.equal(status.firstChild,announcement,'unchanged log does not replace the aria-live DOM');
  assert.equal(reads,0,'an idle poll must not read the entire textarea');
  delete viewer().value;
  h.log.reply=()=>result(Buffer.alloc(0),0,'empty',true);
  for(const poll of h.polls)await poll();
  assert.equal(viewer().value,'Log is empty.');
  h.log.reply=null;
  await h.mods.dom.findClassInstance(h.root()).reset();
  assert.equal(viewer().value,'Log is empty.','Reset preserves a known empty log before the next poll');
  console.log('PASS status: one selected log read by offset; appended bytes only; selection/scroll; switch+reset in-flight lock; stale reply isolation; reentry; linked website name');
 } finally {h.w.close();}
 for(const fault of ['cancel','changes','detach','revoked','mismatch','set','reload',null]) {
  const h=await boot();
  try {
   await h.settle({results:[]});
   const post=h.mods.request.post,sets=[],notes=[],applies=[];
   const reply=(req,body,code=0)=>({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[code,body]}))});
   let finish;
   h.mods.request.post=async(url,req)=>{
    const [,obj,method,p]=req.params;
    if(obj==='uci'&&method==='set') {
     sets.push([p.section,p.values.log_level]);
     await new Promise(resolve=>finish=resolve);
     return reply(req,{},fault==='set'?6:0);
    }
    if(obj==='uci'&&method==='get') return reply(req,{values:{config:{'.name':'config','.type':'homeproxy',log_level:fault==='mismatch'?'warn':'debug'},server:{'.name':'server','.type':'homeproxy'}}},fault==='reload'?6:0);
    if(obj==='uci'&&method==='changes') return reply(req,{changes:{
     homeproxy:[['set','config','log_level','debug']], network:[['set','lan','ipaddr','192.0.2.1']]
    }},fault==='changes'?6:0);
    return post(url,req);
   };
   if(fault==='cancel') {
    const indicators=h.w.document.createElement('div');indicators.id='indicators';h.w.document.body.prepend(indicators);
    h.mods.fs.exec_direct=async()=>h.w.JSON.parse('{"inbound_interfaces":["lan"]}');
    h.mods.request.request=async url=>{applies.push(url);return {status:204};};
   } else h.mods.ui.changes.apply=checked=>applies.push(checked);
   h.mods.ui.addNotification=(_title,body,severity)=>notes.push([body.textContent,severity]);
   const level=()=>h.root().querySelector('[aria-label="Log level"]');
   const change=(el,value)=>{el.value=value;el.dispatchEvent(new h.w.Event('change',{bubbles:true}));};
   change(h.root().querySelector('[aria-label="Log source"]'),'sing-box-c');await tick();
   h.mods.uci.set('homeproxy','server','enabled','1'); // Unrelated local draft.
   const area=h.root().querySelector('textarea');
   change(level(),'debug');await until(()=>finish);
   assert.deepEqual(sets,[['config','debug']]);
   assert(level().disabled);
   const pendingLevel=h.mods.uci.get('homeproxy','config','log_level');
   if(fault==='reload') {
    await h.mods.dom.findClassInstance(h.root()).reset();await tick();
    assert(level().disabled,'replacement viewer keeps the log level lock');
    change(h.root().querySelector('[aria-label="Log source"]'),'sing-box-s');
    assert.equal(level().value,'warn');
   }
   const reads=h.calls.filter(c=>c.method==='resources_get').length;
   if (fault==='detach' || fault==='revoked') {
    if (fault==='detach') h.root().remove();
    else h.w.L.hasViewPermission=()=>false;
    finish(); await until(()=>!h.app.logSession.savingLevel);
    assert.deepEqual(applies,[],'a late save must not apply after navigation or permission loss');
    assert.deepEqual(notes,[]);
    continue;
   }
   if(fault==='cancel') {
    finish();await until(()=>applies.length||h.w.document.body.textContent.includes('Connectivity change'));
    assert.deepEqual(applies,[],'a new network change must trigger the native connectivity warning');
    const cancel=[...h.w.document.querySelectorAll('button')].find(b=>b.textContent==='Cancel');
    cancel.click();await tick();assert.deepEqual(applies,[]);
    assert.equal(h.w.document.querySelector('[data-indicator="uci-changes"]').textContent,'Unsaved Changes: 2');
    assert.equal(h.mods.ui.changes.changes.homeproxy[0][3],'debug');
    continue;
   }
   finish();await until(()=>notes.length||applies.length);
   assert.deepEqual(applies,fault?[]:[true],'apply only a verified log level');
   assert.equal(pendingLevel,'warn','pending log level must not leak into the shared UCI cache');
   assert.deepEqual(notes,fault?[['Unable to verify the saved entry. Reload the page before retrying.','error']]:[]);
   assert.equal(h.mods.uci.get('homeproxy','config','log_level'),fault?'warn':'debug');
   assert.equal(h.mods.uci.get('homeproxy','server','enabled'),'1');
   assert.equal(h.calls.filter(c=>c.method==='resources_get').length,reads,'saving log level should not re-fetch resource status');
   if(fault==='reload') {
    assert.equal(level().value,'warn','client failure must not change server log level');
    change(h.root().querySelector('[aria-label="Log source"]'),'sing-box-c');
   } else assert.equal(h.root().querySelector('textarea'),area,'changing level does not redraw the status page');
   assert.equal(level().disabled,!!fault);
   assert.equal(level().selectedOptions[0].textContent,fault?'Status unavailable':'Debug');
  } finally {h.w.close();}
 }
 console.log('PASS log level: isolated write, verified apply, set/read/mismatch failures, source switch and Reset');
 const revoked=await boot();
 try {
  await revoked.settle({results:[]});
  revoked.w.L.hasViewPermission=()=>false;
  revoked.button('Clean log').click();
  revoked.button('Update resources').click();
  await tick(); await tick();
  assert.deepEqual(revoked.calls.filter(c=>['log_clean','resources_update'].includes(c.method)),[]);
 } finally {revoked.w.close();}
 const ro=await boot([],{}, {readonly:true});
 try {
  await ro.settle({results:[]});
  assert(ro.button('Clean log').disabled,'readonly cannot clear logs');
  assert(ro.root().querySelector('[aria-label="Log level"]').disabled,'readonly cannot change log level');
  assert(!ro.root().querySelector('[aria-label="Log source"]').disabled,'readonly can inspect all sources');
  assert(!ro.button('Test all').disabled,'readonly may test connectivity');
  assert(ro.button('Update resources').disabled,'readonly cannot mutate resources');
  assert.equal([...ro.root().querySelectorAll('.hp-resources button')].filter(b=>['Download','Remove','Retry'].includes(b.textContent)).length,0,'status does not duplicate dashboard management');
  assert(ro.root().querySelector('.hp-resources a[href$="/client"]'),'status links to client dashboard');
  console.log('PASS status readonly: inspect logs/connectivity, no level/clean/resource writes; dashboard summary links to client');
 } finally {ro.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
