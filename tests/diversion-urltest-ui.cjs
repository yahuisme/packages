'use strict';
const assert=require('node:assert/strict');
const {pageBoot}=require('./helpers/test_page_lifecycle.cjs');
const {walk}=require('./homeproxy-editor-parity.cjs');
const watchdog=setTimeout(()=>{console.error('FAIL diversion URLTest gate stalled');process.exit(1);},45000);
(async()=>{
 const h=await pageBoot('client',{}, {values:{
  diversion:{direct_list:'existing.example\n',proxy_list:''},
  n2:{'.type':'node',type:'socks',label:'<img src=x onerror=evil()> & node',address:'other.invalid',port:'1080'},
  route_test:{'.type':'domain_route',enabled:'1',label:'Independent group',node:'urltest',urltest_nodes:['n1','n2'],domain_list:'route.example\n',urltest_interrupt_exist_connections:'1'}
 }});
 try{
  const grid=walk(h.map).find(o=>o.option==='label'&&o.section.sectiontype==='domain_route').section;
  assert(grid.children.find(o=>o.option==='node').keylist.includes('urltest'),'Independent URLTest is an available diversion target');
  const persisted=JSON.parse(JSON.stringify(Object.fromEntries(h.mods.uci.sections('homeproxy').map(s=>[s['.name'],s]))));
  const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   const[,object,method,p]=req.params;let value;
   if(object==='uci'&&method==='get')value={values:persisted};
   else if(object==='uci'&&method==='set'){Object.assign(persisted[p.section],p.values);value={};}
   else if(object==='uci'&&method==='delete'){for(const key of p.options||[])delete persisted[p.section][key];value={};}
   else return post(url,req);
   return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,value]}))};
  };
  await grid.renderMoreOptionsModal('route_test');
  const modal=grid.getActiveModalMap().closest('.modal');
  assert(modal.classList.contains('hp-diversion-modal'),'Diversion modal has local tablet-width bound');
  assert(modal.querySelector('style').textContent.includes('max-width: 100%'));
  const map=h.mods.dom.findClassInstance(grid.getActiveModalMap());
  const fields=walk(map),field=name=>fields.find(o=>o.option===name);
  const choices=field('urltest_nodes');assert(choices&&choices.retain&&choices.modalonly);
  assert(choices.isActive('route_test'));assert(field('urltest_interrupt_exist_connections').isActive('route_test'));
  choices.getUIElement('route_test').setValue([]);
  choices.triggerValidation('route_test');
  await assert.rejects(()=>map.save(null,true),/Select at least one available URLTest node/);
  assert.equal(choices.validate('route_test'),'Select at least one available URLTest node.');
  choices.getUIElement('route_test').setValue(['missing']);
  assert.equal(choices.validate('route_test'),'Select at least one available URLTest node.');
  choices.getUIElement('route_test').setValue(['n1','n2']);
  assert.equal(choices.validate('route_test',''),true,'Empty add-item control must not invalidate selected nodes');
  assert(!grid.getActiveModalMap().querySelector('img'),'Node labels are text, not markup');
  choices.getUIElement('route_test').setValue(['n2']);choices.triggerValidation('route_test');
  await map.save(null,true);
  assert.deepEqual(Array.from(persisted.route_test.urltest_nodes),['n2']);
  assert.equal(persisted.route_test.node,'urltest');
  assert.equal(persisted.route_test.urltest_interrupt_exist_connections,'1');
  h.mods.ui.hideModal();await h.map.load();await h.map.reset();
  await h.map.save(null,true);
  assert.deepEqual(Array.from(persisted.route_test.urltest_nodes),['n2'],'Parent save retains members after modal closes');
  await grid.renderMoreOptionsModal('route_test');
  const modalNode=grid.getActiveModalMap(), draft=h.mods.dom.findClassInstance(modalNode);
  const draftFields=walk(draft),list=draftFields.find(o=>o.option==='_domain_list');
  const label=draftFields.find(o=>o.option==='label');
  const target=draftFields.find(o=>o.option==='node');
  const unrelated=h.map.lookupOption('routing_port','config')[0];
  unrelated.getUIElement('config').setValue('53,443');unrelated.triggerValidation('config');
  label.getUIElement('route_test').setValue('Discarded label');label.triggerValidation('route_test');
  target.getUIElement('route_test').setValue('n1');target.triggerValidation('route_test');draft.checkDepends();
  list.getUIElement('route_test').setValue('sub.existing.example\n');list.triggerValidation('route_test');
  await assert.rejects(draft.save(null,true),/conflicts/);
  assert.equal(persisted.route_test.domain_list,'route.example\n');
  const dismiss=Array.from(modalNode.closest('.modal').querySelectorAll('button')).find(b=>b.textContent==='Dismiss');
  dismiss.click();
  assert(!grid.getActiveModalMap(),'native Dismiss closes the failed editor');
  await h.map.save(null,true);
  assert.equal(persisted.route_test.domain_list,'route.example\n','discarded modal text never reaches the parent Save');
  assert.equal(persisted.route_test.label,'Independent group','discarded name never reaches the parent Save');
  assert.equal(persisted.route_test.node,'urltest','discarded routing target never reaches the parent Save');
  assert.equal(persisted.config.routing_port,'53,443','parent form draft remains saveable');
  const inline=grid.getOption('enabled').getUIElement('route_test');
  inline.setValue('0');
  await grid.renderMoreOptionsModal('route_test');
  const cancelled=h.mods.dom.findClassInstance(grid.getActiveModalMap());
  cancelled.lookupOption('enabled','route_test')[0].getUIElement('route_test').setValue('1');
  await grid.handleModalCancel(cancelled,{});
  assert.equal(grid.getOption('enabled').formvalue('route_test'),'0','Dismiss keeps the original inline draft');
  assert.equal(persisted.route_test.enabled,'1','opening and cancelling never writes the draft');
  await grid.renderMoreOptionsModal('route_test');
  const again=h.mods.dom.findClassInstance(grid.getActiveModalMap());
  const later=walk(again),get=name=>later.find(o=>o.option===name);
  assert.equal(get('enabled').formvalue('route_test'),'0','editor lost inline change');
  get('node').getUIElement('route_test').setValue('n1');get('node').triggerValidation('route_test');again.checkDepends();
  assert(!get('urltest_nodes').isActive('route_test'),'Switching target hides selector but retains saved members');
  const routing=unrelated.getUIElement('config');routing.setValue('80,443');unrelated.triggerValidation('config');
  await grid.handleModalSave(again,{});
  assert(!grid.getActiveModalMap());
  assert.equal(persisted.route_test.node,'n1');
  assert.equal(persisted.route_test.enabled,'0');
  assert.deepEqual(Array.from(persisted.route_test.urltest_nodes),['n2']);
  assert.equal(unrelated.getUIElement('config'),routing,'diversion Save preserves routing draft widget');
  assert.equal(unrelated.formvalue('config'),'80,443');
  assert.equal(persisted.config.routing_port,'53,443','diversion Save must not submit routing changes');
  await h.map.save(null,true);assert.equal(persisted.config.routing_port,'80,443');
  h.mods.uci.set('homeproxy','route_test','urltest_nodes',['n2','missing','n2']);
  h.mods.homeproxy.reconcileUrltestNodes('homeproxy');
  assert.deepEqual(Array.from(h.mods.uci.get('homeproxy','route_test','urltest_nodes')),['n2']);
  h.mods.ui.hideModal();h.mods.ui.showModal('Unrelated modal',[h.w.E('p',{},['Unrelated content'])]);
  assert(!h.w.document.querySelector('#modal_overlay > .modal').classList.contains('hp-diversion-modal'));
  assert(!h.w.document.querySelector('#modal_overlay > .modal style'),'Local modal style is removed by native showModal');
  h.mods.ui.hideModal();
  await grid.renderMoreOptionsModal('route_test');
  const last=h.mods.dom.findClassInstance(grid.getActiveModalMap());
  const fieldLabel=walk(last).find(o=>o.option==='label');
  fieldLabel.getUIElement('route_test').setValue('Session change');fieldLabel.triggerValidation('route_test');
  const okPost=h.mods.request.post;
  let release, writes=0;
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='uci'&&req.params[2]==='set'){
    writes++;
    await new Promise(r=>release=r);
    throw Error('lost save reply');
   }
   return okPost(url,req);
  };
  const failed=assert.rejects(last.save(null,true),/Reload the page/);
  const deadline=performance.now()+3000;
  while(!release){assert(performance.now()<deadline,'native diversion Save reaches RPC');await new Promise(r=>setTimeout(r,5));}
  await assert.rejects(h.map.save(null,true),/already in progress/);
  release();await failed;
  await assert.rejects(h.map.save(null,true),/Reload the page/);
  assert.equal(writes,1,'no replay after a lost diversion save reply');
  console.log('PASS independent diversion URLTest: native modal, valid selection, save/reset/reopen, inactive member retention, literal labels and deleted-node reconciliation');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>clearTimeout(watchdog));
