'use strict';
// Actual rpc.js dispatcher receives contradictory [nonzero, success payload].
// Only HTTP/UCI/file boundaries are private fixtures, not real router operations.
const assert=require('assert/strict');
const fs=require('fs'),path=require('path');
const {pageBoot,tick}=require('./helpers/test_page_lifecycle.cjs');
const {boot}=require('./helpers/test_connection_lifecycle.cjs');
const {walk,FEATURES}=require('./homeproxy-editor-parity.cjs');
const response=(h,req,value,status=0)=>({ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[status,value]}))});
async function until(f){const end=performance.now()+4000;while(!f()){assert(performance.now()<end,'RPC UI settled');await new Promise(r=>setTimeout(r,5));}}
async function editor(name,translations={},options={}) {
 const sid=name==='node'?'n1':'s1',h=await pageBoot(name,translations,options);
 h.root().remove();h.w.document.querySelector('#view').append(await h.app.render(['homeproxy',FEATURES]));h.map=h.mods.dom.findClassInstance(h.root());
 for(const [key,value] of Object.entries({type:'vless',tls:'1',tls_cert_path:name==='node'?'/etc/homeproxy/certs/client_ca.pem':'/etc/homeproxy/certs/server_publickey.pem',tls_self_sign:'1'}))h.mods.uci.set('homeproxy',sid,key,value);
 await h.map.load();await h.map.reset();
 const grid=walk(h.map).find(o=>o.option==='type'&&o.section.sectiontype===name).section;
 await grid.renderMoreOptionsModal(sid);
 const modal=grid.getActiveModalMap(),map=h.mods.dom.findClassInstance(modal);
 return Object.assign(h,{sid,modal,modalMap:map,fields:walk(map)});
}
async function upload() {
 for(const name of ['node','server']) {
  const h=await editor(name);
  try {
   const upload=h.fields.find(o=>o.option==='_upload_cert'),notes=[];let calls=0;
   assert(upload.isActive(h.sid),'upload is reachable in the native TLS editor');
   h.mods.ui.addNotification=(_title,body)=>notes.push(body.textContent);
   h.mods.ui.uploadFile=async()=>({size:17});const post=h.mods.request.post;
   h.mods.request.post=async(url,req)=>req.params[2]==='certificate_write'?(calls++,response(h,req,{result:true},6)):post(url,req);
   const button=h.modal.querySelector('output[for="'+upload.cbid(h.sid)+'"] button');assert(button);
   button.click();await until(()=>notes.length);
   assert.equal(calls,1);assert(!notes.some(n=>n.includes('successfully uploaded')),'nonzero status must not consume successful upload payload');
   assert(notes.some(n=>/Failed|error/i.test(n)),'upload failure is visible');
   console.log('PASS '+name+' upload: nonzero native RPC rejects success-shaped payload');
  } finally {h.w.close();}
 }
}
async function generate() {
 const msgid='Failed to generate %s, error: %s.';
 const po=fs.readFileSync(path.resolve(__dirname,'../luci-app-homeproxy/po/zh_Hans/homeproxy.po'),'utf8');
 const match=po.match(/msgid "Failed to generate %s, error: %s\."\nmsgstr "([^"]+)"/);assert(match,'Chinese generator error is catalogued');
 const generatorErrors = {
  'generation failed': ['Generation failed.', '生成失败'],
  'failed to start generator': ['Unable to start the generator.', '无法启动生成器'],
  'incomplete generator output': ['Incomplete generator output.', '生成结果不完整']
 };
 const h=await editor('server',Object.assign({[msgid]:match[1]},Object.fromEntries(Object.values(generatorErrors))));
 try {
  const field=key=>h.fields.find(o=>o.option===key),sid=h.sid;
  const notes=[];h.mods.ui.addNotification=(_title,body,severity)=>notes.push({text:body.textContent,severity});
  const reality=field('tls_reality');reality.getUIElement(sid).setValue('1');reality.triggerValidation(sid);h.modalMap.checkDepends();
  const original={tls_reality_private_key:'ORIGINAL_PRIVATE',tls_reality_public_key:'ORIGINAL_PUBLIC',tls_ech_key:'ORIGINAL_ECH_KEY',tls_ech_config:'ORIGINAL_ECH_CFG'};
  for(const [key,value] of Object.entries(original))field(key).getUIElement(sid).setValue(value);
  let calls=0,mode='status';const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   if(req.params[2]!=='singbox_generator')return post(url,req);
   calls++;
   if(mode==='transport')throw new Error('injected transport failure');
   if(mode==='backend')return response(h,req,{error:'injected backend failure'});
   if(generatorErrors[mode])return response(h,req,{result:false,error:mode});
   return response(h,req,{result:{private_key:'INJECTED_PRIVATE',public_key:'INJECTED_PUBLIC',ech_key:'INJECTED_ECH_KEY',ech_cfg:'INJECTED_ECH_CFG'}},mode==='success'?0:6);
  };
  for(const key of ['tls_reality_private_key','tls_ech_key']) {
   if(key==='tls_ech_key') {reality.getUIElement(sid).setValue('0');reality.triggerValidation(sid);h.modalMap.checkDepends();}
   assert(field(key).isActive(sid),'Generate field is active: '+key);
   const button=Array.from(h.modal.querySelector('[id="widget.'+field(key).cbid(sid)+'"]').parentElement.querySelectorAll('button')).find(b=>b.textContent==='Generate');assert(button);
   for(mode of ['status','transport','backend',...Object.keys(generatorErrors)]) {
    const before=calls,n=notes.length;button.click();await until(()=>calls>before);await until(()=>!button.disabled);
    assert.equal(notes.length,n+1,key+' '+mode+' presents one concise failure, not generic handler failure');
    assert.match(notes.at(-1).text,/生成 .+ 失败，错误：.+/,'Chinese failure must explain rejection');
    if(generatorErrors[mode])assert(notes.at(-1).text.includes(generatorErrors[mode][1]),'known backend error is localized');
    assert.equal(notes.at(-1).severity,'error');
    for(const [k,v] of Object.entries(original))assert.equal(field(k).formvalue(sid),v,'failed generator preserves '+k);
   }
  }
  mode='success';
  for(const key of ['tls_reality_private_key','tls_ech_key']) {
   reality.getUIElement(sid).setValue(key==='tls_reality_private_key'?'1':'0');reality.triggerValidation(sid);h.modalMap.checkDepends();
   const button=Array.from(h.modal.querySelector('[id="widget.'+field(key).cbid(sid)+'"]').parentElement.querySelectorAll('button')).find(b=>b.textContent==='Generate');
   const before=calls;button.click();await until(()=>calls>before);await until(()=>!button.disabled);
  }
  for(const [key,value] of Object.entries({tls_reality_private_key:'INJECTED_PRIVATE',tls_reality_public_key:'INJECTED_PUBLIC',tls_ech_key:'INJECTED_ECH_KEY',tls_ech_config:'INJECTED_ECH_CFG'}))assert.equal(field(key).formvalue(sid),value,'successful generator still updates '+key);
  assert.equal(notes.length,12,'successful retry produces no error notification');
  console.log('PASS REALITY/ECH Generate: nonzero/transport/backend errors are Chinese and preserve all inputs; successful retry updates both pairs');
 } finally {h.w.close();}
}
async function readonlyGenerator() {
 const h=await editor('server',{}, {readonly:true});
 try {
  const field=key=>h.fields.find(o=>o.option===key);
  const widget=key=>h.w.document.getElementById('widget.'+field(key).cbid(h.sid));
  const ech=widget('tls_ech_key'),outer=h.w.document.getElementById(field('tls_ech_key').cbid(h.sid)+'._outer_sni');
  assert(h.modalMap.readonly && ech.readOnly,'native TLS key field is readonly');
  assert(outer?.disabled,'readonly editor disables the custom outer SNI field');
  const buttons=[...h.modal.querySelectorAll('button')].filter(b=>b.textContent==='Generate');
  assert(buttons.length>1 && buttons.every(b=>b.disabled),'all readonly Generate buttons are disabled');
  const before=h.calls.filter(c=>c.method==='singbox_generator').length;
  buttons.forEach(b=>b.click());await tick();
  assert.equal(h.calls.filter(c=>c.method==='singbox_generator').length,before);
  console.log('PASS readonly server modal disables all Generate actions and ECH Outer SNI');
 } finally {h.w.close();}
}
async function domain() {
 const h=await pageBoot('client');
 try {
  const persisted=JSON.parse(JSON.stringify(Object.fromEntries(h.mods.uci.sections('homeproxy').map(s=>[s['.name'],s]))));
  let contents={direct:'old.example\n',proxy:'proxy.example\n'},fail=true;const writes=[],notes=[],post=h.mods.request.post;
  h.mods.ui.addNotification=(_title,body)=>notes.push(body.textContent);
  h.mods.request.post=async(url,req)=>{
   const [,obj,method,p]=req.params;
   if(method==='domainlist_read')return response(h,req,{content:contents[p.id]||''});
   if(method==='domainlist_write')throw Error('native Save must not call the legacy file setter');
   if(obj==='uci'&&method==='get')return response(h,req,{values:persisted});
   if(obj==='uci'&&method==='set'){writes.push(JSON.parse(JSON.stringify(p.values)));if(fail)return response(h,req,{},6);Object.assign(persisted[p.section],JSON.parse(JSON.stringify(p.values)));return response(h,req,{});}
   if(obj==='uci'&&method==='delete'){for(const k of p.options||[])delete persisted[p.section][k];return response(h,req,{});}
   return post(url,req);
  };
  await h.map.load();await h.map.reset();
  const o=h.map.lookupOption('_direct_list','diversion')[0];o.getUIElement('diversion').setValue('new.example\n');
  await assert.rejects(h.map.save(null,true),/ubus|RPC|status|error/i,'nonzero write must reject native Map.save');
  assert(writes.length>0);assert.equal(contents.direct,'old.example\n');
  assert.equal(persisted.diversion.direct_list,undefined,'failed UCI write never persists list text');
  assert.equal(o.formvalue('diversion'),'new.example\n','failed save keeps current draft');assert.equal(notes.length,1);
  fail=false;await h.map.save(null,true);await h.map.load();await h.map.reset();
  assert.equal(contents.direct,'old.example\n','native Save leaves legacy files untouched');
  assert.equal(persisted.diversion.direct_list,'new.example\n');
  assert.equal(o.formvalue('diversion'),'new.example\n');
  console.log('PASS domain native UCI Save: nonzero status rejects; legacy bytes untouched; draft retries and reloads successfully');
 } finally {h.w.close();}
}
async function log() {
 const h=await boot();
 try {
  await h.settle({results:[]});const notes=[];let clears=0;const post=h.mods.request.post;
  h.mods.ui.addNotification=(_title,body,severity)=>notes.push({text:body.textContent,severity});
  const reads=()=>h.calls.filter(c=>c.method==='log_read').length;
  h.log.text='original log bytes';
  for(const poll of h.polls)await poll();
  const area=h.root().querySelector('textarea'),before=reads();
  h.mods.request.post=async(url,req)=>req.params[2]==='log_clean'?(clears++,response(h,req,{result:true},6)):post(url,req);
  const button=h.button('Clean log');button.click();await until(()=>clears===1);await until(()=>!button.disabled);
  assert.equal(notes.length,1,'log clear must report nonzero native status');assert.equal(notes[0].severity,'error');assert.match(notes[0].text,/Unable to clear log/);
  assert.equal(area.value,'original log bytes');assert.equal(reads(),before,'failure must not trigger successful-clear refresh');
  console.log('PASS log clear: nonzero status reports error and retains original bytes without success refresh');
 } finally {h.w.close();}
}
async function connectivity() {
 const h=await boot();
 try {
  await h.settle({results:[]});
  const post=h.mods.request.post;
  const payload={results:[{site:'baidu',result:true,latency_ms:42}]};
  let status=0;
  h.mods.request.post=async(url,req)=>req.params[2]==='connection_check'?response(h,req,payload,status):post(url,req);
  const button=h.button('Test all');
  const row=()=>Array.from(h.root().querySelectorAll('tr')).find(r=>r.textContent.includes('Baidu')).textContent;
  button.click();await until(()=>row().includes('42 ms')&&!button.disabled);
  status=6;button.click();await until(()=>!button.disabled);
  assert.match(row(),/Failed/,'nonzero native status must reject success-shaped connectivity data');
  assert(!row().includes('42 ms'));
 } finally {h.w.close();}
}
async function reads() {
 const h=await pageBoot('client');
 try {
  // The fixture supplies a version for basic view setup. Use the production
  // helper's prototype method when testing the feature RPC itself.
  delete h.mods.homeproxy.getBuiltinFeatures;
  const replies={
   current_node_get:{mode:'urltest',active:{label:'fixture URLTest node'}},
   tailscale_status:{state:'NeedsLogin',auth_url:'https://login.example.invalid/'},
   singbox_get_features:{version:'fixture-version',with_quic:true},
   domainlist_read:{content:'legacy.example\n'}
  };
  let status=0;const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>Object.hasOwn(replies,req.params[2])?response(h,req,replies[req.params[2]],status):post(url,req);
  h.root().querySelector('li[data-tab="tailscale"] a').click();await tick();
  const direct=h.map.lookupOption('_direct_list','diversion')[0];
  const refresh=async()=>{
   await Promise.all(h.polls().map(p=>p()));
   const features=await h.mods.homeproxy.getBuiltinFeatures();
   let legacy;
   try { legacy=await direct.load('diversion'); }
   catch(e) { assert.match(String(e),/domainlist_read.*ubus code 6/); legacy='rejected'; }
   return {
    running:h.root().querySelector('#service_status strong').textContent,
    node:h.root().querySelector('#service_status').textContent.includes('fixture URLTest node'),
    login:!!h.root().querySelector('[data-name="_tailscale_status"] a'),
    features:JSON.parse(JSON.stringify(features)),legacy
   };
  };
  const success={running:'RUNNING',node:true,login:true,features:replies.singbox_get_features,legacy:'legacy.example\n'};
  assert.deepEqual(await refresh(),success,'zero statuses reach each consumer');
  status=6;
  assert.deepEqual(await refresh(),{running:'RUNNING',node:false,login:false,features:null,legacy:'rejected'},
    'nonzero statuses must not supply a node, login link, features or editable legacy domains');
  assert.match(h.root().querySelector('[data-name="_tailscale_status"]').textContent,/status is unavailable/);
  assert.match(h.root().querySelector('#service_status').textContent,/Current node status unavailable/);
  status=0;
  assert.deepEqual(await refresh(),success,'all read consumers recover on retry');
  const login=()=>h.root().querySelector('[data-name="_tailscale_status"] a');
  const link=login();
  replies.tailscale_status={state:'NeedsLogin',auth_url:'https://login.example.invalid',irrelevant:true};
  await refresh();
  assert.equal(login(),link,'equivalent validated login URL preserves native DOM identity');
  replies.tailscale_status.auth_url='https://login.example.invalid/new';
  await refresh();
  assert.notEqual(login(),link);
  assert.match(login().href,/\/new$/);
  replies.tailscale_status.auth_url='invalid';
  await refresh();
  assert.equal(login(),null);
  assert.match(h.root().querySelector('[data-name="_tailscale_status"]').textContent,/Waiting for the login link/);
  console.log('PASS native read RPCs: reject nonzero status without trusting payload; OK replies still render and load');
 } finally {h.w.close();}
}
async function capabilities() {
 for(const name of ['client','node','server']) {
  const h=await pageBoot(name,{}, {stack:'gvisor', values:{n1:{type:'hysteria2'},s1:{type:'hysteria2'}}});
  try {
   const post=h.mods.request.post;
   let payload={version:'fixture-version',with_gvisor:true,with_quic:true,with_clash_api:false}, status=6;
   delete h.mods.homeproxy.getBuiltinFeatures;
   h.mods.request.post=async(url,req)=>req.params[2]==='singbox_get_features'?response(h,req,payload,status):post(url,req);
   async function reopen() {
    h.root().remove();await tick();
    h.w.document.querySelector('#view').append(await h.app.render(await h.app.load()));
    return h.mods.dom.findClassInstance(h.root());
   }
   const before=JSON.stringify(h.mods.uci.sections('homeproxy'));
   let map=await reopen();
   assert(map.readonly,name+' protects settings after an RPC error');
   assert.match(h.root().textContent,/Unable to read sing-box capabilities/);
   await assert.rejects(map.save(null,true),/Reload this page/);
   assert.equal(JSON.stringify(h.mods.uci.sections('homeproxy')),before);
   status=0;const valid=payload;payload={};
   assert((await reopen()).readonly,name+' treats a missing version as unknown');
   payload=valid;map=await reopen();
   assert(!map.readonly,name+' recovers when the core version is known');
   if(name==='client')assert.equal(map.lookupOption('tcpip_stack','config')[0].formvalue('config'),'gvisor');
   if(name==='node') {
    const button=Array.from(h.root().querySelectorAll('[data-sid="n1"] button')).find(b=>b.textContent==='Test');
    assert(button?.disabled);assert.match(button.title,/Clash API/);
   }
   const persisted=JSON.parse(before);
   const sections=Object.fromEntries(persisted.map(s=>[s['.name'],s]));
   sections.n1.password=sections.s1.password='fixture-password';
   sections.n1.tls=sections.s1.tls='1';
   sections.s1.tls_cert_path='/etc/homeproxy/certs/server_publickey.pem';
   sections.s1.tls_key_path='/etc/homeproxy/certs/server_privatekey.pem';
   sections.n1.hysteria_obfs_password=sections.s1.hysteria_obfs_password='retained-fixture';
   sections.n1.hysteria_obfs_type=sections.s1.hysteria_obfs_type='salamander';
   const previousPost=h.mods.request.post;
   h.mods.request.post=async(url,req)=>{
    const [,obj,method,p]=req.params;
    if(method==='domainlist_read')return response(h,req,{content:''});
    if(obj==='uci'&&method==='get')return response(h,req,{values:sections});
    if(obj==='uci'&&method==='set'){Object.assign(sections[p.section],p.values);return response(h,req,{});}
    if(obj==='uci'&&method==='delete'){for(const k of p.options||[])delete sections[p.section][k];return response(h,req,{});}
    return previousPost(url,req);
   };
   payload={version:'fixture-cropped-core'};
   h.mods.uci.unload('homeproxy');map=await reopen();
   assert(!map.readonly,'known core without optional tags allows editing');
   if(name==='client') {
    const flag=()=>map.lookupOption('enabled','tailscale')[0];
    const checkbox=()=>h.w.document.getElementById(flag().cbid('tailscale')).querySelector('input[type=checkbox]');
    assert.match(h.root().textContent,/Tailscale is unavailable/);
    assert.equal(flag().formvalue('tailscale'),'1');
    assert(!checkbox().disabled,'existing setting can be disabled');
    assert(!walk(map).find(o=>o.option==='node'&&o.section.sectiontype==='domain_route').keylist.includes('tailscale'));
    flag().getUIElement('tailscale').setValue('0');map.checkDepends();
    await map.save(null,true);
    assert.equal(sections.tailscale.enabled,'0');
    assert(checkbox().disabled,'cannot re-enable after save on a cropped core');
   }
   let editor=map,sid='config',key='tcpip_stack',saved='gvisor',replacement='system';
   if(name!=='client') {
    sid=name==='node'?'n1':'s1';key='type';saved='hysteria2';replacement='socks';
    const grid=walk(map).find(o=>o.option==='type'&&o.section.sectiontype===name).section;
    await grid.renderMoreOptionsModal(sid);
    editor=h.mods.dom.findClassInstance(grid.getActiveModalMap());
    assert(walk(editor).find(o=>o.option==='hysteria_obfs_password').isActive(sid), 'saved protocol retains its dependent settings');
   }
   const option=editor.lookupOption(key,sid)[0];
   const select=h.w.document.getElementById('widget.'+option.cbid(sid));
   assert.equal(select.value,saved,name+' must not silently select the first supported value');
   assert.match(select.selectedOptions[0].textContent,/unavailable/i);
   assert(!Array.from(select.options).some(o=>o.value==='tuic'),'other unavailable protocols are not offered');
   await editor.save(null,true);
   assert.equal(sections[sid][key],saved,'native save preserves the unavailable selection');
   if(name!=='client') assert.equal(sections[sid].hysteria_obfs_password,'retained-fixture');
   option.getUIElement(sid).setValue(replacement);option.triggerValidation(sid);editor.checkDepends();
   await editor.save(null,true);
   assert.equal(sections[sid][key],replacement,'explicit supported choice is saved');
   assert(!h.w.document.getElementById('widget.'+option.cbid(sid)).querySelector('option[value="'+saved+'"]'));
  }finally{h.w.close();}
 }
}
(async()=>{const cases={upload,generate,readonlyGenerator,domain,log,connectivity,reads,capabilities};const names=process.argv.slice(2);for(const name of names.length?names:Object.keys(cases)){assert(cases[name],'known case');await cases[name]();}})().catch(e=>{console.error(e);process.exitCode=1;});
