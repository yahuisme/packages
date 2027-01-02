// Native LuCI settings must reuse committed monitor from the pending read RPC.
const fs=require('fs'),path=require('path'),Module=require('module');
const file=path.join(__dirname,'test_view.js');
let source=fs.readFileSync(file,'utf8').split('(async()=>{')[0];
source+=`(async()=>{
 await settle();await settle();let root=w.document.querySelector('.flowsense-settings');assert(root);
 const input=name=>root.querySelector('[data-name="'+name+'"] input:not([type="hidden"])');
 const edit=value=>{input('target').value=value;input('target').dispatchEvent(new w.Event('input'));};
 const remount=async()=>{
  root.remove();root=await mods.app.render(await mods.app.load());w.document.querySelector('#view').prepend(root);
  w.document.querySelector('.cbi-page-actions').replaceWith(mods.app.addFooter());
 };
 const action=name=>w.document.querySelector('.cbi-page-actions .cbi-button-'+name);
 assert.equal(count('getOverview') + count('getTelemetry'),0,'Settings must not request uptime, jitter or interfaces');
 assert.equal(count('getSettings'),1);assert.equal(count('getAcceleration'),1);
 for(const [key,state] of [['hardware','Enabled'],['vlan','Not enabled']]) {
  const help=input(key).closest('.cbi-value-field').querySelector('.cbi-value-description');
  assert.equal(help.textContent,'Current state: '+state+'. Unedited settings are left alone.');
 }
 const initialCalls=calls.length;
 await mods.app.handleSave();await mods.app.handleSaveApply();
 assert.deepEqual(calls.slice(initialCalls),[],'untouched form with no pending settings must not write or apply');
 assert.equal(notification.textContent,w._('No changes to save or apply.'));
 assert.equal(staged,null);
 assert.equal(input('target').value,'example.com');
 edit('saved.example');let before=calls.length;await mods.app.handleSave();
 assert.deepEqual(calls.slice(before),['saveSettings','getSettings']);
 edit('discard.example');await mods.app.handleReset();assert.equal(input('target').value,'saved.example');
 await remount();assert.equal(input('target').value,'saved.example');
 before=calls.length;await mods.app.handleSaveApply();
 assert.deepEqual(calls.slice(before),['saveSettings','getSettings','applySettings','getAcceleration','getSettings']);
 assert.equal(staged,null);assert.equal(sample.monitor.target,'saved.example');
 // Re-selecting an already enabled probe supplies explicit retry intent.
 for(const checked of [false,true]) {
  input('enabled').checked=checked;input('enabled').dispatchEvent(new w.Event('change'));
 }
 await mods.app.handleSave();assert.equal(staged.target,'saved.example');assert.equal(staged.enabled,1);
 await mods.app.handleSaveApply();assert.equal(staged,null);
 edit('partial.example');failure='monitor';await mods.app.handleSaveApply();
 assert.equal(staged.target,'partial.example');assert.equal(staged.hardware,-1);
 failure='';await mods.app.handleSaveApply();assert.equal(staged,null);
 overviewError=true;notification=null;await remount();assert(input('target').disabled);assert(!input('hardware').disabled);
 const monitorRetry=notification?.querySelector('button');assert(monitorRetry,'an unavailable initial monitor offers recovery without a full page reload');
 assert.match(notification.textContent,/current configuration/);
 const hardwareDraft=!input('hardware').checked;
 input('hardware').checked=hardwareDraft;input('hardware').dispatchEvent(new w.Event('change'));
 overviewError=false;before=calls.length;monitorRetry.click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert(!input('target').disabled);assert.equal(input('target').value,'partial.example');
 assert.equal(input('hardware').checked,hardwareDraft,'monitor recovery must preserve an editable acceleration draft');
 await mods.app.handleReset();assert.equal(input('hardware').checked,!hardwareDraft);
 // Pending failure must still carry independently observed monitor into readback.
 const post=mods.request.post;let reads=0;
 mods.request.post=async(url,req)=>{
  const response=await post(url,req);
  if(!Array.isArray(req)&&req.params[2]==='getSettings'&&++reads===2)
   return {ok:true,status:200,json:()=>w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{success:false,error:'storage',monitor:sample.monitor}]}))};
  return response;
 };
 edit('readback.example');await mods.app.handleSaveApply();assert(notification.textContent.includes('storage space'));
 assert.equal(input('target').value,'readback.example','known monitor readback remains visible');
 assert(input('target').disabled,'unverified pending settings are not editable');
 mods.request.post=post;
 before=calls.length;await mods.app.refreshSettings();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert(!input('target').disabled,'a successful read re-enables editing');
 // Save can succeed while its verification read fails, before any Apply.
 edit('unverified-save.example');
 injected={method:'getSettings',transport:true};before=calls.length;
 await mods.app.handleSaveApply();
 assert.deepEqual(calls.slice(before),['saveSettings','getSettings']);
 assert.equal(staged.target,'unverified-save.example');
 assert.equal(sample.monitor.target,'readback.example');
 assert(input('target').disabled,'a successful but unverified Save also locks writes');
 await mods.app.handleSaveApply();
 assert.deepEqual(calls.slice(before),['saveSettings','getSettings']);
 const refresh=notification.querySelector('button');assert(refresh,'the error offers read-only recovery');
 refresh.click();await settle();await settle();
 assert(input('target').disabled);
 assert(!notification.textContent.includes('Settings were applied'), 'a failed read-only retry cannot imply Apply ran');
 injected=null;notification.querySelector('button').click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['saveSettings','getSettings','getSettings','getAcceleration','getSettings','getAcceleration']);
 assert.equal(input('target').value,'unverified-save.example');assert(!input('target').disabled);
 assert.equal(sample.monitor.target,'readback.example','read-only recovery never applies');
 // An initial pending-read error should explain the lock and offer recovery,
 // including to a readonly viewer who can still see the committed monitor.
 for(const fault of ['storage','transport']) {
  writable=false;notification=null;
  injected=fault==='transport'?{method:'getSettings',transport:true}:
   {method:'getSettings',result:{success:false,error:'storage',monitor:sample.monitor}};
  await remount();
  assert(input('target').disabled);assert(input('hardware').disabled);
  assert.equal(input('target').value,fault==='storage'?'readback.example':'');
  assert(notification,'initial pending read failure explains the disabled form');
  assert.match(notification.textContent,fault==='storage'?/storage space/:/current configuration/);
  const retry=notification.querySelector('button');assert(retry,'initial pending read failure offers a read-only retry');
  injected=null;before=calls.length;retry.click();await settle();await settle();
  assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
  assert.equal(input('target').value,'unverified-save.example','recovery restores the saved baseline');
  assert(input('target').disabled,'recovery does not grant permission');
  assert(action('save').disabled && action('reset').disabled && action('apply').hasAttribute('disabled'));writable=true;
 }
 // Native addFooter snapshots Map.readonly when the view is first mounted.
 injected={method:'getSettings',transport:true};
 await remount();
 assert(action('save').disabled && action('reset').disabled && action('apply').hasAttribute('disabled'));
 injected=null;before=calls.length;notification.querySelector('button').click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert(!input('target').disabled && input('target').value==='unverified-save.example');
 assert(!action('save').disabled,'native Save must recover with the form after an initial pending-read failure');
 edit('discard.example');action('reset').click();await settle();assert.equal(input('target').value,'unverified-save.example');
 edit('footer.example');action('save').click();await settle();await settle();
 assert.equal(staged.target,'footer.example');assert.equal(sample.monitor.target,'readback.example');
 edit('unverified-save.example');action('apply').click();await settle();await settle();
 assert.equal(staged,null);assert.equal(sample.monitor.target,'unverified-save.example');
 const description=()=>root.querySelector('[data-name="hardware"] .cbi-value-description');
 accelerationError=true;notification=null;await remount();
 assert(input('hardware').disabled && input('hardware').indeterminate);
 assert.equal(description()?.textContent,'Unknown');
 const accelerationRetry=notification?.querySelector('button');assert(accelerationRetry,'an unavailable initial acceleration read offers recovery');
 edit('draft-during-outage.example');
 const enabledDraft=!input('enabled').checked;
 input('enabled').checked=enabledDraft;input('enabled').dispatchEvent(new w.Event('change'));
 accelerationError=false;before=calls.length;accelerationRetry.click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert.equal(input('target').value,'draft-during-outage.example','acceleration recovery must preserve the probe draft');
 assert.equal(input('enabled').checked,enabledDraft);
 await mods.app.handleReset();assert.equal(input('target').value,'unverified-save.example');
 assert(!input('hardware').disabled && !input('hardware').indeterminate);
 assert.equal(description()?.textContent,'Current state: Enabled. Unedited settings are left alone.','successful read replaces the old Unknown description with drift');
 accelerationError=true;await mods.app.refreshSettings();
 assert(input('hardware').disabled && input('hardware').indeterminate);
 assert.equal(description()?.textContent,'Unknown','a failed refresh shows the same inline state as a failed initial read');
 // An object reply is not necessarily a complete acceleration read.
 accelerationError=false;staged=null;
 const knownHardware={supported:true,enabled:true,configured:true};
 accelerationSample.hardware={...knownHardware,enabled:null};
 accelerationSample.ap={supported:false,enabled:null,configured:null};
 notification=null;await remount();
 assert(input('hardware').disabled && input('hardware').indeterminate);
 assert.match(notification?.textContent || '',/current configuration/);
 notification.querySelector('button').click();await settle();await settle();
 assert.match(notification.textContent,/current configuration/,'a partial refresh must not announce full recovery');
 assert(input('hardware').disabled);
 accelerationSample.hardware=knownHardware;
 before=calls.length;notification.querySelector('button').click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert.match(notification.textContent,/Current state refreshed/);
 assert(!input('hardware').disabled && input('ap').disabled,'explicit unsupported does not block recovery');
 accelerationSample.hardware={...knownHardware,supported:null};await remount();
 assert(input('hardware').disabled && input('hardware').indeterminate,'known nft rule is not PPE write capability');
 accelerationSample.hardware=knownHardware;
 // Refresh must merge untouched monitor fields with the new committed state.
 sample.monitor={target:'raid.example',enabled:true};
 accelerationError=true;notification=null;await remount();edit('draft-only.example');
 sample.monitor={target:'raid.example',enabled:false};
 accelerationError=false;notification.querySelector('button').click();await settle();await settle();
 assert.equal(input('target').value,'draft-only.example');
 assert.equal(input('enabled').checked,false,'a draft target must not retain the stale enabled flag');
 await mods.app.handleSaveApply();
 assert.deepEqual(sample.monitor,{target:'draft-only.example',enabled:false});
 // A committed acceleration-only change can lose monitor readback independently.
 input('hardware').checked=false;input('hardware').dispatchEvent(new w.Event('change'));
 overviewError=true;await mods.app.handleSaveApply();
 assert.equal(accelerationSample.hardware.configured,false);assert.equal(staged,null);
 assert(input('target').disabled);assert(input('enabled').indeterminate);
 const recover=notification.querySelector('button');assert(recover,'lost monitor after acceleration Apply must offer read-only recovery');
 overviewError=false;before=calls.length;recover.click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert(!input('target').disabled);assert.equal(input('target').value,'draft-only.example');
 // A valid RPC envelope may still lose just one previously editable flag.
 edit('probe-only.example');
 injected={method:'getAcceleration',result:{...accelerationSample,hardware:{...knownHardware,enabled:null}}};
 await mods.app.handleSaveApply();assert.equal(sample.monitor.target,'probe-only.example');
 assert(input('hardware').disabled && input('hardware').indeterminate);
 const readFlags=notification.querySelector('button');assert(readFlags,'lost acceleration flag needs read-only recovery');
 injected=null;before=calls.length;readFlags.click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert(!input('hardware').disabled && !input('hardware').checked);
 // An Apply refusal and a partial read failure can occur independently.
 edit('refused-probe.example');overviewError=true;
 injected={method:'applySettings',result:{success:false,error:'busy'}};
 await mods.app.handleSaveApply();
 assert.match(notification.textContent,/Another settings operation/);
 assert(input('target').disabled && !input('hardware').disabled);
 const retryPartial=notification.querySelector('button');
 assert(retryPartial,'a refused Apply with a partial read still needs read-only recovery');
 injected=null;overviewError=false;before=calls.length;retryPartial.click();await settle();await settle();
 assert.deepEqual(calls.slice(before),['getSettings','getAcceleration']);
 assert.equal(input('target').value,'refused-probe.example');
 assert(!input('target').disabled);
 writable=false;await remount();before=calls.length;await mods.app.handleSaveApply();await mods.app.handleReset();assert.equal(calls.length,before);
 assert(input('target').disabled);assert.equal(count('getOverview') + count('getTelemetry'),0);assert.equal(polls.size,0);
 console.log('PASS Settings committed monitor reuse, RPC counts, Save/Reset/reload, Apply/partial retry, unknown/readonly and pending-error readback');w.close();
})().catch(e=>{console.error(e);w.close();process.exitCode=1});`;
const m=new Module(file,module);m.filename=file;m.paths=Module._nodeModulePaths(__dirname);m._compile(source,file);
