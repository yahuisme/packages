// Complete node view and native LuCI; only RPC transport is a fixture.
const assert = require('assert/strict');
process.env.PACKAGES_ROOT = require('path').resolve(__dirname, '..');
const { pageBoot, tick } = require('./helpers/test_page_lifecycle.cjs');
const watchdog = setTimeout(() => { console.error('FAIL node source UI stalled'); process.exit(1); }, 15000);
async function until(predicate) {
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail('node source UI did not settle');
}
(async () => {
 const h = await pageBoot('node');
 try {
  const uci = h.mods.uci;
  const hash = h.mods.homeproxy.calcStringMD5('https://example.invalid/sub');
  uci.add('homeproxy', 'node', 'subnode');
  for (const [key,value] of Object.entries({ type:'socks',label:'Subscription node',address:'example.invalid',port:'1080',grouphash:hash })) uci.set('homeproxy','subnode',key,value);
  uci.set('homeproxy','subscription','subscription_url',['https://example.invalid/sub#' + encodeURIComponent('<img src=x onerror=alert(1)> 中文')]);
  const md5=h.mods.homeproxy.calcStringMD5;
  let hashes=0;
  h.mods.homeproxy.calcStringMD5=function(url){hashes++;return md5.call(this,url);};
  await h.map.load(); await h.map.reset();
  h.mods.homeproxy.calcStringMD5=md5;
  assert.equal(hashes,1,'load and render share one parse of the changed URL');

  const options = section => section.children.flatMap(option => option.subsection ? options(option.subsection) : option.children?.length ? options(option) : [option]);
  const schedule=options(h.map).find(option=>option.option==='auto_update_time');
  assert(schedule,'cron field retained');
  for(const key of ['auto_update','auto_update_time']) {
   const option=options(h.map).find(option=>option.option===key);
   assert.equal(option.tab,'subscription',key+' belongs directly to the subscription tab');
   assert.equal(h.root().querySelector('[data-name="'+key+'"]').closest('details'),null,key+' is not folded into advanced settings');
  }
  const subscriptionOptions=Array.from(schedule.section.children).filter(o=>o.tab==='subscription').map(o=>o.option);
  assert.deepEqual(subscriptionOptions.slice(0,3),['auto_update','auto_update_time','update_via_proxy'],'schedule controls lead the subscription form');
  h.mods.uci.set('homeproxy','subscription','auto_update_time','17 3 * * 2');
  h.mods.uci.set('homeproxy','subscription','auto_update','0');
  await h.map.load();await h.map.reset();
  assert(!schedule.isActive('subscription'),'auto-update off hides cron field');
  await schedule.parse('subscription');
  await h.map.parse();
  assert.equal(h.mods.uci.get('homeproxy','subscription','auto_update_time'),'17 3 * * 2');
  const autoUpdate=options(h.map).find(option=>option.option==='auto_update');
  autoUpdate.getUIElement('subscription').setValue('1');h.map.checkDepends();
  assert(schedule.isActive('subscription'),'enabling auto-update reveals the top-level cron field');
  schedule.getUIElement('subscription').setValue('99 * * * *');schedule.triggerValidation('subscription');
  await assert.rejects(h.map.parse(),/invalid/i,'top-level cron field keeps native validation');
  schedule.getUIElement('subscription').setValue('  17\t*/3\u00a0 *  * * ');schedule.triggerValidation('subscription');
  await h.map.parse();
  assert.equal(uci.get('homeproxy','subscription','auto_update_time'),'17 */3 * * *','persist the same ASCII fields accepted by init');
  schedule.getUIElement('subscription').setValue('23 4 * * 1');schedule.triggerValidation('subscription');
  await h.map.parse();
  assert.equal(h.mods.uci.get('homeproxy','subscription','auto_update_time'),'23 4 * * 1');
  autoUpdate.getUIElement('subscription').setValue('0');h.map.checkDepends();await h.map.parse();
  assert.equal(h.mods.uci.get('homeproxy','subscription','auto_update_time'),'23 4 * * 1','disabled schedule keeps its last value');
  assert.equal(h.root().querySelector('details'),null,'subscription settings stay directly visible');
  for(const key of ['user_agent','allow_insecure','packet_encoding']) {
   assert(options(h.map).some(o=>o.option===key&&o.tab==='subscription'),key+' belongs directly to the subscription tab');
   assert(!h.root().querySelector('[data-name="'+key+'"]').classList.contains('hidden'));
  }
  const sources = () => h.root().querySelector('.hp-node-source select');
  const names = () => [...h.root().querySelectorAll('.cbi-tabmenu > li')].map(el=>el.dataset.tab);
  assert.deepEqual(names(), ['node','subscription'], 'fixed navigation must not grow subscription tabs');
  assert(sources(), 'native source selector must render beside a single node grid');
  assert.equal(h.root().querySelectorAll('.hp-node-list').length, 1);
  assert.equal(sources().options[1].textContent, '<img src=x onerror=alert(1)> 中文');
  assert.equal(h.root().querySelectorAll('.hp-node-source img').length,0,'source labels are literal');
  const row = id => h.root().querySelector('[data-sid="'+id+'"]');
  const visible = id => !!row(id); // No DOM at all for other sources.
  assert(visible('n1')); assert(!visible('subnode'));
  const choose = async value => { sources().value=value; sources().dispatchEvent(new h.w.Event('change',{bubbles:true})); await tick(); };
  const urls=options(h.map).find(o=>o.option==='subscription_url');
  const urlWidget=urls.getUIElement('subscription');
  urlWidget.setValue(['https://example.invalid/unsaved#literal']);
  const originalRow=row('n1');
  const addName=h.root().querySelector('.cbi-section-create-name');addName.value='next_manual';
  const oldField=originalRow.querySelector('[data-idref]');
  assert(h.mods.dom.findClassInstance(oldField));
  await choose(hash);
  assert(!originalRow.isConnected,'inactive rows must be released, not hidden');
  assert.equal(h.mods.dom.data(oldField),undefined,'switch releases LuCI registry entries');
  assert.equal(urls.getUIElement('subscription'),urlWidget,'source switch preserves unsaved native widget identity');
  assert.deepEqual(Array.from(urls.formvalue('subscription')),['https://example.invalid/unsaved#literal'],'source switch retains unsaved form edits');
  urlWidget.setValue(['https://example.invalid/sub#' + encodeURIComponent('<img src=x onerror=alert(1)> 中文')]);
  assert(!visible('n1')); assert(visible('subnode'));
  assert.equal(h.root().querySelector('.cbi-section-create').style.display,'none','subscription source cannot add/import');
  assert(!row('subnode').querySelector('.cbi-button-remove'),'subscription rows cannot be deleted individually');
  await choose('');assert.equal(h.root().querySelector('.cbi-section-create-name').value,'next_manual');
  await choose(hash);
  await h.map.reset();
  assert.equal(sources().value,hash,'source survives native Map.reset');
  assert(visible('subnode')); assert(!visible('n1'));
  h.app.node_latency_row_state.set('subnode','success',{latency_ms:23});
  await h.map.reset();
  assert(row('subnode').textContent.includes('23'),'latency state retained across resets');
  const actions=h.root().closest('#view').querySelector('.cbi-page-actions');
  h.root().remove();await tick();const fresh=await h.app.render(['homeproxy', await h.mods.homeproxy.getBuiltinFeatures()]);h.w.document.querySelector('#view').append(fresh);
  await until(()=>actions.querySelector('.hp-bulk-latency-test'));
  const calls=[];const original=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{ if(req.params[2]==='node_latency_test')calls.push(req.params[3].nodes);return original(url,req); };
  await choose(hash); assert.equal(sources().value,hash); assert(!visible('n1'), 'fresh source hides manual row'); actions.querySelector('.hp-bulk-latency-test').click();
  await until(()=>calls.length);
  assert.deepEqual(Array.from(calls[0]),['subnode'],'bulk test only selected source');
  const currentMap=h.mods.dom.findClassInstance(h.root());
  const grid=options(currentMap).find(o=>o.option==='_test_latency').section;
  for(const [state,result,text] of [['testing',null,'Testing'],['success',{latency_ms:0},'0 ms'],['timeout',null,'Timeout'],['error',{error:{code:'rpc_failed'}},'RPC failed']]) {
   h.app.node_latency_row_state.set('subnode',state,result);grid.refreshNodeLatencyRow('subnode');
   assert(row('subnode').textContent.includes(text),'live latency refresh '+state);
  }
  h.root().querySelector('.cbi-tabmenu [data-tab="subscription"] a').click();await tick();
  assert.equal(actions.querySelector('.hp-bulk-latency-test').style.display,'none');
  h.root().querySelector('.cbi-tabmenu [data-tab="node"] a').click();await tick();
  assert.equal(actions.querySelector('.hp-bulk-latency-test').style.display,'');
  uci.set('homeproxy','subscription','subscription_url',[]);await h.mods.dom.findClassInstance(h.root()).reset();
  assert.equal(sources().value,'','removed source falls back to manual nodes');
  for(const tab of ['subscription','node']) {
   h.root().querySelector(`.cbi-tabmenu [data-tab="${tab}"] a`).click();await tick();
   assert.equal(actions.querySelector('.hp-bulk-latency-test').style.display,tab==='node'?'':'none','rebind on Reset');
  }
  assert(visible('n1'));assert(!visible('subnode'));
  // Exercise LuCI's real TableSection sorter, including its UCI move calls.
  const emptyHash = h.mods.homeproxy.calcStringMD5('https://example.invalid/empty');
  uci.set('homeproxy','subscription','subscription_url',['https://example.invalid/sub#Subscribed','https://example.invalid/empty#Empty']);
  for (const [id,values] of Object.entries({
   n2:{label:'A manual',address:'a.invalid',port:'80'},
   subnode2:{label:'Z subscribed',address:'z.invalid',port:'9000',grouphash:hash}
  })) {
   uci.add('homeproxy','node',id);
   for (const [key,value] of Object.entries({type:'socks',...values})) uci.set('homeproxy',id,key,value);
  }
  await currentMap.load();await currentMap.reset();
  assert.equal(grid.handleSort,h.mods.form.TableSection.prototype.handleSort,'use unchanged native sorter');
  // jsdom has no animation frames; run the native queued DOM/UCI work next turn.
  h.w.requestAnimationFrame = callback => setImmediate(callback);
  const move = currentMap.data.move;
  currentMap.data.move = function(config,sid,reference,...rest) {
   assert(sid && reference,'sort must never move a placeholder/null section');
   assert.equal(uci.get(config,sid,'.type'),'node');
   assert.equal(uci.get(config,reference,'.type'),'node');
   return move.call(this,config,sid,reference,...rest);
  };
  async function sortSource(value,expectedVisible) {
   await choose(value);
   assert.equal(actions.querySelector('.hp-bulk-latency-test').disabled, !expectedVisible.length,
    'test action follows the selected list, including empty subscriptions');
   const table = h.root().querySelector('.hp-node-list table');
   const header = table.querySelector('tr.cbi-section-table-titles');
   const rows = () => [...table.querySelectorAll('tbody tr[data-sid]')];
   const ids = rows().map(row=>row.dataset.sid).sort();
   for (const key of ['address','port']) {
    const index = [...header.children].findIndex(cell=>cell.textContent.toLowerCase()===key);
    assert(index>0,'address/port exercise a nonzero native column');
    const th = header.children[index];
    th.removeAttribute('data-sort-direction');
    // A direct call exposes native exceptions rather than swallowing them in UI handlers.
    assert.doesNotThrow(()=>grid.handleSort({target:th,currentTarget:header}),key+' native sort');
    await until(()=>th.getAttribute('data-sort-direction')==='desc');
    const ascending = rows().map(row=>row.dataset.sid);
    const expected = [...ascending].sort((a,b)=>h.w.L.naturalCompare(uci.get('homeproxy',a,key),uci.get('homeproxy',b,key)));
    assert.deepEqual(ascending,expected,key+' ascending order');
    th.click();
    await until(()=>th.getAttribute('data-sort-direction')==='asc');
    const descending = [...ascending].sort((a,b)=>-h.w.L.naturalCompare(uci.get('homeproxy',a,key),uci.get('homeproxy',b,key)));
    assert.deepEqual(rows().map(row=>row.dataset.sid),descending,key+' native click descending');
    assert.deepEqual(rows().map(row=>row.dataset.sid).sort(),ids,'sort preserves real rows');
    assert.deepEqual(ids,expectedVisible,'sort only receives current source rows');
    assert.equal(table.querySelectorAll('tr.cbi-section-table-row:not([data-sid])').length,0,'no false sortable rows');
   }
   assert.equal(table.querySelectorAll('tr.placeholder').length,expectedVisible.length?0:1);
  }
  await sortSource('',['n1','n2']);
  await sortSource(hash,['subnode','subnode2']);
  await sortSource(emptyHash,[]);
  await choose('');
  const bulk = actions.querySelector('.hp-bulk-latency-test');
  assert(!bulk.disabled, 'switching back restores the action');
  let finish;
  h.mods.request.post=async(url,req)=>{
   if(req.params[2]==='node_latency_test') await new Promise(resolve=>finish=resolve);
   return original(url,req);
  };
  bulk.click(); await until(()=>finish);
  await choose(emptyHash); finish(); await until(()=>!bulk.classList.contains('spinning'));
  assert(bulk.disabled, 'completion must not re-enable an empty list');
  h.mods.request.post=original;
  await choose('');
  for (const node of uci.sections('homeproxy','node')) uci.remove('homeproxy',node['.name']);
  await currentMap.reset();
  assert(actions.querySelector('.hp-bulk-latency-test').disabled, 'empty after reset');
  const emptyTable=h.root().querySelector('.hp-node-list table');
  assert.equal(emptyTable.querySelectorAll('[data-sid]').length,0);
  assert.equal(emptyTable.querySelectorAll('tr.cbi-section-table-row').length,0,'native empty placeholder is not a sortable row');
  for (const th of emptyTable.querySelectorAll('th[data-sortable-row]')) {
   const before=th.getAttribute('data-sort-direction');th.click();
   await until(()=>th.getAttribute('data-sort-direction')!==before);
  }
  assert.equal(emptyTable.querySelectorAll('tbody tr').length,1,'empty sorting keeps exactly one placeholder');
  console.log('PASS native address/port sort and header clicks: manual/subscribed/source-empty/all-empty, real order, no false UCI rows; source/reset/bulk acceptance');
 } finally { h.w.close(); }
 // Measure the work before the native renderer, not just final visibility.
 const large=await pageBoot('node');
 try {
  const {uci,homeproxy}=large.mods;
  const urls=[0,1,2].map(i=>'https://example.invalid/sub'+i);
  const groups=urls.map(url=>homeproxy.calcStringMD5(url));
  uci.set('homeproxy','subscription','subscription_url',urls);
  const ids=Array.from({length:30},(_,i)=>'sub'+i);
  ids.forEach((id,i)=>{
   uci.add('homeproxy','node',id);
   const values={type:'socks',address:'example.invalid',port:'1080',grouphash:groups[i%3]};
   for(const [k,v] of Object.entries(values))uci.set('homeproxy',id,k,v);
  });
  const grid=large.map.lookupOption('_node','subscription')[0].subsection;
  const rendered=[],native=grid.renderUCISection;
  grid.renderUCISection=function(id){rendered.push(id);return native.call(this,id);};
  await large.map.load();await large.map.reset();
  const rows=()=>[...large.root().querySelectorAll('.hp-node-list tr[data-sid]')].map(r=>r.dataset.sid);
  assert.deepEqual(rendered.splice(0),['n1']);assert.deepEqual(rows(),['n1']);
  const select=large.root().querySelector('.hp-node-source select');
  const choose=i=>{select.value=groups[i]||'';select.dispatchEvent(new large.w.Event('change',{bubbles:true}));};
  choose(0);choose(2);await tick();
  const selected=ids.filter((_,i)=>i%3===2);
  assert.deepEqual(rendered.splice(0),selected,'rapid changes must not render stale rows');
  assert.deepEqual(rows(),selected);
  choose(-1);await tick();assert.deepEqual(rows(),['n1']);
  assert.equal(uci.get('homeproxy','sub2','label'),undefined,'fallback labels do not stage writes');
  console.log('PASS 31 nodes: only 1/10/1 native rows on manual → selected source → manual; no hidden rows');
 }finally{large.w.close();}
 const md5=value=>require('crypto').createHash('md5').update(value).digest('hex');
 const urls=['https://empty.invalid/sub','https://first.invalid/sub','https://second.invalid/sub'];
 const first=md5(urls[1]),second=md5(urls[2]);
 for(const readonly of [false,true]) {
  const h=await pageBoot('node',{}, {readonly,values:{
   subscription:{subscription_url:urls},
   first:{'.type':'node',type:'socks',address:'first.invalid',port:'1080',grouphash:first},
   second:{'.type':'node',type:'socks',address:'second.invalid',port:'1080',grouphash:second}
  }});
  try {
   const source=()=>h.root().querySelector('.hp-node-source select');
   assert.equal(source().value,first,'initial source skips empty subscriptions and selects first populated group');
   assert.equal(h.root().querySelector('[data-sid="first"]').style.display,'');
   const select=value=>{source().value=value;source().dispatchEvent(new h.w.Event('change',{bubbles:true}));};
   select('');await h.map.reset();assert.equal(source().value,'','manual choice survives reset with populated subscriptions');
   select(second);await h.map.reset();assert.equal(source().value,second,'explicit subscription choice survives reset');
   h.mods.uci.set('homeproxy','subscription','subscription_url',urls.slice(0,2));
   await h.map.reset();assert.equal(source().value,first,'deleted source falls back to another populated subscription');
   h.mods.uci.set('homeproxy','subscription','subscription_url',[]);await h.map.reset();assert.equal(source().value,'','no subscriptions falls back to manual');
  }finally{h.w.close();}
 }
 console.log('PASS initial populated subscription priority, empty group skip, manual/explicit selection retention, deleted-source fallback and readonly');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>clearTimeout(watchdog));
