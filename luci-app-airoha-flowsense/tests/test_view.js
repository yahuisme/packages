// Real LuCI view constructor and RPC declaration/reply handling; transport is isolated.
const fs = require('fs'), path = require('path'), assert = require('assert/strict'), { JSDOM } = require('jsdom');
const resources = process.env.LUCI_RESOURCE_DIR;
if (!resources) throw Error('Set LUCI_RESOURCE_DIR to local upstream LuCI resources');
const dom = new JSDOM('<body><div id="maincontent"><div id="view"></div></div></body>', {url:'http://router.invalid/',runScripts:'outside-only',pretendToBeVisual:true});
const w=dom.window;w._=s=>s;w.N_=(n,a,b)=>n===1?a:b;
w.document.body.style.color='#333'; // Explicit theme baseline for neutral labels.
w.eval(fs.readFileSync(path.join(resources,'cbi.js'),'utf8'));
w.eval(fs.readFileSync(path.join(resources,'luci.js'),'utf8').replace('window.LuCI = LuCI;','window.LuCI = LuCI; window.classes=classes; window.environment=env;'));
const mods=w.classes,L=w.L=Object.create(w.LuCI.prototype);
Object.assign(w.environment,{resource:'/resources',scriptname:'/cgi-bin/luci',sessionid:'fixture'});
let writable = process.env.READONLY_TEST !== '1';
L.hasViewPermission=()=>writable;
L.loaded=true;L.require=n=>Promise.resolve(mods[n]);w.E=mods.dom.create.bind(mods.dom);
const hostile='<img src=x onerror="window.auditXss=1"><svg onload="window.auditXss=2"></svg>&';
let notification;
const calls=[],polls=new Map();let overviewError=false,waitOverview=null,waitSave=null,saveError=false;
const sample={timestamp:1000,uptime:100,monitor:{target:'example.com',enabled:true},jitter:{last_ping:12,deviation:3,loss:4},interfaces:[{device:'lan1',speed:2500,carrier:1,stats:{rx_bytes:10,tx_bytes:20,rx_errors:7,tx_errors:9}}]};
const accelerationSample={hardware:{supported:true,enabled:true,configured:false},vlan:{supported:true,enabled:false,configured:true},pppoe:{supported:false,enabled:null,configured:null},ap:{supported:true,enabled:null,configured:true}};
let accelerationError=false, accelerationSaveError=false, waitAcceleration=null, waitAccelerationSave=null, accelerationPayload;
let staged=null, failure='', hold=null, injected=null;
const errorTest = process.env.ERROR_MESSAGES_TEST === '1';
if (errorTest) {
 const {execFileSync}=require('child_process'),os=require('os');
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'flowsense-lmo-'));
 w.TR={};
 try {
  const lmo=path.join(temp,'catalog.lmo');
  execFileSync(process.env.PO2LMO||path.resolve(resources,'../../../src/po2lmo'),[path.join(__dirname,'../po/zh_Hans/luci-app-airoha-flowsense.po'),lmo]);
  const bytes=fs.readFileSync(lmo);
  for(let i=bytes.readUInt32BE(bytes.length-4);i<bytes.length-4;i+=16)
   w.TR[bytes.readUInt32BE(i).toString(16).padStart(8,'0')]=bytes.subarray(bytes.readUInt32BE(i+8),bytes.readUInt32BE(i+8)+bytes.readUInt32BE(i+12)).toString();
  assert.equal(w._('Refresh current state'),'刷新当前状态');
  assert.equal(w._('No changes to save or apply.'),'没有需要保存或应用的更改。');
  assert.equal(w._('Not yet sampled'),'尚未采样');
  assert.equal(w._('Probe disabled'),'探测已关闭');
  assert.equal(w._('Probe failed'),'本次探测失败');
  assert.equal(w._('Window packet loss'),'采样窗口丢包率');
  assert.equal(w._('Probe target'),'探测目标');
  assert.equal(w._('Replies / probes'),'收到应答 / 探测次数');
  assert.equal(w._('Valid ports / total:'),'有效端口 / 总数：');
  assert.equal(w._('Current state refreshed.'),'当前状态已刷新。');
  assert.equal(w._('Runtime differs from the saved configuration. Unedited settings are left alone.'),'运行状态与已保存的配置不一致。未编辑的设置不会更改。');
  assert.equal(w._('Hardware status reflects firewall rules, not measured accelerated traffic.'),'硬件加速状态反映防火墙规则，不代表已测得加速流量。');
  assert.equal(w._('Settings were applied, but the current state could not be refreshed. Retry the read without applying again.'),'设置已应用，但当前状态刷新失败。请重试读取，无需再次应用。');
 } finally {fs.rmSync(temp,{recursive:true,force:true});}
}
mods.request.post=async(url,req)=>{
 if(Array.isArray(req))return {ok:true,status:200,json:()=>w.JSON.parse(JSON.stringify(req.map(r=>({jsonrpc:'2.0',id:r.id,result:[0,{values:{}}]}))))};
 const method=req.params[2],v=req.params[3];calls.push(method);
 if(req.params[1]==='uci')return {ok:true,status:200,json:()=>w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{values:{}}]}))};
 if(hold && method==='saveSettings')await hold.promise;
 let result;
 if(injected && method===injected.method && (!injected.skip || --injected.skip === 0)) {
  if(injected.transport) throw Error(hostile + ' RPC pending_changes');
  result=[0,injected.result];
 }
 else if(process.env.MONITOR_RPC && ['getTelemetry','getAcceleration','getSettings','saveSettings','applySettings'].includes(method)) {
  const output=require('child_process').execFileSync(process.env.MONITOR_BUSYBOX,
   ['ash',process.env.MONITOR_RPC,'call',method],{input:JSON.stringify({...v,ubus_rpc_session:'0123456789abcdef0123456789abcdef'}),
    env:{...process.env,PATH:process.env.MONITOR_PATH},encoding:'utf8'});
  result=[0,JSON.parse(output)];
 }
 else if(method==='getTelemetry')result=overviewError?[6]:[0,sample];
 else if(method==='getAcceleration'||method==='getAccelerationStatus')result=accelerationError?[6]:[0,accelerationSample];
 else if(method==='getSettings')result=[0,{success:true,pending:staged,monitor:overviewError?null:sample.monitor}];
 else if(method==='saveSettings'){if(failure==='save')result=[0,{success:false,error:'storage'}];else {const {expected,...next}=v;
  if(staged?.pppoe===1 && accelerationSample.pppoe.supported===false)assert.deepEqual(JSON.parse(expected),staged);
  staged=next;result=[0,{success:true}]}}
 else if(method==='applySettings'){
  assert.deepEqual(JSON.parse(v.expected),{hardware:staged.hardware,vlan:staged.vlan,pppoe:staged.pppoe,ap:staged.ap,target:staged.target,enabled:staged.enabled},'native RPC binds Apply to its saved fields');
  const a=['hardware','vlan','pppoe','ap'];let acc='unchanged',mon='unchanged';
  if(a.some(k=>staged[k]!==-1)) {acc=failure==='acc'?'failed':'applied';if(acc==='applied')a.forEach(k=>{if(staged[k]!==-1)accelerationSample[k]={supported:true,enabled:!!staged[k],configured:!!staged[k]};staged[k]=-1})}
  if(staged.enabled!==-1){mon=failure==='monitor'?'failed':'applied';if(mon==='applied'){sample.monitor={target:staged.target,enabled:!!staged.enabled};staged.enabled=-1;staged.target=''}}
  const success=acc!=='failed'&&mon!=='failed';if(success)staged=null;
  result=[0,{success,acceleration:acc,monitor:mon}];
 }else throw Error('unexpected RPC '+method);
 return {ok:true,status:200,json:()=>w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result}))};
};
function load(name,source){source=source||fs.readFileSync(path.join(resources,name+'.js'),'utf8');const deps=[...source.matchAll(/'require ([^';]+)';/g)].map(m=>m[1]);const C=w.Function(...deps,source)(...deps.map(n=>mods[n]));return mods[name]=new C();}
load('rpc');mods.ui={addNotification:(title,node)=>{notification=node;w.document.body.append(node)}};mods.poll.add=(fn,seconds)=>polls.set(seconds,fn);mods.poll.remove=fn=>{for(const [key,value] of polls)if(value===fn)polls.delete(key)};
load('validation');load('uci');mods.session={};mods.fs={};load('ui');mods.network={};mods.uci.load=()=>Promise.resolve();mods.uci.get=()=>null;load('form');
w.LuCI.prototype.hasViewPermission=()=>writable;
const nativeNotify=mods.ui.addNotification.bind(mods.ui);mods.ui.addNotification=(title,node,type)=>{notification=node;return nativeNotify(title,node,type)};
load('app',fs.readFileSync(path.join(__dirname,'../htdocs/luci-static/resources/view/airoha_flowsense/settings.js'),'utf8'));
const settle=()=>new Promise(r=>setTimeout(r,25));
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
function computedColor(node) {
 // jsdom leaves explicit `inherit` unresolved; follow the CSS inheritance chain.
 const color=w.getComputedStyle(node).color;
 return color==='inherit'||color===''?computedColor(node.parentElement):color;
}
function count(name){return calls.filter(n=>n===name).length;}
(async()=>{
 await settle();await settle();let root=w.document.querySelector('.flowsense-settings');
 if(process.env.MONITOR_RPC) {
  const expected=JSON.parse(process.env.MONITOR_EXPECTED);
  const control=id=>root.querySelector('[data-name="'+id+'"] input:not([type="hidden"])');
  const edit=(id,value)=>{const n=control(id);if(n.type==='checkbox')n.checked=value;else n.value=value;n.dispatchEvent(new w.Event(n.type==='checkbox'?'change':'input'));};
  const base=path.dirname(process.env.MONITOR_RPC),config=path.join(base,'etc/config/npu-monitor');
  const snapshot=()=>[fs.readFileSync(config,'utf8'),fs.statSync(config).mtimeMs];
  const before=snapshot();
  assert.equal(control('target').disabled,expected===null,'probe target must be editable for a confirmed default');
  assert.equal(control('enabled').disabled,expected===null);
  assert.equal(control('hardware').disabled,false);
  if(expected===null) {
   assert.equal(control('target').value,'');
   await mods.app.handleSave();assert.equal((await mods.app.load())[0].pending,null);
   assert(!fs.existsSync(path.join(base,'etc/flowsense')));
   edit('hardware',!control('hardware').checked);
   await mods.app.handleSave();assert.equal((await mods.app.load())[0].pending.enabled,-1);
   assert.deepEqual(snapshot(),before);assert(!fs.existsSync(path.join(base,'monitor-restarts')));
  } else {
   assert.equal(control('target').value,expected.target);assert.equal(control('enabled').checked,expected.enabled);
   edit('target','saved.example');edit('enabled',!expected.enabled);
   w.document.querySelector('.cbi-button-save').click();await settle();await settle();
   assert(notification.textContent.includes('not yet applied'));
   assert.deepEqual(snapshot(),before,'Save must not commit config');
   assert(!fs.existsSync(path.join(base,'monitor-restarts')));
   edit('target','discard.example');edit('enabled',expected.enabled);
   await mods.app.handleReset();assert.equal(control('target').value,'saved.example');assert.equal(control('enabled').checked,!expected.enabled);
   root.remove();root=await mods.app.render(await mods.app.load());w.document.querySelector('#view').prepend(root);
   assert.equal(control('target').value,'saved.example');assert.equal(control('enabled').checked,!expected.enabled);
   w.document.querySelector('.cbi-button-apply').click();await settle();await settle();
   assert(notification.textContent.includes('saved and applied'));
   const readback=await mods.app.load();
   assert.equal(readback[0].monitor.target,'saved.example');assert.equal(readback[0].monitor.enabled,!expected.enabled);
   assert.equal(readback[0].pending,null);
   edit('target','discard-after-apply.example');await mods.app.handleReset();assert.equal(control('target').value,'saved.example');
   assert(fs.existsSync(path.join(base,'monitor-restarts')));
  }
  assert.equal(count('apply'),0);console.log('PASS real UCI monitor -> real LuCI controls, Save, reload, Apply/readback, Reset');w.close();return;
 }
 // Native footer siblings remain clickable while LuCI disables the clicked control.
 const originalMonitor={...sample.monitor},originalAcceleration=JSON.parse(JSON.stringify(accelerationSample));
 const busyMessage=w._('Another settings operation is in progress. Try again later.');
 const button=name=>w.document.querySelector('.cbi-button-'+name);
 const until=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await settle();}throw Error('Timed out waiting for footer operation');};
 for(const first of ['save','apply'])for(const rejectSave of [false,true]) {
  const input=root.querySelector('[data-name="target"] input[type="text"]');
  const desired=first+(rejectSave?'-reject':'')+'-busy.example',oldRuntime=sample.monitor.target;
  input.value=desired;input.dispatchEvent(new w.Event('input'));
  const start=calls.length;hold=deferred();if(rejectSave)failure='save';
  button(first).click();await until(()=>calls.slice(start).includes('saveSettings'));
  const sibling=button(first==='save'?'apply':'save');
  assert(!sibling.disabled&&!sibling.hasAttribute('disabled'));
  sibling.click();await settle();
  assert.equal(notification && notification.textContent,busyMessage,'conflicting native action must explain busy state');
  assert.equal(calls.slice(start).filter(n=>n==='saveSettings').length,1);
  notification=null;button('reset').click();await settle();
  assert.equal(notification && notification.textContent,busyMessage,'Reset must explain busy state');
  assert.equal(input.value,desired,'busy Reset preserves edits');
  hold.resolve();await until(()=>!input.disabled);hold=null;failure='';await settle();
  assert.equal(calls.slice(start).filter(n=>n==='applySettings').length,first==='apply'&&!rejectSave?1:0);
  assert.equal(sample.monitor.target,first==='apply'&&!rejectSave?desired:oldRuntime);
  if(rejectSave)assert(notification.closest('.alert-message').classList.contains('error'));
  else assert.equal(notification.textContent,w._(first==='apply'?'Settings saved and applied.':'Settings saved; not yet applied.'));
  button('apply').click();await until(()=>!input.disabled&&sample.monitor.target===desired);await settle();
  assert.equal(staged,null,'retry must apply after the operation settles');
  input.value='discard.example';input.dispatchEvent(new w.Event('input'));
  button('reset').click();await settle();assert.equal(input.value,desired);
 }
 sample.monitor=originalMonitor;Object.assign(accelerationSample,originalAcceleration);staged=null;
 root.remove();root=await mods.app.render(await mods.app.load());w.document.querySelector('#view').prepend(root);
 if(errorTest) {
  const expected={pending_changes:'存在尚未处理的配置更改，请先应用或撤销这些更改后重试',invalid:'设置无效，请检查输入后重试',busy:'另一项设置操作正在进行，请稍后重试',storage:'无法读写已保存的设置，请检查存储空间和访问权限',prepare:'无法准备配置更新，请检查可用空间后重试',read:'无法读取当前配置或运行状态，请刷新页面后重试',unsupported:'设备不支持此设置，或相关系统参数不可写',ap_requires_vlan:'启用 AP 兼容模式需要同时启用 VLAN 加速',apply:'应用失败，已恢复原配置。请检查服务状态后重试。',rollback:'应用失败，且未能完整恢复原配置。请立即检查当前配置和服务状态。'};
  expected.probe_service='探测配置已保存，但无法确认服务状态。请检查服务后重试应用。';
  const unknown='操作失败，无法确定原因。请刷新页面并检查系统日志后重试。';
  let cases=0;
  for(const field of ['acceleration_error','monitor_error','error'])for(const [code,message] of [...Object.entries(expected),['future_code',unknown],['constructor',unknown],[hostile,unknown]]) {
   for(const method of field==='error'?['saveSettings','applySettings','getSettings','getSettingsAfterApply']:['applySettings']) {
    root.querySelector('[data-name="target"] input[type=text]').value='error-'+cases+'.example';
    injected={method:method==='getSettingsAfterApply'?'getSettings':method,skip:method==='getSettingsAfterApply'?2:0,result:{success:false,[field]:code}};
    if(method==='saveSettings')await mods.app.handleSave();else await mods.app.handleSaveApply();
    assert(notification.textContent.includes(message),`${method}/${field}/${code}: ${notification.textContent}`);
    assert(!notification.textContent.includes(code),`internal code leaked: ${code}`);
    assert(!notification.querySelector('img,svg'));
    assert(notification.closest('.alert-message').classList.contains(method==='getSettingsAfterApply'?'warning':'error'));
    if(method==='getSettingsAfterApply')assert(notification.textContent.includes(w._('Settings were applied, but the current state could not be refreshed. Retry the read without applying again.')));
    injected=null;await mods.app.refreshSettings();cases++;
   }
  }
  for(const method of ['saveSettings','getSettings','applySettings','getSettingsAfterApply','getAcceleration']) {
   root.querySelector('[data-name="target"] input[type=text]').value='error-'+cases+'.example';
   injected={method:method==='getSettingsAfterApply'?'getSettings':method,skip:method==='getSettingsAfterApply'?2:0,transport:true};await mods.app.handleSaveApply();
   assert(!/pending_changes|RPC|<img|Error/.test(notification.textContent),notification.textContent);
   assert(/[\u4e00-\u9fff]/.test(notification.textContent));
   assert(notification.closest('.alert-message').classList.contains(['getSettingsAfterApply','getAcceleration'].includes(method)?'warning':'error'));
   injected=null;await mods.app.refreshSettings();cases++;
  }
  root.querySelector('[data-name="target"] input[type=text]').value='error-'+cases+'.example';
  injected=null;await mods.app.handleSaveApply();assert.equal(staged,null);assert.equal(notification.textContent,'设置已保存并应用');
  assert.equal(count('apply'),0);console.log(`PASS ${cases} Chinese failure notification cases through real LuCI RPC/form/UI; retry passed`);w.close();return;
 }
 const footer=w.document.querySelector('.cbi-page-actions');assert(footer);assert(footer.querySelector('.cbi-button-save'));assert(footer.querySelector('.cbi-button-reset'));assert(footer.querySelector('.cbi-button-apply'));assert(footer.querySelector('.cbi-dropdown'));
 assert.equal(root.querySelectorAll('button,details').length,0);assert.equal(polls.size,0);
 assert.equal(root.querySelectorAll('h2').length,1);assert.equal(root.querySelector('h2').textContent,'Airoha FlowSense');assert(root.querySelector('h2 + .cbi-map-descr'));assert.equal(root.querySelectorAll('input[type=checkbox]').length,5);assert.equal(root.querySelectorAll('select').length,0);
 assert.equal(new Set([...root.querySelectorAll('input[type=checkbox]')].map(n=>n.className)).size,1);
 const edit=(id,value)=>{const n=root.querySelector('[data-name="'+id+'"] input:not([type="hidden"])');if(n.type==='checkbox')n.checked=value;else n.value=value;n.dispatchEvent(new w.Event(n.tagName==='INPUT'&&n.type!=='checkbox'?'input':'change'));};
 const control=id=>root.querySelector('[data-name="'+id+'"] input:not([type="hidden"])');
 assert(control('pppoe').indeterminate);assert(control('pppoe').disabled);
 for(const k of ['hardware','vlan','pppoe','ap'])accelerationSample[k]={supported:true,configured:k!=='ap',enabled:k!=='ap'};
 root.remove();root=await mods.app.render(await mods.app.load());w.document.querySelector('#view').prepend(root);await settle();
 for(const key of ['hardware','vlan','pppoe','ap']){const old=control(key).checked;edit(key,!old);await mods.app.handleSave();assert.equal(staged[key],+!old);await mods.app.handleSaveApply();assert.equal(accelerationSample[key].enabled,!old);edit(key,old);await mods.app.handleSaveApply();}
 edit('hardware',false);edit('target','saved.example');edit('enabled',false);
 const appliesBeforeSave=count('applySettings');footer.querySelector('.cbi-button-save').click();await settle();await settle();assert.equal(count('applySettings'),appliesBeforeSave);
 assert.equal(sample.monitor.target,'example.com');assert.equal(accelerationSample.hardware.enabled,true);assert.equal(staged.target,'saved.example');assert(notification.textContent.includes('not yet applied'));
 edit('target','discard.example');edit('hardware',true);await mods.app.handleReset();assert.equal(control('target').value,'saved.example');assert.equal(control('hardware').checked,false);
 root.remove();await settle();const data=await mods.app.load();root=await mods.app.render(data);w.document.querySelector('#view').prepend(root);await settle();assert.equal(control('target').value,'saved.example');assert.equal(control('hardware').checked,false);
 await mods.app.handleSaveApply();assert.equal(staged,null);assert.equal(sample.monitor.target,'saved.example');assert.equal(accelerationSample.hardware.enabled,false);assert(notification.textContent.includes('saved and applied'));
 edit('target','reset.example');await mods.app.handleReset();assert.equal(control('target').value,'saved.example');
 edit('target','partial.example');edit('hardware',true);failure='monitor';await mods.app.handleSaveApply();assert.equal(staged.hardware,-1);assert.equal(staged.target,'partial.example');assert.equal(accelerationSample.hardware.enabled,true);assert(notification.textContent.includes('Acceleration: Applied'));assert(notification.closest('.alert-message').classList.contains('error'));
 failure='';await mods.app.handleSaveApply();assert.equal(staged,null);assert.equal(sample.monitor.target,'partial.example');
 edit('hardware',false);failure='acc';await mods.app.handleSaveApply();assert.equal(staged.hardware,0);assert(notification.textContent.includes('Probe Settings: Unchanged'));failure='';await mods.app.handleSaveApply();assert.equal(staged,null);
 edit('target','failed.example');failure='save';await mods.app.handleSave();assert.equal(control('target').value,'failed.example');assert(notification.closest('.alert-message').classList.contains('error'));failure='';
 hold=deferred();const first=mods.app.handleSave();await settle();const writes=count('saveSettings');await mods.app.handleSaveApply();await mods.app.handleReset();assert.equal(count('saveSettings'),writes);assert(control('target').disabled);hold.resolve();await first;hold=null;
 writable=false;const before=calls.length;await mods.app.handleSave();await mods.app.handleSaveApply();await mods.app.handleReset();assert.equal(calls.length,before);await mods.app.handleReset();writable=true;
 // A completed Save belongs to its original view, not the next page.
 for(const action of ['handleSave','handleSaveApply']) {
  const value=action+'.example';edit('target',value);hold=deferred();
  const start=calls.length,lastNotice=notification,leaving=mods.app[action]();
  await until(()=>calls.slice(start).includes('saveSettings'));
  root.remove();hold.resolve();await leaving;hold=null;
  assert.equal(staged.target,value);
  assert.equal(notification,lastNotice,'a detached Save must not notify the next page');
  assert.deepEqual(calls.slice(start),['saveSettings'],'no readback or Apply for an abandoned form');
  if(action==='handleSave') {
   root=await mods.app.render(await mods.app.load());w.document.querySelector('#view').prepend(root);
   assert.equal(control('target').value,value);
  }
 }
 await settle();assert.equal(polls.size,0);
 assert.equal(count('getPpeEntries'),0);assert.equal(count('apply'),0);
 console.log('PASS real LuCI native footer/ComboButton, persistent Save transport, refresh, Reset, double-group/single-group Apply, partial/retry, failure, readonly, guard, telemetry cleanup');w.close();
})().catch(e=>{console.error(e);w.close();process.exitCode=1});
