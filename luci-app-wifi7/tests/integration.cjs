// Independent integration audit: application and actual LuCI modules, fixture transport only.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict');
const {JSDOM}=require('jsdom');
const ROOT=process.env.LUCI_RESOURCE_DIR;
const APP=process.env.WIFI7_JS||path.join(__dirname,'../htdocs/luci-static/resources/view/wifi7/index.js');
const OUT=process.env.AUDIT_OUT;
const SOURCE=fs.readFileSync(APP,'utf8'), TELEMETRY=fs.readFileSync(path.join(path.dirname(APP),'../../wifi7/telemetry.js'),'utf8'), MLO=fs.readFileSync(path.join(path.dirname(APP),'../../wifi7/mlo.js'),'utf8');
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const tick=()=>new Promise(r=>setImmediate(r));
async function boot({readonly=false,missing=false,frequencyFailure=false,zeroPower=false,hidden=false,setup,freqlist,config,reply,
 firmware={code:0,stdout:'firmware version fixture'}}={}) {
 const j=new JSDOM('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="maincontent"><div id="view"></div></div></body></html>',{url:'http://localhost/cgi-bin/luci/admin/network/wifi7',runScripts:'outside-only',pretendToBeVisual:true}),w=j.window;
 if(setup)setup(w);
 const translations=process.env.WIFI7_TRANSLATIONS?JSON.parse(fs.readFileSync(process.env.WIFI7_TRANSLATIONS,'utf8')):{};
 if(hidden)Object.defineProperty(w.document,'visibilityState',{configurable:true,value:'hidden'});
 w._=s=>translations[s]||s;w.N_=(n,a,b)=>n===1?a:b;w.scrollTo=()=>{};w.confirm=()=>true;
 let core=fs.readFileSync(ROOT+'/luci.js','utf8').replace('window.LuCI = LuCI;','window.LuCI = LuCI; window.__classes=classes; window.__env=env;');
 w.eval(fs.readFileSync(ROOT+'/cbi.js','utf8'));w.TR={};
 for(const [key,value] of Object.entries(translations))w.TR[w.sfh(w.trimws(key))]=value;
 if(process.env.WIFI7_LMO){
  const data=fs.readFileSync(process.env.WIFI7_LMO),index=data.readUInt32BE(data.length-4);
  assert(index<=data.length-4 && (data.length-4-index)%16===0);
  for(let p=index;p<data.length-4;p+=16){const key=data.readUInt32BE(p),offset=data.readUInt32BE(p+8),length=data.readUInt32BE(p+12);assert(offset+length<=index);w.TR[key.toString(16).padStart(8,'0')]=data.subarray(offset,offset+length).toString('utf8');}
 }
 w.eval(core);
 const mods=w.__classes,L=w.L=Object.create(w.LuCI.prototype);
 Object.assign(w.__env,{resource:'/luci-static/resources',media:'/luci-static/bootstrap',scriptname:'/cgi-bin/luci',requestpath:['admin','network','wifi7'],sessionid:'fixture',apply_rollback:30});
 L.require=n=>Promise.resolve(mods[n]);L.hasViewPermission=()=>!readonly;w.E=mods.dom.create.bind(mods.dom);
 const clone=x=>w.JSON.parse(JSON.stringify(x));
 const initial={radio0:{'.name':'radio0','.type':'wifi-device','.index':0,band:'2g',channel:'13',country:'00',htmode:'HE20'},radio1:{'.name':'radio1','.type':'wifi-device','.index':1,band:'5g',channel:'104',country:'AU',htmode:'VENDOR_UNKNOWN'},radio2:{'.name':'radio2','.type':'wifi-device','.index':2,band:'6g',channel:'37',country:'AU',htmode:'EHT160'}};
 if(missing)delete initial.radio0.htmode;
 if(zeroPower)initial.radio0.txpower='0';
 let staged=clone(config||initial),committed=clone(config||initial);const calls=[],notifications=[],errors=[];
 w.addEventListener('error',e=>errors.push(String(e.error||e.message)));
 const state={applyCode:0,generation:0,frequencyFailure};
 function stdout(){return `@@ devices 0\nInterface ap-mld\n - link ID 7 link addr aa:bb:cc:dd:ee:03\n channel 36 (5180 MHz), width: 80 MHz\n - link ID 9 link addr aa:bb:cc:dd:ee:04\n channel 37 (6135 MHz), width: 160 MHz\n@@ stations ap-mld 0\nStation aa:bb:cc:dd:ee:01 (on ap-mld)\n connected time: ${100+state.generation}\n Link 7:\n signal: -42 [-43, -44] dBm\n tx bitrate: 1200.0 MBit/s 80MHz EHT-MCS 11\n Link 9:\n tx bitrate: 2400.0 MBit/s 160MHz EHT-MCS 11\n@@ hostapd ap-mld_link7 0\nstate=DFS\nfreq=5260\nchan_util_avg=128\ncac_time_left_seconds=37\n`;}
 mods.request.post=async(url,req)=>{
  assert.equal(req.method,'call');const [,object,method,p]=req.params;calls.push({object,method,params:JSON.parse(JSON.stringify(p))});let result;
  if(reply)result=reply(object,method,p);
  if(result!==undefined)return {ok:true,status:200,json:()=>clone({jsonrpc:'2.0',id:req.id,result})};
  if(object==='uci') {
   if(method==='get')result=[0,{values:staged}];
   else if(method==='changes')result=[0,{changes:{}}];
   else if(method==='set'){Object.assign(staged[p.section],clone(p.values));result=[0];}
   else if(method==='delete'){
    if(p.options==null)delete staged[p.section];
    else for(const k of p.options)delete staged[p.section][k];
    result=[0];
   }
   else if(method==='apply'){assert.equal(p.rollback,true);if(!state.applyCode)committed=clone(staged);result=state.applyCode?(state.ubusFailure?[state.applyCode]:[0,state.applyCode]):[0];}
   else if(method==='confirm')result=[0];
   else throw Error('Unhandled UCI method '+method);
  } else if(object==='luci-rpc'&&method==='getWirelessDevices')result=[0,{radio0:{up:true,interfaces:[]},radio1:{up:true,interfaces:[{section:'mlo0',ifname:'ap-mld',mld:true}]},radio2:{up:true,interfaces:[]}}];
  else if(object==='iwinfo') {
   if(method==='freqlist')result=state.frequencyFailure?[6]:[0,{results:freqlist ? freqlist(staged,p.device) : [{channel:13,mhz:2472},{channel:36,mhz:5180},{channel:40,mhz:5200,restricted:true,flags:['no_ir']},{channel:37,mhz:6135},...(staged.radio0.country==='US'?[{channel:11,mhz:2462}]:[])]}];
   else if(method==='devices')result=[0,{devices:['ap-mld']}];
   else if(method==='assoclist')result=[0,{results:[{mac:'aa:bb:cc:dd:ee:01',signal:-42,tx:{rate:1200000,eht:true,mhz:80}}]}];
   else if(method==='info')result=[0,{frequency:5180,channel:36,txpower:25,htmode:'HE80',htmodes:['HE20','HE40','HE80']}];
  } else if(object==='file'&&method==='exec')result=[0,p.command==='/usr/libexec/wifi7-firmware'?firmware:{code:0,stdout:stdout()}];
  else if(object==='session')result=[0,{access:!readonly}];
  if(!result)throw Error('Unhandled RPC '+object+'/'+method);
  const body=clone({jsonrpc:'2.0',id:req.id,result});return {ok:true,status:200,json:()=>body};
 };
 function load(n,src){src=src||fs.readFileSync(ROOT+'/'+n+'.js','utf8');const deps=[...src.matchAll(/'require ([^';]+)';/g)].map(m=>m[1]),names=deps.map(x=>x.split(' as ')[1]||x.split('.').at(-1)),values=deps.map(x=>mods[x.split(' as ')[0]]);const C=w.Function(...names,src)(...values);return mods[n]=typeof C==='function'?new C():C;}
 load('rpc');load('uci');
 const applyRejections=[],realApply=mods.uci.apply;mods.uci.apply=function(...args){return realApply.apply(this,args).catch(e=>{applyRejections.push({type:typeof e,value:String(e)});throw e;});};
 mods.fs={};load('validation');load('ui');load('form');
 mods.ui.addNotification=(title,node,type)=>notifications.push({text:node.textContent,type});
 const polls=new Set();mods.poll.add=f=>polls.add(f);mods.poll.remove=f=>polls.delete(f);L.loaded=true;
 mods.network={flushCache:async()=>{},getWifiDevices:async()=>Object.keys(staged).map(id=>({getName:()=>id,isUp:()=>true})),getWifiNetworks:async()=>[{getIfname:()=>'ap-mld',getWifiDeviceName:()=>'radio1',getSSID:()=>'Fixture MLO'}]};
 load('wifi7.telemetry',TELEMETRY);load('wifi7.mlo',MLO);const app=load('app',SOURCE);
 const deadline=Date.now()+3000;while(!w.document.querySelector('.wifi7-map') && Date.now()<deadline)await tick();
 await tick();const node=w.document.querySelector('.wifi7-map');assert.ok(node,'real view constructor must mount parent');assert.equal(node.querySelectorAll('.cbi-tabmenu a').length,4);assert.equal(node.querySelectorAll('.mlo-map').length,0,'MLO must not auto-mount');
 const q=s=>node.querySelector(s),field=(id,key)=>q('#wifi7-'+id+'-'+key),save=q('.cbi-button-apply');
 async function clickSave(){save.click();await tick();const deadline=Date.now()+5000;while(save.disabled&&!readonly&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));await tick();assert.ok(!save.disabled||readonly,'save did not settle');assert.deepEqual(errors,[]);}
 return {j,w,node,mods,polls,q,field,save,calls,state,notifications,applyRejections,clickSave,poll:async()=>{await Promise.all([...polls].map(f=>f()));await tick()},tab:async i=>{q('.cbi-tabmenu').children[i].querySelector('a').click();await tick()},db:()=>({staged,committed}),writes:()=>calls.filter(c=>c.object==='uci'&&['set','delete','apply','confirm'].includes(c.method))};
}
module.exports={boot};
async function main(){if(OUT)fs.mkdirSync(OUT,{recursive:true});const results=[];
 async function test(name,fn,opts){let h;try{h=await boot(opts);await fn(h);results.push({name,pass:true});}catch(e){results.push({name,pass:false,error:e.stack});}finally{if(h){if(OUT)fs.writeFileSync(path.join(OUT,name+'.rpc.json'),JSON.stringify(h.calls,null,2));h.j.window.close();}}console.log((results.at(-1).pass?'PASS ':'FAIL ')+name);}
 await test('retry after radio staging readback failure uses the latest edits',async h=>{
  const post=h.mods.request.post; let fail=true;
  h.mods.request.post=async(url,req)=>{
   if(fail && req.params[1]==='uci' && req.params[2]==='get') {fail=false;throw Error('readback failed');}
   return post(url,req);
  };
  h.field('radio0','power').value='24';await h.clickSave();
  assert.equal(h.db().staged.radio0.txpower,'24');assert.equal(h.db().committed.radio0.txpower,undefined);
  h.field('radio0','power').value='20';await h.clickSave();
  assert.equal(h.db().committed.radio0.txpower,'20');
 });
 await test('lost radio set reply then clear the new override',async h=>{
  const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   const result=await post(url,req);
   if(req.params[1]==='uci' && req.params[2]==='set') throw Error('reply lost');
   return result;
  };
  h.field('radio0','power').value='24';await h.clickSave();
  assert.equal(h.db().staged.radio0.txpower,'24');assert.equal(h.db().committed.radio0.txpower,undefined);
  h.mods.request.post=post;h.field('radio0','power').value='';await h.clickSave();
  assert.equal(h.db().committed.radio0.txpower,undefined);
 });
 await test('persistent staging readback failure blocks both Apply buttons',async h=>{
  await h.tab(2);
  const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='uci' && req.params[2]==='get') throw Error('offline');
   return post(url,req);
  };
  h.field('radio0','power').value='24';h.save.click();await tick();
  assert.match(h.notifications.at(-1).text,/Reload this page/);
  assert(h.save.disabled && h.q('[data-mlo-action="apply"]').disabled);
  assert.deepEqual(h.writes().map(c=>c.method),['set']);
 });
 let networkFailed=0;
 await test('failed MLO network load retries on the same page',async h=>{
  await h.tab(2);assert.match(h.node.textContent,/MLO configuration is unavailable/);
  await h.tab(2);assert(h.q('.mlo-map'));assert.equal(h.polls.size,2);
 },{reply:(o,m,p)=>o==='uci' && m==='get' && p.config==='network' && !networkFailed++ ? [7] : undefined});
 await test('post-apply refresh failure does not report failed commit',async h=>{h.field('radio0','power').value='24';const load=h.mods.uci.load;let failReload=false;const apply=h.mods.uci.apply;h.mods.uci.apply=function(){return apply.call(this).then(value=>{failReload=true;return value;});};h.mods.uci.load=function(...args){return failReload?Promise.reject(new Error('fixture refresh failure')):load.apply(this,args);};await h.clickSave();assert(h.calls.some(c=>c.object==='uci'&&c.method==='apply'));assert.equal(h.notifications.at(-1).text,'Configuration applied, but runtime status refresh failed. Operation failed. Please retry.');});
 await test('confirmed radio apply retries readback only',async h=>{
  const post=h.mods.request.post;let confirmed=false,failures=2;
  h.mods.request.post=async(url,req)=>{
   const [,object,method,p]=req.params;
   if(object==='uci'&&method==='confirm')confirmed=true;
   if(confirmed&&object==='uci'&&method==='get'&&p.config==='wireless'&&failures>0){
    failures--;return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[7]}))};
   }
   return post(url,req);
  };
  h.field('radio0','power').value='24';await h.clickSave();
  assert.equal(h.db().committed.radio0.txpower,'24');assert.match(h.notifications.at(-1).text,/Configuration applied, but/);
  assert.equal(h.save.textContent,h.w._('Refresh applied configuration'));assert(h.field('radio0','power').disabled);
  const writes=h.writes().length;
  await h.clickSave();assert.equal(h.writes().length,writes,'failed recovery must not replay a confirmed apply');
  assert.match(h.notifications.at(-1).text,/Configuration applied, but/);
  await h.clickSave();assert.equal(h.writes().length,writes,'successful recovery is also read-only');
  assert.equal(h.field('radio0','power').value,'24');assert.equal(h.notifications.at(-1).type,'info');
  assert.equal(h.save.textContent,h.w._('Save & Apply'));assert(!h.field('radio0','power').disabled);
  await h.clickSave();assert.equal(h.writes().length,writes,'unchanged click after recovery is a no-op');
  h.field('radio0','power').value='25';await h.clickSave();assert.equal(h.db().committed.radio0.txpower,'25','fresh edit is not mistaken for recovery');
 });
 await test('detaching during held overview refresh cancels queued client gather',async h=>{
  await h.poll();const post=h.mods.request.post;let release;
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='luci-rpc'&&req.params[2]==='getWirelessDevices'&&!release)await new Promise(r=>release=r);
   return post(url,req);
  };
  const pending=h.poll();for(let i=0;i<100&&!release;i++)await tick();assert(release);
  await h.tab(3);h.node.remove();await tick();
  const before=h.calls.length;release();await pending;await tick();
  assert.deepEqual(h.calls.slice(before).map(c=>c.method),['getWirelessDevices'],'only the already-issued held request may finish');
 });
 await test('reselecting active clients during a poll does not trigger another burst',async h=>{
  await h.poll();const post=h.mods.request.post;let release;
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='iwinfo'&&req.params[2]==='devices'&&!release)await new Promise(r=>release=r);
   return post(url,req);
  };
  const start=h.calls.length, full=()=>h.calls.slice(start).filter(c=>c.params.command==='/usr/libexec/wifi7-status').length;
  await h.tab(3);for(let i=0;i<100&&!release;i++)await tick();assert(release);
  await h.tab(3);await h.tab(3);
  await h.tab(2);await h.tab(3); // Return while the same client enumeration is still in flight.
  const pending=h.poll();release();await pending;
  assert(h.q('details'),'the accepted client sample still paints');
  assert.equal(full(),1,'reselecting the active pane must not queue a duplicate full collector');
  await h.poll();assert.equal(full(),2,'next scheduled refresh still runs');
 });
 await test('timed-out client enumeration cannot start an old station scan',async h=>{
  await h.poll();await h.tab(3);await h.poll();
  const post=h.mods.request.post, setTimeout=h.w.setTimeout.bind(h.w), clearTimeout=h.w.clearTimeout.bind(h.w);
  const deadlines=new Map();let next=-1,release;
  h.w.setTimeout=(fn,ms,...args)=>{
   if(ms!==12000)return setTimeout(fn,ms,...args);
   deadlines.set(next,fn);return next--;
  };
  h.w.clearTimeout=id=>id<0?deadlines.delete(id):clearTimeout(id);
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='iwinfo'&&req.params[2]==='devices')await new Promise(r=>release=r);
   return post(url,req);
  };
  const scanCalls=()=>h.calls.filter(c=>c.object==='iwinfo'&&(c.method==='assoclist'||c.params.device==='ap-mld')).length;
  const before=scanCalls(), pending=h.poll();
  await tick();assert(release,'fixture held a live device enumeration');
  assert.equal(deadlines.size,1,'unrelated requests finished, leaving only the enumeration deadline');
  [...deadlines.values()][0]();await pending;
  h.mods.request.post=post;
  release();await tick();
  assert.equal(scanCalls(),before,'late enumeration must not issue station or per-interface requests');
  await h.poll();
  assert.equal(scanCalls(),before+2,'a fresh client poll still scans normally');
 });
 for(const exit of ['detach','other tab','background']) await test('client enumeration does not start per-interface requests after '+exit,async h=>{
  await h.poll();const post=h.mods.request.post;let hold=false,release;
  h.mods.request.post=async(url,req)=>{
   const [,object,method,params]=req.params;
   if(object==='file'&&method==='exec'&&params.command==='/usr/libexec/wifi7-status')
    return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{code:0,stdout:'@@ devices 0\nInterface ap-mld\n channel 36 (5180 MHz), width: 80 MHz\n'}]}))};
   if(hold&&object==='iwinfo'&&method==='devices'&&!release)await new Promise(r=>release=r);
   return post(url,req);
  };
  await h.tab(3);await h.poll();
  const detail=h.q('details');assert(detail,'iwinfo is the only source of this client');detail.open=true;
  hold=true;const pending=h.poll();await tick();assert(release,'client tab reaches device enumeration');
  const before=h.calls.length;
  if(exit==='detach')h.node.remove();
  else if(exit==='other tab')await h.tab(0);
  else Object.defineProperty(h.w.document,'visibilityState',{configurable:true,value:'hidden'});
  release();await pending;
  const clientCalls=()=>h.calls.slice(before).filter(c=>c.object==='iwinfo'&&(c.method==='devices'||c.method==='assoclist'||c.params.device==='ap-mld')).map(c=>c.method);
  assert.deepEqual(clientCalls(),['devices'],'only the already-issued enumeration may finish');
  if(exit==='detach')return;
  assert.equal(h.q('details'),detail,'skipping collection retains the existing iwinfo client');
  assert(detail.open,'skipping collection retains the expanded state');
  await h.poll();
  assert.equal(h.q('details'),detail,'summary-only polls must not replace the client cache');
  Object.defineProperty(h.w.document,'visibilityState',{configurable:true,value:'visible'});
  await h.tab(3);await h.poll();
  assert(clientCalls().includes('assoclist'),'returning to clients resumes per-interface requests');
  assert.equal(h.q('details'),detail,'a successful fresh poll reuses the client');assert(detail.open);
 });
 await test('iw reports HT as plain MCS, not Legacy',async h=>{
  const post=h.mods.request.post;
  const stdout=`@@ devices 0\nInterface ap-mld\n@@ stations ap-mld 0\nStation aa:bb:cc:dd:ee:01\n tx bitrate: 150.0 MBit/s MCS 7 40MHz short GI\nStation aa:bb:cc:dd:ee:02\n tx bitrate: 54.0 MBit/s\nStation aa:bb:cc:dd:ee:03\n tx bitrate: 433.3 MBit/s VHT-MCS 9 80MHz\n`;
  h.mods.request.post=async(url,req)=>req.params[3].command==='/usr/libexec/wifi7-status'
   ? {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{code:0,stdout}]}))}
   : post(url,req);
  await h.tab(3);await h.poll();
  const labels=[...h.node.querySelectorAll('.wifi7-client-summary')].map(n=>n.textContent);
  assert.match(labels[0],/Wi-Fi 4 \/ 40 MHz/);
  assert.match(labels[1],/Legacy/);
  assert.match(labels[2],/Wi-Fi 5 \/ 80 MHz/);
  const Set=h.w.Set;let singleSets=0;
  h.w.Set=class extends Set {constructor(keys){super(keys);if(keys?.length===1&&keys[0]==='station')singleSets++;}};
  await h.poll();
  assert.equal(singleSets,0,'single-link stations do not need a link index');
  assert.deepEqual([...h.node.querySelectorAll('.wifi7-client-summary')].map(n=>n.textContent),labels);
 });
 await test('MLO summary uses the widest measured direction and its protocol',async h=>{
  const post=h.mods.request.post;
  const payload=`@@ devices 0\nInterface ap-mld\n - link ID 7\n channel 36 (5180 MHz), width: 80 MHz\n - link ID 9\n channel 2 (5935 MHz), width: 160 MHz\n@@ stations ap-mld 0\nStation aa:bb:cc:dd:ee:01\n Link 7:\n tx bitrate: 1200.0 MBit/s EHT-MCS 11\n rx bitrate: 1200.0 MBit/s 80MHz EHT-MCS 11\n Link 9:\n tx bitrate: 2400.0 MBit/s 40MHz EHT-MCS 11\n rx bitrate: 2000.54 MBit/s 160MHz HE-MCS 11\nStation aa:bb:cc:dd:ee:02\n Link 7:\n tx bitrate: 1200.0 MBit/s EHT-MCS 11\n Link 9:\n tx bitrate: 2400.0 MBit/s EHT-MCS 11\n`;
  h.mods.request.post=async(url,req)=>req.params[3].command==='/usr/libexec/wifi7-status'
   ? {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{code:0,stdout:payload}]}))}
   : post(url,req);
  await h.tab(3);await h.poll();
  const [measured,unknown]=h.node.querySelectorAll('details');
  assert.match(measured.querySelector('summary').textContent,/Wi-Fi 6 \/ 160 MHz/);
  assert.match(measured.textContent,/MLO 9 \(6 GHz\)/);
  assert.match(measured.textContent,/Wi-Fi 7 \/ 40 MHz/,'keep the TX-first per-link display');
  assert.deepEqual([...measured.querySelectorAll('.wifi7-link-box')].map(n=>[...n.querySelectorAll('.wifi7-value')].slice(-2).map(v=>v.textContent)),
   [['1200 Mbit/s','1200 Mbit/s'],['2400 Mbit/s','2000.5 Mbit/s']],'whole rates omit .0; fractional rates keep the existing rounding');
  assert.match(unknown.querySelector('summary').textContent,/Wi-Fi 7/);assert.doesNotMatch(unknown.querySelector('summary').textContent,/MHz/);
  measured.open=true;
  const retained=measured.querySelectorAll('.wifi7-link-box')[1];
  const single=payload.replace(/ Link 7:[\s\S]*? Link 9:/,' Link 9:');
  h.mods.request.post=async(url,req)=>req.params[3].command==='/usr/libexec/wifi7-status'
   ? {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{code:0,stdout:single}]}))}
   : post(url,req);
  await h.poll();
  assert.equal(measured.querySelectorAll('.wifi7-link-box').length,1);
  assert.equal(measured.querySelector('.wifi7-link-box'),retained);assert(measured.open);
 });
 await test('hidden initial render skips telemetry',async h=>{assert.equal(h.calls.filter(c=>c.object==='file'&&c.method==='exec'&&c.params.command==='/usr/libexec/wifi7-status-summary').length,0);await h.poll();assert.equal(h.calls.filter(c=>c.object==='file'&&c.method==='exec'&&c.params.command==='/usr/libexec/wifi7-status-summary').length,0);},{hidden:true});
 await test('firmware log is rendered literally',async h=>{
  assert.equal(h.q('.wifi7-info-value').textContent,'firmware version &amp; revision');
 },{firmware:{code:0,stdout:'  firmware version &amp; revision  \n'}});
 await test('firmware probe with no stdout leaves the page usable',async h=>{
  assert.equal(h.q('.wifi7-info-value').textContent,'Unavailable');
 },{firmware:{code:0}});
 await test('no-op-and-unsupported-mode',async h=>{assert.equal(h.field('radio1','width').value,'VENDOR_UNKNOWN');await h.clickSave();assert.equal(h.writes().length,0);});
 await test('power-only apply warns about all staged changes',async h=>{
  const prompts=[];let accept=false;
  h.w.confirm=message=>{prompts.push(message);return accept;};
  h.db().staged.radio2.txpower='18';
  await h.clickSave();assert.deepEqual(prompts,[],'unchanged form is not an apply');
  h.field('radio0','power').value='24';await h.clickSave();
  const message='Apply all staged configuration changes? Wireless connections may be interrupted.';
  assert.deepEqual(prompts,[message]);assert.deepEqual(h.writes(),[]);
  assert.equal(h.db().staged.radio2.txpower,'18');assert.equal(h.db().committed.radio2.txpower,undefined);
  accept=true;await h.clickSave();assert.deepEqual(prompts,[message,message]);
  assert.equal(h.db().committed.radio0.txpower,'24');assert.equal(h.db().committed.radio2.txpower,'18');
 });
 await test('missing-mode-no-op',async h=>{await h.clickSave();assert.equal(h.writes().length,0);},{missing:true});
 await test('failed-freqlist-preserves-config',async h=>{assert.equal(h.field('radio1','channel').value,'104');await h.clickSave();assert.equal(h.writes().length,0);},{frequencyFailure:true});
 await test('country00-baseline-refresh',async h=>{assert.ok(h.field('radio0','country').checkValidity());h.field('radio0','power').value='24';await h.clickSave();assert.equal(h.db().committed.radio0.txpower,'24');assert.equal(h.db().committed.radio0.country,'00');const country=h.field('radio0','country');country.value='US';country.dispatchEvent(new h.w.Event('change'));assert.equal(h.field('radio0','channel').disabled,true);const before=h.calls.filter(c=>c.method==='freqlist').length;await h.clickSave();assert.equal(h.db().committed.radio0.country,'US');assert.ok(h.calls.filter(c=>c.method==='freqlist').length>before);assert.ok([...h.field('radio0','channel').options].some(o=>o.value==='11'));assert.equal(h.field('radio0','channel').disabled,false);const writes=h.writes().length;await h.clickSave();assert.equal(h.writes().length,writes);assert.ok(h.calls.some(c=>c.method==='confirm'));});
 await test('numeric-apply-failure-and-retry',async h=>{h.field('radio0','power').value='24';h.state.applyCode=6;await h.clickSave();assert.deepEqual(h.applyRejections,[{type:'number',value:'6'}]);assert.equal(h.notifications.at(-1).text,h.w._('Failed to apply configuration: %s').replace('%s',h.w._('Permission denied')));assert.equal(h.field('radio0','power').value,'24');assert.equal(h.db().committed.radio0.txpower,undefined);const applies=h.calls.filter(c=>c.method==='apply').length;h.state.applyCode=0;await h.clickSave();assert.equal(h.calls.filter(c=>c.method==='apply').length,applies+1);assert.equal(h.db().committed.radio0.txpower,'24');});
 await test('ubus-apply-failure-and-retry',async h=>{h.field('radio0','power').value='25';h.state.applyCode=6;h.state.ubusFailure=true;await h.clickSave();assert.equal(h.notifications.at(-1).text,h.w._('Failed to apply configuration: %s').replace('%s',h.w._('Permission denied')));assert.equal(h.applyRejections[0].type,'object');assert.equal(h.db().committed.radio0.txpower,undefined);h.state.applyCode=0;await h.clickSave();assert.equal(h.db().committed.radio0.txpower,'25');});
 await test('failed-edit-restored-before-next-apply',async h=>{h.field('radio0','power').value='24';h.state.applyCode=6;await h.clickSave();h.field('radio0','power').value='';h.field('radio1','power').value='25';h.state.applyCode=0;await h.clickSave();assert.equal(h.db().committed.radio0.txpower,undefined);assert.equal(h.db().committed.radio1.txpower,'25');});
 await test('readonly-prohibits-writes',async h=>{assert(h.node.textContent.includes('Read-only access: configuration is visible but cannot be changed.'));assert.equal(h.save.disabled,true);assert.ok([...h.node.querySelectorAll('input,select')].every(e=>e.disabled));await h.clickSave();assert.equal(h.writes().length,0);},{readonly:true});
 await test('MLO tab loads within WiFi 7',async h=>{await h.tab(2);assert.ok(h.q('[data-wifi7-pane="mlo"] .mlo-map'));assert.ok(h.node.isConnected);assert.equal(h.w.document.querySelectorAll('.wifi7-map').length,1);assert.equal(h.node.querySelectorAll('.cbi-tabmenu a').length,4);});
 await test('unknown-RSSI-link-retained',async h=>{await h.tab(3);const detail=h.q('details');assert.ok(detail);detail.open=true;assert.match(detail.textContent,/MLO 9/);assert.match(detail.textContent,/2400/);assert.match(detail.textContent,/6 GHz/);});
 await test('client-DOM-identity',async h=>{await h.tab(3);const detail=h.q('details');detail.open=true;await h.poll();assert.equal(h.q('details'),detail);assert.equal(detail.open,true);});
 await test('tab-activation-latest-and-export',async h=>{await h.tab(3);await h.tab(0);h.state.generation=23;await h.poll();await h.tab(3);assert.match(h.q('details').textContent,/123 s/);h.q('details').open=true;for(let i=0;i<4;i++){await h.tab(i);if(OUT)fs.writeFileSync(path.join(OUT,'tab-'+i+'.html'),h.j.serialize());}});
 const report={application:APP,sourceSha256:hash(SOURCE),telemetrySha256:hash(TELEMETRY),realModules:['cbi.js','luci.js','rpc.js (declare/call/parseCallReply/handleCallReply)','uci.js (load/set/unset/save/apply/confirm)','validation.js','ui.js','wifi7.telemetry'],boundary:'HTTP request.post fixture; staged/committed UCI simulation, network WifiDevice/WifiNetwork fixtures, no router or geometry validation; real apply timeout and numeric rejection unchanged',results};if(OUT)fs.writeFileSync(path.join(OUT,'results.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));if(results.some(r=>!r.pass))process.exitCode=1;
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1});
