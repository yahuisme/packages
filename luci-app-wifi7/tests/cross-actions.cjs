// Real LuCI shared-UCI transaction regression; transport is isolated.
const assert=require('assert/strict');
const {boot}=require('./integration.cjs');
const tick=()=>new Promise(r=>setTimeout(r,10));
async function until(fn){for(let i=0;i<500&&!fn();i++)await tick();assert(fn(),'operation settled');}
(async()=>{
 const mode=process.argv[2];
 if(!mode||mode==='add') {
  const h=await boot();try {
   const post=h.mods.request.post;let release,hold=false;
   const reply=(req,result)=>({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result}))});
   h.mods.request.post=async(url,req)=>{
    const [,object,method,p]=req.params;
    if(hold&&object==='session')await new Promise(r=>release=r);
    if(object==='uci'&&method==='get'&&p.config==='network')
     return reply(req,[0,{values:{lan:{'.name':'lan','.type':'interface','.index':0}}}]);
    if(object==='uci'&&method==='add'){
     h.calls.push({object,method,params:p});
     assert.equal(p.config,'wireless');
     h.db().staged[p.name]={'.name':p.name,'.type':p.type,'.index':3,...p.values};
     return reply(req,[0,{section:p.name}]);
    }
    return post(url,req);
   };
   await h.tab(2);await until(()=>h.q('.mlo-map'));
   const section=h.mods.dom.findClassInstance(h.q('.mlo-map')).children[0];hold=true;
   const addButton=()=>h.q('.mlo-map .cbi-section-create .cbi-button-add');
   addButton().click();await until(()=>release);
   assert(h.save.disabled,'native add modal loading must hold shared operation');
   h.field('radio0','power').value='24';h.save.dispatchEvent(new h.w.Event('click'));
   await tick();assert.equal(h.writes().length,0,'radio cannot save a partially initialized add');
   hold=false;release();await until(()=>h.w.document.querySelector('.wifi7-mlo-modal')&&!addButton().classList.contains('spinning'));
   const pending=section.map.addedSection;
   assert(pending,'native Add made a temporary section');
   assert(h.save.disabled,'unfinished Add must block radio Apply even after the modal has rendered');
   assert(h.q('[data-mlo-action="apply"]').disabled,'unfinished Add must block MLO Apply');
   h.save.dispatchEvent(new h.w.Event('click'));
   h.q('[data-mlo-action="apply"]').dispatchEvent(new h.w.Event('click'));
   await tick();assert.equal(h.writes().length,0,'neither Apply may leak the unvalidated section');
   const adds=()=>h.calls.filter(c=>c.method==='add').length;
   const dialog=h.w.document.querySelector('.wifi7-mlo-modal');
   await section.handleModalSave(h.mods.dom.findClassInstance(section.getActiveModalMap()),{});
   assert.equal(adds(),0,'invalid Add must not reach native staging');
   assert(h.save.disabled,'invalid modal Save retains draft protection');
   dialog.dispatchEvent(new h.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
   await until(()=>!section.map.addedSection);
   assert.equal(h.mods.uci.get('wireless',pending),null,'native Dismiss removes the temporary section');
   assert(!h.save.disabled,'dismissing the temporary section unblocks Apply');
   assert(!h.q('[data-mlo-action="apply"]').disabled);
   assert(!addButton().disabled,'the real Add button is usable after Escape');
   addButton().click();await until(()=>h.w.document.querySelector('.wifi7-mlo-modal')&&!addButton().classList.contains('spinning'));
   const dismiss=h.w.document.querySelector('.wifi7-mlo-modal > .button-row > button:first-child');
   assert.equal(dismiss.textContent,'Dismiss');dismiss.click();
   await until(()=>!section.map.addedSection);
   assert(!addButton().disabled,'the real Add button is usable after Dismiss');
   await h.clickSave();assert.equal(h.db().committed.radio0.txpower,'24');
   assert(!h.db().committed[pending]);
   addButton().click();await until(()=>h.w.document.querySelector('.wifi7-mlo-modal')&&!addButton().classList.contains('spinning'));
   const next=section.map.addedSection;
   const editor=h.mods.dom.findClassInstance(section.getActiveModalMap());
   editor.lookupOption('device',next)[0].getUIElement(next).setValue(h.w.Array.of('radio1','radio2'));
   for (const [key,value] of [['ssid','New MLO'],['key','fixture-password']]) {
    const input=h.w.document.getElementById('widget.cbid.wireless.'+next+'.'+key);
    input.value=value;input.dispatchEvent(new h.w.Event('change',{bubbles:true}));
   }
   await section.handleModalSave(editor,{});
   assert.equal(adds(),1);
   assert.equal(h.db().staged[next].ssid,'New MLO');
   assert.equal(h.db().committed[next],undefined,'valid modal Save stages, but does not apply');
   assert(!h.save.disabled);assert(!h.q('[data-mlo-action="apply"]').disabled);
   h.q('[data-mlo-action="apply"]').click();await until(()=>!h.save.disabled);
   assert.equal(h.db().committed[next].ssid,'New MLO');
   console.log('PASS unfinished Add is protected through validation, Escape and native staging/apply');
  }finally{h.w.close();}
 }
 if(!mode||mode==='sort') {
  const h=await boot();try {
   await h.tab(2);await until(()=>h.q('.mlo-map'));
   const section=h.mods.dom.findClassInstance(h.q('.mlo-map')).children[0];
   assert.throws(()=>section.handleSort(null),/target/,'real native sort rejects an invalid event');
   await tick();await tick();assert(!h.save.disabled,'native sort exception must release shared operation');
   h.field('radio0','power').value='24';await h.clickSave();assert.equal(h.db().committed.radio0.txpower,'24');
   // Execute the real header sorter and its queued reorder before unlocking.
   const header=h.q('.cbi-section-table-titles'),th=header.querySelector('th');
   th.setAttribute('data-sortable-row','true');
   section.handleSort({target:th,currentTarget:header});
   assert(h.save.disabled,'sort holds until native animation-frame work');
   await until(()=>!h.save.disabled);assert.equal(th.getAttribute('data-sort-direction'),'desc');
   console.log('PASS native sort exception releases for radio retry; RAF sort state retained');
  }finally{h.w.close();}
 }
 if(!mode||mode==='disabled') {
  const h=await boot();try {
   await h.tab(2);await until(()=>h.q('.mlo-map'));
   const map=h.mods.dom.findClassInstance(h.q('.mlo-map')),section=map.children[0];
   // Native named-section Add is disabled until its name is valid.
   section.anonymous=false;await map.reset();
   const add=h.q('.cbi-section-create .cbi-button-add');
   assert(add,'native named Add rendered');assert(add.disabled,'lock refresh preserves native disabled state');
   h.field('radio0','power').value='24';await h.clickSave();
   assert(add.disabled,'shared release preserves native disabled state');
   console.log('PASS native disabled control survives render and lock cycle');
  }finally{h.w.close();}
 }
 if(!mode||mode==='modal') {
  const h=await boot();try {
   const iface={'.name':'test','.type':'wifi-iface','.index':3,mode:'ap',mlo:'1',device:['radio1','radio2'],network:'lan',ssid:'Before',encryption:'sae',key:'test-password',ieee80211w:'2'};
   h.db().staged.test=structuredClone(iface);h.db().committed.test=structuredClone(iface);
   const post=h.mods.request.post;let hold=false,releaseSet,releaseGet;
   h.mods.request.post=async(url,req)=>{
    const [,object,method,p]=req.params;
    if(object==='uci'&&method==='get'&&p.config==='network')return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{values:{lan:{'.name':'lan','.type':'interface','.index':0}}}]}))};
    if(hold&&object==='uci'&&method==='set')await new Promise(r=>releaseSet=r);
    if(hold&&object==='uci'&&method==='get'&&p.config==='wireless')await new Promise(r=>releaseGet=r);
    return post(url,req);
   };
   h.mods.uci.unload('wireless');await h.mods.uci.load('wireless');
   await h.tab(2);await until(()=>h.q('.mlo-map'));
   const root=h.q('.mlo-map'),map=h.mods.dom.findClassInstance(root),section=map.children[0];
   await section.renderMoreOptionsModal('test');
   const modal=h.mods.dom.findClassInstance(h.w.document.querySelector('.modal .cbi-map'));
   const input=h.w.document.getElementById('widget.cbid.wireless.test.ssid');input.value='After';input.dispatchEvent(new h.w.Event('change',{bubbles:true}));
   hold=true;const saving=section.handleModalSave(modal,{});await until(()=>releaseSet);
   assert(h.save.disabled,'modal staging blocks radio');
   h.field('radio0','power').value='24';h.save.dispatchEvent(new h.w.Event('click'));
   h.q('[data-mlo-action="reset"]').dispatchEvent(new h.w.Event('click'));
   releaseSet();await until(()=>releaseGet);assert(h.save.disabled,'modal reload remains inside lock');
   hold=false;releaseGet();await saving;
   assert(!h.save.disabled);assert.match(h.q('.mlo-overview-primary').textContent,/After/);
   assert.equal(h.q('.mlo-map').querySelectorAll('.mlo-summary').length,1);
   assert.equal(h.db().committed.test.ssid,'Before','modal save stages only');
   assert.equal(h.calls.filter(c=>c.object==='uci'&&['apply','revert'].includes(c.method)).length,0);
   await h.clickSave();assert.equal(h.db().committed.test.ssid,'After');assert.equal(h.db().committed.radio0.txpower,'24');
   h.node.remove();const before=h.calls.length,names=section.cfgsections().join(',');await section.handleAdd();await section.handleRemove('test');
   assert.equal(section.cfgsections().join(','),names,'detached add cannot stage a local section');
   await tick();assert.equal(h.calls.length,before,'detached native handlers cannot mutate');
   console.log('PASS native modal set/reload/redraw barrier, cross-tab retry and detach');
  }finally{h.w.close();}
 }
 for(const pane of ['radio','mlo'])if(!mode||mode===pane+'-save') {
  for(const stop of ['detach','revoke']) {
   const h=await boot();try {
    if(pane==='mlo') {
     await h.tab(2);await until(()=>h.q('.mlo-map'));
     h.mods.uci.set('wireless','radio0','txpower','24');
    } else h.field('radio0','power').value='24';
    const post=h.mods.request.post;let release;
    h.mods.request.post=async(url,req)=>{
     const result=await post(url,req);
     if(req.params[1]==='uci'&&req.params[2]==='set')await new Promise(r=>release=r);
     return result;
    };
    (pane==='mlo'?h.q('[data-mlo-action="apply"]'):h.save).click();await until(()=>release);
    assert.equal(h.db().staged.radio0.txpower,'24');
    if(stop==='detach')h.node.remove();else h.w.L.hasViewPermission=()=>false;
    release();await until(()=>!h.save.disabled || h.notifications.length || h.writes().length>1);
    assert.deepEqual(h.writes().map(c=>c.method),['set'],pane+' must not start global Apply after '+stop);
    assert.equal(h.db().committed.radio0.txpower,undefined);
    if(stop==='detach')assert.equal(h.notifications.length,0);
    else assert(h.save.disabled && h.notifications.at(-1)?.text.includes(h.w._('Permission denied')));
   }finally{h.w.close();}
  }
  console.log('PASS '+pane+' staging survives detach and permission loss without Apply');
 }
 if(mode)return;
 for(const first of ['radio','apply','reset']) {
  const h=await boot();try {
   let release,held=false;const post=h.mods.request.post;
   h.mods.request.post=async(url,req)=>{
    const [,object,method,p]=req.params;
    if(object==='uci'&&method===(first==='reset'?'revert':'apply')&&!held){held=true;await new Promise(r=>release=r);}
    if(object==='uci'&&method==='revert'){
     h.calls.push({object,method,params:p});
     Object.keys(h.db().staged).forEach(k=>delete h.db().staged[k]);Object.assign(h.db().staged,structuredClone(h.db().committed));
     return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0]}))};
    }return post(url,req);
   };
   h.field('radio0','power').value='24';
   if(first==='apply') {
    h.field('radio1','channel').value='36';
    h.db().staged.radio1.disabled='1';
    h.state.frequencyFailure=true;
   }
   if(first==='radio')h.save.click();
   await h.tab(2);await until(()=>h.q('[data-mlo-action="apply"]'));
   const button=k=>h.q('[data-mlo-action="'+k+'"]');
   if(first!=='radio')button(first).click();
   await until(()=>release);
   assert(h.save.disabled,'radio blocked by shared transaction');
   assert(button('reset').disabled,'reset blocked by shared transaction');
   assert(button('apply').disabled,'apply blocked by shared transaction');
   const before=h.calls.length;
   h.save.dispatchEvent(new h.w.Event('click'));button('reset').dispatchEvent(new h.w.Event('click'));button('apply').dispatchEvent(new h.w.Event('click'));
   const map=h.mods.dom.findClassInstance(h.q('.mlo-map'));
   await map.children[0].handleAdd();
   await tick();assert.equal(h.calls.length,before,'forced cross-tab actions and add cannot mutate');
   release();await until(()=>!h.save.disabled);assert(!button('apply').disabled);assert(!button('reset').disabled);
   if(first==='apply') {
    assert.deepEqual(h.calls.slice(before).filter(c=>c.method==='freqlist').map(c=>c.params.device),['radio1']);
    assert.equal(h.field('radio1','channel').value,'36','MLO readback retains same-country draft even if channel rediscovery fails');
    assert.equal(h.db().committed.radio1.channel,'104','MLO Apply must not stage that draft');
    h.state.frequencyFailure=false;
   }
   if(first==='radio')assert.equal(h.db().committed.radio0.txpower,'24');
   else {await h.clickSave();assert.equal(h.db().committed.radio0.txpower,first==='reset'?undefined:'24','explicit reset discards radio drafts; ordinary MLO Apply preserves them');}
   console.log('PASS cross-tab '+first+' hold, forced reverse actions, add guard, release/readback/retry');
  }finally{h.w.close();}
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
