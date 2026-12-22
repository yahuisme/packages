'use strict';
// Production view + native LuCI Poll/RPC/Request/DOM; only XHR is isolated.
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const resources = process.env.LUCI_RESOURCE_DIR;
const source = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/view/airoha_flowsense/status.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
function overview(uptime) { return { timestamp:1000+uptime, uptime, interfaces:[{device:'wan',ifindex:7,carrier:1,speed:1000,stats:{rx_bytes:uptime*125000,tx_bytes:0,rx_errors:0,tx_errors:0}}] }; }
function acceleration(enabled) { return {hardware:{supported:true,enabled,configured:enabled}}; }
(async () => {
 for (const held of ['getOverview', 'getAcceleration']) {
  const j = new JSDOM('<body><div id="view"></div></body>', {runScripts:'outside-only'}), w=j.window;
  try {
   w.eval(fs.readFileSync(path.join(resources,'luci.js'),'utf8').replace('window.LuCI = LuCI;', 'window.LuCI = LuCI; window.mods=classes; window.environment=env; window.setRPCURL=value=>{rpcBaseURL=value;};'));
   w._=s=>s; w.E=w.mods.dom.create.bind(w.mods.dom);
   const frames=[], calls=[], requests={getOverview:[],getAcceleration:[]};
   w.requestAnimationFrame=fn=>frames.push(fn);
   w.setInterval=()=>1;w.clearInterval=()=>{};
   w.L=Object.create(w.LuCI.prototype);
   Object.assign(w.environment,{scriptname:'/cgi-bin/luci',sessionid:'fixture'});
   w.setRPCURL(w.L.url('admin/ubus'));
   // Retain Request's actual batching and RPC parsing; only XHR is isolated.
   w.XMLHttpRequest=class {
    open(){} setRequestHeader(){} getAllResponseHeaders(){return '';}
    send(raw){
     const body=w.JSON.parse(raw), batch=Array.isArray(body), messages=batch?body:[body], replies=[];
     const respond=()=>{if(replies.filter(Boolean).length!==messages.length)return;this.status=200;this.statusText='OK';this.responseText=JSON.stringify(batch?replies:replies[0]);this.readyState=4;this.onreadystatechange();};
     messages.forEach((message,index)=>{
      const method=message.params[2];calls.push(method);
      const key=method==='getTelemetry'?'getOverview':method==='getAccelerationStatus'?'getAcceleration':method;
      requests[key].push({resolve(value){replies[index]={jsonrpc:'2.0',id:message.id,result:[0,value]};respond();},reject(){replies[index]={jsonrpc:'2.0',id:message.id,result:[6]};respond();}});
     });
    }
   };
   const Rpc=w.Function('baseclass','request',fs.readFileSync(path.join(resources,'rpc.js'),'utf8'))(w.mods.baseclass,w.mods.request);
   w.mods.rpc=new Rpc();
   const app=w.Function('view','rpc','poll',source)({extend:x=>x},w.mods.rpc,w.mods.poll);
   async function settle(){for(let i=0;i<5;i++){await flush();for(const frame of frames.splice(0))frame();}}
   const poll=w.mods.poll;
   const node=app.render([overview(100),acceleration(false)]);
   w.document.querySelector('#view').append(node);await settle();
   async function tick(time) { poll.tick=time;poll.step();await settle(); }
   await tick(0);
   assert.equal(requests.getOverview.length,1,'positive control: initial overview query runs');
   assert(calls.includes('getTelemetry') && !calls.includes('getOverview'), 'Status requests only the telemetry it renders');
   assert.equal(requests.getAcceleration.length,1,'positive control: initial acceleration query runs');
   const other=held==='getOverview'?'getAcceleration':'getOverview';
   requests[other][0].resolve(other==='getOverview'?overview(105):acceleration(true));await settle();
   await tick(5);
   assert.equal(requests[held].length,1,'held source stays single-flight');
   assert.equal(requests[other].length,2,'a stalled '+held+' must not block independent '+other+' polling');
   requests[other][1].resolve(other==='getOverview'?overview(110):acceleration(false));await settle();
   if(other==='getOverview') assert.equal(node.querySelectorAll('.flowsense-port-metric dd')[1].textContent,'1 Mbit/s / 0 Mbit/s','independent overview paints fresh counter deltas while acceleration stalls');
   else assert.equal(node.querySelector('.flowsense-acceleration-state').textContent,'Not enabled');
   requests[held][0].reject(Error('expected stalled-source failure'));await settle();
   await tick(10);
   assert.equal(requests[held].length,2,'failed source retries on the next unchanged five-second tick');
   assert.equal(requests[other].length,3,'independent source continues after the other fails');
   requests.getOverview.at(-1).resolve(overview(115));requests.getAcceleration.at(-1).resolve(acceleration(true));await settle();
   assert.equal(node.querySelector('.flowsense-acceleration-state').textContent,'Enabled');
   assert.equal(node.querySelector('.flowsense-port-name').textContent,'WAN');
   Object.defineProperty(w.document,'visibilityState',{configurable:true,value:'hidden'});
   const before=calls.length;await tick(15);assert.equal(calls.length,before,'background page skips both sources');
   Object.defineProperty(w.document,'visibilityState',{configurable:true,value:'visible'});
   await tick(20);assert.equal(calls.length,before+2,'foreground resumes both sources');
   const rates=()=>node.querySelectorAll('.flowsense-port-metric dd')[1].textContent;
   requests.getOverview.at(-1).resolve(overview(415));requests.getAcceleration.at(-1).resolve(acceleration(true));await settle();
   assert.equal(rates(),'— / —','a long hidden interval is not a current rate');
   assert.deepEqual([...node.querySelectorAll('.flowsense-value')].slice(0,2).map(el=>el.textContent),['—','—']);
   await tick(25);
   requests.getOverview.at(-1).resolve(overview(420));requests.getAcceleration.at(-1).resolve(acceleration(true));await settle();
   assert.equal(rates(),'1 Mbit/s / 0 Mbit/s','recover on the next five-second interval');
   assert(calls.includes('getAccelerationStatus')&&!calls.includes('getAcceleration'));
   await tick(30);
   const markup=node.outerHTML;
   node.remove();await settle();assert.equal(poll.queue.length,0,'detach unregisters without another tick');
   requests.getOverview.at(-1).resolve(overview(120));requests.getAcceleration.at(-1).reject(Error('expected detached failure'));await settle();
   assert.equal(node.outerHTML,markup,'late success/error must not mutate a detached view');
   calls.length=requests.getOverview.length=requests.getAcceleration.length=0;
   // LuCI starts Poll before a late view registers its first task. An empty
   // initialized queue causes add() to synchronously run the first tick.
   // Resolve one source a whole interval before its peer finishes loading.
   let now=0;w.performance.now=()=>now;
   for (const scenario of ['fresh','failed','slow']) {
    const failed=scenario==='failed'?held:null;
    const retry=scenario==='slow'?other:failed;
    poll.start();
    const loading=app.load();await settle();
    assert.equal(calls.length,2);
    for(const key of [other,held]) {
     const queue=requests[key];
     if(key===held && scenario==='slow') { await settle();now+=5000; }
     if(key===failed) queue[0].reject();
     else queue[0].resolve(key==='getOverview'?overview(100):acceleration(true));
    }
    const mounted=app.render(await loading);
    w.document.querySelector('#view').append(mounted);await settle();
    assert.equal(poll.tick,1,'native Poll fired during registration');
    assert.deepEqual(calls.slice(2), retry ? [retry==='getOverview'?'getTelemetry':'getAccelerationStatus'] : [],
     'mount retries failed or stale reads only: '+scenario);
    if(retry) requests[retry].at(-1).resolve(retry==='getOverview'?overview(100):acceleration(true));
    await settle();
    assert.equal(mounted.querySelector('.flowsense-acceleration-state').textContent,'Enabled');
    assert.equal(mounted.querySelector('.flowsense-port-name').textContent,'WAN');
    await tick(5);
    assert.equal(requests.getOverview.length,retry==='getOverview'?3:2);
    assert.equal(requests.getAcceleration.length,retry==='getAcceleration'?3:2);
    requests.getOverview.at(-1).resolve(overview(105));requests.getAcceleration.at(-1).resolve(acceleration(true));await settle();
    assert.equal(mounted.querySelectorAll('.flowsense-port-metric dd')[1].textContent,'1 Mbit/s / 0 Mbit/s');
    // Even an apparently short router interval is stale if a reply was held
    // across a long browser suspension (or the router rebooted meanwhile).
    now+=60000;await tick(10);
    requests.getOverview.at(-1).resolve(overview(110));requests.getAcceleration.at(-1).resolve(acceleration(true));await settle();
    assert.equal(mounted.querySelectorAll('.flowsense-port-metric dd')[1].textContent,'— / —');
    now+=5000;await tick(15);
    requests.getOverview.at(-1).resolve(overview(115));requests.getAcceleration.at(-1).resolve(acceleration(true));await settle();
    assert.equal(mounted.querySelectorAll('.flowsense-port-metric dd')[1].textContent,'1 Mbit/s / 0 Mbit/s');
    mounted.remove();await settle();assert.equal(poll.queue.length,0);
    calls.length=requests.getOverview.length=requests.getAcceleration.length=0;
   }
  } finally {w.close();}
 }
 console.log('PASS native Poll: independent five-second sources, single flight, failure/retry, hidden/resume and detach');
})().catch(error=>{console.error(error);process.exitCode=1;});
