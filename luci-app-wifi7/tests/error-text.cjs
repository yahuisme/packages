// Real LuCI DOM/UI/RPC and compiled Chinese catalog; isolated transport only.
const assert=require('assert/strict'),fs=require('fs'),os=require('os'),path=require('path');
const {execFileSync}=require('child_process');
const {boot}=require('./integration.cjs');
const hostile='<img src=x onerror="window.auditXss=1"><svg onload="window.auditXss=2"></svg>&';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'wifi7-errors-'));
const old=process.env.WIFI7_LMO;
(async()=>{
 try {
  const po=path.resolve(__dirname,'../po/zh_Hans/wifi7.po'),lmo=path.join(tmp,'wifi7.lmo');
  execFileSync(process.env.PO2LMO||path.resolve(process.env.LUCI_RESOURCE_DIR,'../../../src/po2lmo'),[po,lmo]);
  process.env.WIFI7_LMO=lmo;
  for(const mode of ['save','mlo-apply','mlo-reset','diagnostics']) {
   if(process.env.ERROR_MODE && process.env.ERROR_MODE!==mode)continue;
   const cases=[...['无效命令','无效参数','方法不存在','资源不存在','未收到数据','权限被拒绝','请求超时','不支持此操作','未指定的错误','连接已断开'].map((reason,i)=>({code:i+1,reason})),{code:999},{code:'toString'},{code:hostile},{jsonError:hostile},{transport:'Permission denied '+hostile}];
   if(mode==='save')cases.push({saveError:hostile},{code:999,numeric:true},{code:'6',numeric:true});
   if(mode==='save'||mode==='mlo-apply')cases.unshift({code:6,numeric:true,reason:'权限被拒绝'});
   // A Reset with an unknown outcome locks the page until a fresh load.
   const review=f=>mode==='mlo-reset'&&![1,2,3,4,6,8].includes(f.code);
   const groups=[cases.filter(f=>!review(f)), ...cases.filter(review).map(f=>[f])];
   for(const group of groups){
    const h=await boot();
    try {
     const notices=[],native=h.mods.ui.constructor.prototype.addNotification;
     h.mods.ui.addNotification=function(title,node,type){notices.push(node);return native.call(this,title,node,type);};
     if(mode.startsWith('mlo'))await h.tab(2);
     else await h.tab(mode==='save'?1:0);
     const post=h.mods.request.post;
     let fault;
     const save=h.mods.uci.save;
     h.mods.uci.save=function(...args){return fault.saveError?Promise.reject(new Error(fault.saveError)):save.apply(this,args);};
     h.mods.request.post=async(url,req)=>{
      const [,object,method,p]=req.params;
      const target=mode==='diagnostics'?object==='file'&&p.command==='/usr/libexec/wifi7-diagnostics':object==='uci'&&method===(mode==='mlo-reset'?'revert':'apply');
      if(!target)return post(url,req);
      if(fault.transport)throw new Error(fault.transport);
      const frame=fault.jsonError?{error:{code:-32000,message:fault.jsonError}}:{result:fault.numeric?[0,fault.code]:[fault.code]};
      return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,...frame}))};
     };
     for(fault of group){
      const locked=review(fault);
      const before=notices.length;
      let button;
      if(mode==='save'){h.field('radio0','power').value='24';await h.clickSave();button=h.save;}
      else {
       button=mode==='diagnostics'?[...h.node.querySelectorAll('button')].find(n=>n.textContent===h.w._('Export wireless diagnostics')):h.q('[data-mlo-action="'+(mode==='mlo-reset'?'reset':'apply')+'"]');
       assert(button&&button.isConnected,'actual localized action must exist: '+mode);
       button.click();for(let i=0;i<300&&((!locked&&button.disabled)||notices.length===before);i++){
        await new Promise(r=>setTimeout(r,10));
        if(mode.startsWith('mlo'))button=h.q('[data-mlo-action="'+(mode==='mlo-reset'?'reset':'apply')+'"]');
       }
      }
      assert.equal(button.disabled,locked,'only ambiguous Reset must lock editing');
      assert.equal(notices.length,before+1);
      const node=notices.at(-1);assert(node.isConnected,'real UI mounted notification');
      const prefix=mode==='diagnostics'?'无线诊断采集失败':mode==='mlo-reset'?'更新配置失败：':'应用配置失败：';
      const expected=mode==='diagnostics'?prefix:prefix+(fault.reason||'操作失败，请重试');
      assert.equal(node.textContent,expected+(locked?' 请重新加载此页面，并在应用前检查待应用的更改。':''),mode+' '+JSON.stringify(fault));
      assert.equal(node.querySelectorAll('*').length,0,'no HTML descendants');
      assert.equal(h.w.auditXss,undefined);
     }
    }finally{h.w.close();}
   }
   console.log('PASS Chinese '+mode+': known, unknown, hostile, transport; native notifications and recovery controls');
  }
  if(!process.env.ERROR_MODE || process.env.ERROR_MODE==='mlo-stage') {
   for(const phase of ['set','readback','parent']) {
    const h=await boot();
    try {
     const iface={'.name':'test','.type':'wifi-iface','.index':3,mode:'ap',mlo:'1',device:['radio1','radio2'],ssid:'Before',encryption:'none'};
     h.db().staged.test=structuredClone(iface);h.db().committed.test=structuredClone(iface);
     h.db().staged.radio2.txpower='18';
     const transport=h.mods.request.post;
     h.mods.request.post=(url,req)=>{
      const [,object,method,p]=req.params;
      if(object==='uci'&&method==='get'&&p.config==='network')
       return Promise.resolve({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{values:{lan:{'.name':'lan','.type':'interface'}}}]}))});
      return transport(url,req);
     };
     h.mods.uci.unload('wireless');await h.mods.uci.load('wireless');await h.tab(2);
     const map=h.mods.dom.findClassInstance(h.q('.mlo-map')),section=map.children[0];
     await section.renderMoreOptionsModal('test');
     const modal=h.mods.dom.findClassInstance(section.getActiveModalMap());
     modal.lookupOption('ssid','test')[0].getUIElement('test').setValue('Edited');
     const post=h.mods.request.post;let attempted=0;
     h.mods.request.post=(url,req)=>{
      const [,object,method,p]=req.params;
      if(object==='uci'&&method==='set'&&p.section==='test')attempted++;
      if(object==='uci'&&((phase==='set'&&method==='set'&&p.section==='test')||
          (phase==='readback'&&method==='get'&&p.config==='wireless'&&attempted)))
       return Promise.resolve({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[7]}))});
      return post(url,req);
     };
     if(phase==='parent')map.reset=()=>Promise.reject(new Error('fixture redraw failed'));
     const save=()=>h.w.document.querySelector('.wifi7-mlo-modal .button-row .cbi-button-positive');
     const button=save();assert(button);button.click();
     for(let i=0;i<200&&button.classList.contains('spinning');i++)await new Promise(r=>setTimeout(r,10));
     const message=modal.root.querySelector('[data-wifi7-staging-error]');
     assert.equal(message?.getAttribute('role'),'alert');
     assert.match(message.textContent,phase==='set'?/^暂存 MLO 更改失败：请求超时/:/^更改已暂存，但未能刷新配置。/);
     assert.match(message.textContent,/请重新加载此页面/);
     assert.equal(attempted,1);assert.equal(h.db().staged.test.ssid,phase==='set'?'Before':'Edited');
     assert.equal(h.db().committed.test.ssid,'Before');assert.equal(h.db().staged.radio2.txpower,'18');
     if(phase==='set')assert.equal(h.mods.uci.get('wireless','test','ssid'),'Before','rejected edit is not left in local UCI');
     assert(h.save.disabled);assert(h.q('[data-mlo-action="apply"]').disabled);
     save().click();await new Promise(r=>setImmediate(r));assert.equal(attempted,1,'no staging replay');
     await section.handleModalCancel(modal,{});assert(h.save.disabled,'closing editor must not lift the write barrier');
     h.field('radio0','power').value='24';h.save.dispatchEvent(new h.w.Event('click'));await new Promise(r=>setImmediate(r));
     assert.equal(h.calls.filter(c=>c.object==='uci'&&c.method==='apply').length,0);
     console.log('PASS Chinese MLO stage '+phase+': native Save, pending data retained, no replay');
    }finally{h.w.close();}
   }
   const h=await boot();
   try {
    const messages=[];h.w.confirm=msg=>{messages.push(msg);return false;};
    h.field('radio0','power').value='24';await h.clickSave();await h.tab(2);h.q('[data-mlo-action="apply"]').click();
    assert.deepEqual(messages,Array(2).fill('应用所有已暂存的配置更改？无线连接可能会中断。'));
    const post=h.mods.request.post;h.mods.request.post=(url,req)=>{
     const [,object,method,params]=req.params;
     const result=object!=='iwinfo'?null:method==='devices'?[0,{devices:['ap-mld','wlan1']}]:method==='assoclist'&&params.device==='wlan1'?[7]:null;
     return result?Promise.resolve({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result}))}):post(url,req);
    };
    await h.tab(3);await h.poll();assert.match(h.node.textContent,/已检测到 1 个客户端（计数不完整）/);
   }finally{h.w.close();}
  }
  if(!process.env.ERROR_MODE || process.env.ERROR_MODE==='mlo-remove') {
   for(const phase of ['delete','parse','readback','redraw']) {
    const h=await boot();
    try {
     const {uci,ui,dom}=h.mods, db=h.db();
     const iface={'.name':'test','.type':'wifi-iface','.index':3,mode:'ap',mlo:'1',device:['radio1','radio2'],ssid:'Before',encryption:'none'};
     db.staged.test=structuredClone(iface);db.committed.test=structuredClone(iface);
     db.staged.radio2.txpower='18';
     uci.unload('wireless');await uci.load('wireless');await h.tab(2);
     const map=dom.findClassInstance(h.q('.mlo-map')),section=map.children[0];
     const remove=()=>h.q('.cbi-button-remove'), apply=()=>h.q('[data-mlo-action="apply"]');
     const notices=[],notify=ui.constructor.prototype.addNotification;
     ui.addNotification=function(title,node,type){notices.push({node,type});return notify.call(this,title,node,type);};
     uci.set('wireless','test','ssid','Local draft');
     uci.set('wireless','radio1','txpower','17');
     const local=()=>structuredClone(['values','creates','changes','deletes'].map(key=>uci.state[key].wireless));
     const before=local(),post=h.mods.request.post,parse=map.parse;
     const staged=phase==='readback'||phase==='redraw';
     let attempted=0,rejected=0,parsed=0;
     if(phase==='parse')map.parse=()=>{parsed++;return Promise.reject(new Error('fixture parse failed'));};
     if(phase==='redraw')map.renderContents=()=>Promise.reject(new Error('fixture redraw failed'));
     h.mods.request.post=(url,req)=>{
      const [,object,method,p]=req.params;
      if(object==='uci'&&method==='delete'&&p.section==='test')attempted++;
      if(object==='uci'&&((phase==='delete'&&method==='delete'&&p.section==='test')||
          (phase==='readback'&&method==='get'&&p.config==='wireless'&&attempted))) {
       rejected++;
       return Promise.resolve({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[7]}))});
      }
      return post(url,req);
     };
     const button=remove();assert(button&&!button.disabled,'native Remove starts enabled');
     const click=async()=>{
      const button=remove();button.click();
      for(let i=0;i<200&&button.classList.contains('spinning');i++)await new Promise(r=>setTimeout(r,10));
      assert(!button.classList.contains('spinning'),'native Remove settled');
      await new Promise(r=>h.w.requestAnimationFrame(r));
     };
     await click();
     assert.equal(attempted,phase==='parse'?0:1);
     assert.equal(rejected,phase==='delete'||phase==='readback'?1:0);
     if(!staged)assert.deepEqual(local(),before,'failed Remove restores only its local effects');
     else assert.equal(uci.state.changes.wireless,undefined,'do not restore dirty state after native staging');
     const notice=notices.at(-1);
     assert.equal(notice?.type,'warning');assert(notice.node.isConnected);
     assert.match(notice.node.textContent,phase==='delete'?/^暂存 MLO 更改失败：请求超时/:
      staged?/^更改已暂存，但未能刷新配置。/:/^暂存 MLO 更改失败：操作失败，请重试/);
     assert.equal(db.staged.test?.ssid,staged?undefined:'Before');
     assert.equal(db.staged.radio2.txpower,'18','prior server staging survived');
     assert.equal(db.staged.radio1.txpower,phase==='parse'?undefined:'17','independent RPC staging is not reverted');
     if(phase==='parse') {
      assert.equal(parsed,1);assert(!h.save.disabled&&!apply().disabled&&!remove().disabled);
      map.parse=parse;await click();
      assert.equal(attempted,1);assert.equal(remove(),null,'successful native retry redraws the grid');
      assert.equal(db.staged.test,undefined,'successful Remove stages the section deletion');
     } else {
      assert.match(notice.node.textContent,/请重新加载此页面/);
      assert(h.save.disabled&&apply().disabled&&remove().disabled);
      assert(h.q('[data-mlo-action="reset"]').disabled);
      const writes=h.writes().length;
      await section.handleRemove('test');
      h.field('radio0','power').value='24';h.save.dispatchEvent(new h.w.Event('click'));
      apply().dispatchEvent(new h.w.Event('click'));
      await new Promise(r=>setImmediate(r));
      assert.equal(attempted,1,'no Delete replay');assert.equal(h.writes().length,writes,'no further writes');
     }
     assert.equal(db.committed.test.ssid,'Before','Remove never applies');
     console.log('PASS Chinese MLO Remove '+phase);
    }finally{h.w.close();}
   }
  }
  }finally{if(old===undefined)delete process.env.WIFI7_LMO;else process.env.WIFI7_LMO=old;fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
