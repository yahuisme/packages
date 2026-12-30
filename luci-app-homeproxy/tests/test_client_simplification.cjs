'use strict';
const assert=require('assert/strict');
const {pageBoot,tick}=require('../../tests/helpers/test_page_lifecycle.cjs');
async function until(check, message) {
 const deadline=performance.now()+3000;
 while(!check()) { assert(performance.now()<deadline,message); await new Promise(r=>setTimeout(r,5)); }
}
function response(h,req,value) {
 return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,value]}))};
}
(async()=>{
 const delayed=await pageBoot('client',{}, {resources:[{type:'dashboard',installed:false}]});
 try {
  const dashboard=()=>delayed.root().querySelector('[data-name="_dashboard_resources"]');
  let resume,installed=false,writes=0;
  const render=delayed.map.renderChildren;
  delayed.map.renderChildren=async function(...args) {
   const nodes=await render.apply(this,args);
   await new Promise(resolve=>resume=resolve);
   return nodes;
  };
  const post=delayed.mods.request.post;
  delayed.mods.request.post=async(url,req)=>{
   if(req.params[2]==='dashboard_manage') { writes++;installed=true;return response(delayed,req,{status:0}); }
   if(req.params[2]==='resources_get')return response(delayed,req,{resources:[{type:'dashboard',installed}]});
   return post(url,req);
  };
  const reset=delayed.map.reset();await until(()=>resume,'reset built a detached resource widget');
  dashboard().querySelector('button').click();await until(()=>/Remove/.test(dashboard().textContent),'live refresh');
  resume();await reset;await tick();
  await until(()=>/Remove/.test(dashboard().textContent),'late mount must not revert installed dashboard to Download');
  assert.equal(writes,1);
  console.log('PASS resource revision rechecked on late mount, no second mutation');
 } finally {delayed.w.close();}
 for(const name of ['client','server']) {
  const h=await pageBoot(name,{'Unknown version':'未知版本'});
  try {
   const title=async()=>{
    await Promise.all(h.polls().map(p=>p()));
    return h.root().querySelector('#service_status span span').textContent;
   };
   const label=name==='client'?'HomeProxy':'HomeProxy Server';
   assert.equal(await title(),label+' (sing-box v1.14.0)');
   h.root().remove();await tick();
   h.w.document.querySelector('#view').append(await h.app.render(['homeproxy',null,{hosts:{}}]));await tick();
   assert.equal(await title(),label+' (sing-box 未知版本)',name+' capability probe failure');
   assert(h.mods.dom.findClassInstance(h.root()).readonly);
  } finally {h.w.close();}
 }
 const service=await pageBoot('client');
 try {
  let reply;
  service.setHandler((obj,method)=>{
   if(obj==='service')return reply;
   if(method==='current_node_get')return {mode:'urltest',selected:true,active:{label:'last selection'}};
  });
  const instance=running=>({homeproxy:{instances:{'sing-box-c':{running}}}});
  const check=async(value,expected)=>{
   reply=value;await Promise.all(service.polls().map(p=>p()));
   const status=service.root().querySelector('#service_status');
   assert.equal(status.querySelector('strong').textContent,expected,JSON.stringify(value));
   if(expected!=='Status unavailable')assert.equal(status.textContent.includes('last selection'),expected==='RUNNING');
  };
  await check(instance(true),'RUNNING');
  for(const value of [instance(false),{}, {homeproxy:{}},{homeproxy:{instances:{}}}])await check(value,'NOT RUNNING');
  for(const value of [instance(null),instance('false'),{homeproxy:null},{homeproxy:{instances:[]}}])await check(value,'Status unavailable');
  await check(instance(true),'RUNNING');
  console.log('PASS client status: stopped suppresses stale URLTest; malformed flags stay unknown; recovery');
 } finally {service.w.close();}
 const saved=await pageBoot('client',{}, {values:{config:{dashboard_enabled:'0',dashboard_port:'9095',ipv6_support:'1'}}});
 try {
  const option=name=>saved.map.lookupOption(name,'config')[0];
  const set=(name,value)=>{
   option(name).getUIElement('config').setValue(value);
   option(name).triggerValidation('config');saved.map.checkDepends();
  };
  for(const field of ['routing_port','dashboard_port']) {
   set('dashboard_enabled','1');set('ipv6_support','0');set(field,'70000');
   await assert.rejects(saved.map.save(null,true),/invalid/i);
   assert(!saved.calls.some(c=>c.obj==='uci'&&['set','delete'].includes(c.method)));
   await saved.map.reset();await tick();
   for(const [name,value] of [['dashboard_enabled','0'],['ipv6_support','1']]) {
    assert.equal(saved.mods.uci.get('homeproxy','config',name),value,field+' rejection leaked '+name);
    assert.equal(option(name).formvalue('config'),value);
   }
  }
  set('routing_mode','global');set('dashboard_enabled','1');set('dashboard_port','9195');
  await saved.map.save(null,true);
  assert(saved.calls.some(c=>c.obj==='uci'&&c.method==='set'&&c.p.section==='config'&&c.p.values.dashboard_port==='9195'));
  console.log('PASS invalid routing/dashboard ports: no sibling edits in UCI, Reset or RPC; corrected save writes');
 } finally {saved.w.close();}
 const h=await pageBoot('client');
 try {
  const dashboard=()=>h.root().querySelector('[data-name="_dashboard_resources"]');
  assert(dashboard(),'dashboard management belongs beside its client settings');
  assert.match(dashboard().textContent,/Status unavailable/,'unknown never becomes absent');
  assert.equal(h.root().querySelector('[data-name="_open_dashboard"]'),null,'one management/open location');
  const option=n=>h.map.lookupOption(n,'config')[0];
  const routingOrder=Array.from(option('routing_mode').section.children).filter(o=>o.tab==='routing').map(o=>o.option);
  assert.equal(routingOrder.indexOf('routing_mode'),routingOrder.indexOf('china_dns_server')+1,'routing mode follows China DNS');
  const field=n=>h.root().querySelector('[data-name="'+n+'"]');
  assert.equal(field('dashboard_port').classList.contains('hidden'),true,'disabled dashboard details fully hidden');
  assert.equal(field('dashboard_secret').classList.contains('hidden'),true);
  assert.equal(option('dashboard_port').retain,true);assert.equal(option('dashboard_secret').retain,true);
  const widget=option('dashboard_enabled').getUIElement('config');widget.setValue('1');h.map.checkDepends();
  assert.equal(field('dashboard_port').classList.contains('hidden'),false);
  assert.equal(field('dashboard_secret').classList.contains('hidden'),false);
  assert.equal(h.root().querySelector('.cbi-tabmenu li[data-tab="advanced"]'),null,'routing options do not need a separate advanced tab');
  for(const n of ['main_urltest_interval','main_urltest_tolerance','main_urltest_interrupt_exist_connections','routing_port','tcpip_stack'])
   assert.equal(option(n).tab,'routing',n+' in routing settings');
  // Access lists use one native form, rather than an additional nested tab bar.
  assert.equal(h.root().querySelector('[data-name="_control"] .cbi-tabmenu'),null,'access control nested navigation removed');
  const diversion=h.root().querySelector('[data-name="_diversion"]');
  assert.equal(diversion.querySelectorAll('.cbi-tabmenu > li').length,2,'built-in lists share one tab; group table remains separate');
  const nativeTabs=[...h.root().querySelectorAll('.cbi-tabmenu > li')].filter(li=>li.closest('[data-name="_diversion"]')===null);
  assert.deepEqual(nativeTabs.map(li=>li.dataset.tab),['routing','dashboard','control','diversion','tailscale'],'five native client tabs');
  const routing=option('routing_mode').getUIElement('config');
  routing.setValue('global');h.map.checkDepends();
  assert.equal(field('_control').classList.contains('hidden'),false);
  const wan=()=>[...field('_control').querySelectorAll('h4')].find(el=>el.textContent==='WAN IP Policy');
  assert(wan(),'WAN heading exists in native form');
  routing.setValue('bypass_mainland_china');h.map.checkDepends();
  await h.map.reset();await tick();assert(dashboard());
  const dirty=option('dns_server').getUIElement('config');dirty.setValue('https://dns.google/dns-query');
  const originalRoot=h.root();
  const post=h.mods.request.post;
  const resources=[{type:'dashboard',installed:false}];let pending,writes=0;
  h.mods.request.post=async(url,req)=>{
   if(req.params[2]==='resources_get')return response(h,req,{resources});
   if(req.params[2]==='dashboard_manage') { writes++;return response(h,req,await new Promise(r=>pending=r)); }
   return post(url,req);
  };
  dashboard().querySelector('button').click();
  await until(()=>/Download/.test(dashboard().textContent),'resource retry settles');
  assert.equal(h.root(),originalRoot,'retry must not recreate the Map');
  assert.equal(dirty.getValue(),'https://dns.google/dns-query','resource retry retains unsaved settings');
  assert.equal(option('dns_server').getUIElement('config'),dirty,'native input widget is unchanged');
  for(const button of dashboard().querySelectorAll('button'))assert.equal(button.type,'button','resource controls must not submit the native form');
  dashboard().querySelector('button').click();await until(()=>writes===1,'download starts');
  assert(dashboard().querySelector('button').disabled,'resource action holds lock');
  assert.equal(dirty.getValue(),'https://dns.google/dns-query');
  resources[0].installed=true;resources[0].version='20261030000000';pending({status:0});
  await until(()=>/Remove/.test(dashboard().textContent),'download refresh settles');
  assert.equal(h.root(),originalRoot,'write refresh must not recreate the Map');
  assert.equal(option('dns_server').getUIElement('config'),dirty);
  assert.equal(dirty.getValue(),'https://dns.google/dns-query','resource write retains unsaved edits');
  assert.match(dashboard().textContent,/Downloaded|20261030000000/);
  console.log('PASS client: five native tabs; consolidated dashboard; hidden+retained values; routing options in routing settings; untabbed access; two diversion tabs; retry/write preserve dirty native inputs');
 } finally {h.w.close();}
 const race=await pageBoot('client',{}, {resources:[{type:'dashboard',installed:false}]});
 try {
  const dashboard=()=>race.root().querySelector('[data-name="_dashboard_resources"]');
  const post=race.mods.request.post;
  let finishWrite,finishReset,holdReset=false,installed=false;
  race.mods.request.post=async(url,req)=>{
   if(req.params[2]==='dashboard_manage')return response(race,req,await new Promise(r=>finishWrite=r));
   if(req.params[2]==='resources_get') {
    if(holdReset) {holdReset=false;return response(race,req,await new Promise(r=>finishReset=r));}
    return response(race,req,{resources:[{type:'dashboard',installed}]});
   }
   return post(url,req);
  };
  dashboard().querySelector('button').click();await until(()=>finishWrite,'held dashboard mutation starts');
  holdReset=true;const reset=race.map.reset();await until(()=>finishReset,'reset has an old status request');
  installed=true;finishWrite({status:0});
  await until(()=>/Remove/.test(dashboard().textContent),'mutation refresh has current installed status');
  finishReset({resources:[{type:'dashboard',installed:false}]});await reset;await tick();
  assert.match(dashboard().textContent,/Remove/,'reset status read started before mutation cannot replace newer installed state');
  console.log('PASS resource race: held pre-mutation status across native reset cannot replace post-write installed state');
 } finally {race.w.close();}
 const ro=await pageBoot('client',{}, {readonly:true});
 try {
  const dashboard=()=>ro.root().querySelector('[data-name="_dashboard_resources"]');
  assert(!dashboard().querySelector('button').disabled,'readonly status retry remains available');
  const post=ro.mods.request.post;
  ro.mods.request.post=async(url,req)=>req.params[2]==='resources_get' ? response(ro,req,{resources:[{type:'dashboard',installed:false}]}) : post(url,req);
  dashboard().querySelector('button').click();await until(()=>/Download/.test(dashboard().textContent),'readonly retry recovers status');
  assert(dashboard().querySelector('button').disabled,'readonly cannot download dashboard');
  dashboard().querySelector('button').click();await tick();
  assert.equal(ro.calls.filter(c=>['dashboard_manage','resources_update'].includes(c.method)).length,0,'readonly sends no mutation RPC');
  console.log('PASS client readonly: status retry available, recovered mutation controls remain disabled');
 } finally {ro.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
