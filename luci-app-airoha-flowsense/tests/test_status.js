// Shared real LuCI loader; status must not import or write settings.
const fs=require('fs'),path=require('path'),Module=require('module');
const file=path.join(__dirname,'test_view.js');
let src=fs.readFileSync(file,'utf8').split('(async()=>{')[0].replace('airoha_flowsense/settings.js','airoha_flowsense/status.js');
src+=`(async()=>{
// Native Poll callback deliberately returns no source promise. Drain transport
// work explicitly instead of using its return value as a completion barrier.
async function refresh(){polls.get(5)();await settle();}
await settle();await settle();const root=w.document.querySelector('.flowsense-dashboard');assert(root);assert.equal(root.querySelectorAll('h2').length,1);assert.equal(root.querySelector('h2').textContent,'Airoha FlowSense');assert(root.querySelector('h2 + .cbi-map-descr'));assert.equal(w.document.querySelectorAll('.cbi-page-actions').length,0);assert.equal(root.querySelectorAll('input,select,button,details').length,0);assert.equal(count('getSettings'),0);
assert.deepEqual([...root.querySelectorAll('.flowsense-acceleration-state')].map(n=>n.textContent),['Enabled','Not enabled','Unknown','Unknown']);assert.equal(root.querySelectorAll('.flowsense-active').length,1);
const counts=()=>[...root.querySelectorAll('.flowsense-summary .flowsense-sub')].slice(0,2).map(n=>n.textContent);
assert.deepEqual(counts(),Array(2).fill('Valid ports / total: 0 / 1'));
assert.equal(root.querySelector('.flowsense-value').textContent,'Not yet sampled');
const quality=()=>root.querySelector('.flowsense-card:last-child');
const details=()=>[...root.querySelectorAll('.flowsense-section:not(.flowsense-acceleration) .cbi-value-field')].map(n=>n.textContent);
sample.jitter={target:'test.example',last_ping:12,deviation:3,loss:10,samples:10,received:9};await refresh();
assert.equal(quality().querySelector('.flowsense-value').textContent,'12 ms');
assert.equal(quality().querySelector('.flowsense-sub').textContent,'Loss: 10%');
assert.deepEqual(details(),['test.example','9 / 10','12 ms','3 ms','10%'],'full probe window with current RTT and packet loss');
sample.jitter.last_ping=null;await refresh();
assert.equal(quality().querySelector('.flowsense-value').textContent,'Probe failed');
assert.equal(quality().querySelector('.flowsense-sub').textContent,'Loss: 10%');
assert.deepEqual(details(),['test.example','9 / 10','Probe failed','3 ms','10%']);
sample.jitter=null;
for(const [state,label] of [['disabled','Probe disabled'],['no_sample','Not yet sampled'],[null,'Probe data unavailable']]) {
 sample.probe_state=state;await refresh();assert(quality().textContent.includes(label));
 assert.deepEqual(details(),Array(5).fill('—'));
}
assert(count('getAccelerationStatus')>0);assert.equal(count('getAcceleration'),0);
function assertDots(){const states=[...root.querySelectorAll('.flowsense-acceleration-state')];assert.equal(states.length,4);for(const state of states){const dot=state.querySelector('.flowsense-acceleration-dot');assert(dot);assert.equal(dot.getAttribute('aria-hidden'),'true');assert.equal(dot.textContent,'');assert.equal(state.children.length,2);assert.equal(w.getComputedStyle(dot).backgroundColor,w.getComputedStyle(state).color);assert.equal(w.getComputedStyle(dot).width,'6px');assert.equal(w.getComputedStyle(state).gap,'8px');}}
const accelerationRoot=root.querySelector('.flowsense-acceleration');
const retainedAcceleration=[...accelerationRoot.querySelectorAll('*')];
const changes=[];const observed=new w.MutationObserver(records=>changes.push(...records));observed.observe(accelerationRoot,{subtree:true,childList:true,attributes:true,characterData:true});
await refresh();observed.disconnect();
console.log('Acceleration unchanged refresh DOM mutations:',changes.length);
assert.equal(changes.length,0,'unchanged acceleration telemetry must not rewrite DOM');
assert.deepEqual([...accelerationRoot.querySelectorAll('*')],retainedAcceleration,'unchanged acceleration refresh retains its owned DOM');
const savedHardware=accelerationSample.hardware;
for(const [enabled,label] of [[true,'Enabled'],[false,'Not enabled'],[null,'Unknown']]) {
 accelerationSample.hardware={...savedHardware,supported:null,enabled};await refresh();
 assert.equal(accelerationRoot.querySelector('.flowsense-acceleration-state').textContent,label,'nft rule state is independent of PPE debugfs');
}
accelerationSample.hardware=savedHardware;await refresh();
const rateText=()=>root.querySelectorAll('.flowsense-port-metric dd')[1].textContent;
const totals=()=>[...root.querySelectorAll('.flowsense-summary .flowsense-value')].slice(0,2).map(n=>n.textContent);
sample.interfaces[0].ifindex=3;sample.uptime=105;await refresh();
sample.interfaces[0].stats.rx_bytes=1000;sample.interfaces[0].stats.tx_bytes=2000;sample.uptime=110;await refresh();
sample.interfaces[0].ifindex=4;sample.interfaces[0].stats.rx_bytes=100001000;sample.interfaces[0].stats.tx_bytes=200002000;sample.uptime=115;await refresh();
assert.equal(rateText(),'— / —','same-name recreated interface needs a fresh baseline');assert.deepEqual(totals(),['—','—']);
sample.interfaces[0].stats.rx_bytes+=625000;sample.interfaces[0].stats.tx_bytes+=1250000;sample.uptime=120;await refresh();
assert.equal(rateText(),'1 Mbit/s / 2 Mbit/s');assert.deepEqual(totals(),['1 Mbit/s','2 Mbit/s']);
assert.deepEqual(counts(),Array(2).fill('Valid ports / total: 1 / 1'));
// Identical output must not rebuild the port rows or rewrite their cells.
const portRows=[...root.querySelectorAll('.flowsense-port')],portCells=[...root.querySelectorAll('.flowsense-port-metric dd')],portMutations=[];
const portObserver=new w.MutationObserver(records=>portMutations.push(...records));
portObserver.observe(root.querySelector('.flowsense-ports'),{subtree:true,childList:true,attributes:true,characterData:true});
sample.interfaces[0].stats.rx_bytes+=625000;sample.interfaces[0].stats.tx_bytes+=1250000;sample.uptime=125;await refresh();
portObserver.disconnect();
assert.equal(portMutations.length,0,'unchanged port telemetry must not rewrite DOM');
assert.deepEqual([...root.querySelectorAll('.flowsense-port')],portRows,'port rows are reused across refreshes');
assert.deepEqual([...root.querySelectorAll('.flowsense-port-metric dd')],portCells,'metric cells are reused across refreshes');
sample.uptime=130;await refresh();assert.equal(rateText(),'0 Mbit/s / 0 Mbit/s');sample.interfaces[0].stats.rx_bytes=0;sample.interfaces[0].stats.tx_bytes=0;sample.uptime=130;await refresh();assert.equal(rateText(),'— / —');
sample.interfaces[0].stats.rx_bytes=625000;sample.interfaces[0].stats.tx_bytes=1250000;sample.uptime=135;await refresh();assert.equal(rateText(),'1 Mbit/s / 2 Mbit/s');
sample.interfaces[0].ifindex=null;sample.uptime=140;await refresh();
sample.interfaces[0].stats.rx_bytes+=625000;sample.uptime=145;await refresh();
assert.equal(rateText(),'— / —','unknown identity cannot establish a rate baseline');assert.deepEqual(totals(),['—','—']);
sample.interfaces[0].ifindex=5;sample.uptime=150;await refresh();assert.equal(rateText(),'— / —');
sample.uptime=155;await refresh();assert.equal(rateText(),'0 Mbit/s / 0 Mbit/s');
// A successful RPC may still lack its monotonic sample time. Never subtract
// null as zero or recover rates against a fabricated zero-time baseline.
sample.uptime=null;sample.interfaces[0].stats.rx_bytes+=625000;await refresh();
assert.equal(rateText(),'— / —','missing uptime must not produce a traffic rate');assert.deepEqual(totals(),['—','—']);
sample.uptime=160;sample.interfaces[0].stats.rx_bytes+=625000;await refresh();
assert.equal(rateText(),'— / —','first valid uptime after a gap establishes the baseline');
sample.uptime=165;sample.interfaces[0].stats.rx_bytes+=625000;await refresh();
assert.equal(rateText(),'1 Mbit/s / 0 Mbit/s');
sample.uptime=170;sample.interfaces[0].stats.rx_bytes+=78750;sample.interfaces[0].stats.tx_bytes+=775000;await refresh();
assert.equal(rateText(),'0.13 Mbit/s / 1.2 Mbit/s','fractional rates retain their existing rounding');assert.deepEqual(totals(),['0.13 Mbit/s','1.2 Mbit/s']);
sample.interfaces[0].stats.tx_bytes=null;sample.uptime+=5;await refresh();
assert.deepEqual(totals(),['0 Mbit/s','—']);
assert.deepEqual(counts(),['Valid ports / total: 1 / 1','Valid ports / total: 0 / 1']);
sample.interfaces[0].stats.tx_bytes=0;
const knownPorts=sample.interfaces;
sample.interfaces=null;await refresh();
assert.deepEqual(totals(),['—','—']);
assert.deepEqual(counts(),['Data unavailable','Data unavailable'],'missing interface inventory is not a measured zero-port count');
assert.equal(root.querySelector('.flowsense-port'),portRows[0],'an unavailable inventory does not confirm port removal');
assert.equal(rateText(),'— / —');assert.equal(portRows[0].querySelector('.flowsense-status').lastChild.textContent,'Unknown');
assert(!portRows[0].textContent.includes('2500 Mbit/s'));
sample.interfaces=knownPorts;sample.uptime+=5;await refresh();
assert.equal(rateText(),'— / —','first valid inventory establishes a fresh baseline');
assert.equal(root.querySelector('.flowsense-port'),portRows[0]);
sample.interfaces=[];await refresh();
assert.deepEqual(counts(),Array(2).fill('Valid ports / total: 0 / 0'),'a confirmed empty inventory still reports zero ports');
sample.interfaces=knownPorts;await refresh();
const message=root.querySelector('.flowsense-status-message'), messageMutations=[];
const messageObserver=new w.MutationObserver(records=>messageMutations.push(...records));
messageObserver.observe(message,{childList:true,characterData:true,subtree:true});
await refresh();messageObserver.disconnect();
assert.equal(messageMutations.length,0,'repeated timestamp does not replace the update label');
assertDots();
const skeleton=[...root.querySelectorAll('.flowsense-summary .flowsense-card,.flowsense-section.cbi-section:not(.flowsense-acceleration) .cbi-value')];
assert.equal(polls.size,1);overviewError=true;accelerationError=true;await refresh();assert.equal(root.querySelector('.flowsense-summary').children.length,4);assert.deepEqual([...root.querySelectorAll('.flowsense-summary .flowsense-card,.flowsense-section.cbi-section:not(.flowsense-acceleration) .cbi-value')],skeleton,'failure retains fixed skeleton');assert([...root.querySelectorAll('.flowsense-summary .flowsense-value')].every(n=>n.textContent==='—'));assert.equal(rateText(),'— / —');assert([...root.querySelectorAll('.flowsense-acceleration-state')].every(n=>n.textContent==='Unknown'));assert.equal(root.querySelectorAll('.flowsense-active').length,0);assertDots();
overviewError=false;accelerationError=false;await refresh();
assert.equal(rateText(),'— / —','failure clears baseline before first recovery sample');assert.deepEqual([...root.querySelectorAll('.flowsense-port')],portRows,'failure and recovery retain port identity');assert.deepEqual([...root.querySelectorAll('.flowsense-summary .flowsense-card,.flowsense-section.cbi-section:not(.flowsense-acceleration) .cbi-value')],skeleton);
assert.deepEqual([...root.querySelectorAll('.flowsense-acceleration-state')].map(n=>n.textContent),['Enabled','Not enabled','Unknown','Unknown'],'identical success recovers after failure');assert.equal(root.querySelectorAll('.flowsense-active').length,1);
// Device names are data, including keys inherited by ordinary JavaScript objects.
for(const device of ['__proto__','constructor','toString','hasOwnProperty']) {
 sample.interfaces[0].device=device;sample.uptime+=5;await refresh();
 assert.equal(root.querySelector('.flowsense-port-name').textContent,device.toUpperCase());
 assert.equal(root.querySelectorAll('.flowsense-port').length,1,'old port must disappear');
 assert(!root.textContent.includes('previous readings cleared'),'legal interface name must not break telemetry');
 assert.equal(rateText(),'— / —','new identity starts with no rate baseline');
 const retained=root.querySelector('.flowsense-port');
 sample.interfaces[0].stats.rx_bytes+=625000;sample.uptime+=5;await refresh();
 assert.equal(rateText(),'1 Mbit/s / 0 Mbit/s','special-name identity retains its own counter baseline');
 assert.equal(root.querySelector('.flowsense-port'),retained,'special-name row is reused');
}
sample.interfaces=[];sample.uptime+=5;await refresh();
assert.equal(root.querySelectorAll('.flowsense-port').length,0,'all special-name rows are removable');
root.remove();await settle();assert.equal(polls.size,0);assert.equal(count('saveSettings'),0);assert.equal(count('applySettings'),0);console.log('PASS real LuCI status: unique title/description, runtime only, enabled/disabled/unknown, no footer/controls/settings RPC/PPE, failure cleanup');w.close();
})().catch(e=>{console.error(e);w.close();process.exitCode=1});`;
const m=new Module(file,module);m.filename=file;m.paths=Module._nodeModulePaths(__dirname);m._compile(src,file);
