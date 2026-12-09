'use strict';
const assert=require('assert/strict');
const {pageBoot,tick}=require('./helpers/test_page_lifecycle.cjs');
const id='a'.repeat(32), another='b'.repeat(32);
const reply=(state,job,code)=>({code:0,stdout:JSON.stringify({state,job,code})});
(async()=>{
 const h=await pageBoot('node');
 try {
  const calls=[];let held, polls=0;
  h.w.setTimeout=fn=>setTimeout(fn,0);
  const post=h.mods.request.post;
  h.mods.request.post=async(url,req)=>{
   if(req.params[1]==='uci'&&req.params[2]==='apply')return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[5]}))};
   return post(url,req);
  };
  let started=false;
  h.mods.fs.exec=async(path,args)=>{
   if(args?.[0]==='--status'&&!started)return {code:0,stdout:'{"state":"idle"}'};
   calls.push(args?.[0]);
   if(!args) return {code:0};
   if(args[0]==='--start'){started=true;return reply('started',id);}
   assert.deepEqual(Array.from(args),['--status',id]);polls++;
   await new Promise(resolve=>held=resolve);
   return reply('done',id,0);
  };
  const option=h.map.lookupOption('_update_subscriptions','subscription')[0];
  const task=option.onclick(null,'subscription');
  const deadline=performance.now()+3000;
  while(!held){assert(performance.now()<deadline,'background status requested');await tick();}
  assert.deepEqual(calls,['--start','--status']);
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('background'));
  const before=calls.length;await option.onclick(null,'subscription');assert.equal(calls.length,before,'single flight while job runs');
  await h.map.reset();
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('background'),'progress survives reset');
  held();await task;
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('successfully'));
  assert.equal(polls,1);
  let partialStarted=false, refreshed=0, beforePartialDone;
  const partialMap=h.mods.dom.findClassInstance(h.root());
  const load=partialMap.load.bind(partialMap);
  partialMap.load=async(...args)=>{refreshed++;return load(...args);};
  h.mods.fs.exec=async(_path,args)=>{
   if(args[0]==='--start'){partialStarted=true;return reply('started',id);}
   if(partialStarted)beforePartialDone=refreshed;
   return partialStarted?reply('done',id,3):reply('idle');
  };
  await partialMap.lookupOption('_update_subscriptions','subscription')[0].onclick(null,'subscription');
  assert(refreshed>beforePartialDone,'partial success must refresh successfully updated groups');
  const partial=h.root().querySelector('.hp-subscription-result');
  assert(partial.textContent.includes('Some subscriptions failed'));
  assert(!partial.textContent.includes('successfully'));
  // Save loads before starting: inject failure only after the done reply.
  partialStarted=false;
  let done=false;
  h.mods.fs.exec=async(_path,args)=>{
   if(args[0]==='--start'){partialStarted=true;return reply('started',id);}
   if(partialStarted)done=true;
   return partialStarted?reply('done',id,3):reply('idle');
  };
  const retryMap=h.mods.dom.findClassInstance(h.root());
  const retryLoad=retryMap.load.bind(retryMap);
  retryMap.load=async(...args)=>{if(done)throw Error('refresh failed');return retryLoad(...args);};
  await retryMap.lookupOption('_update_subscriptions','subscription')[0].onclick(null,'subscription');
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('could not be refreshed'));
  retryMap.load=retryLoad;
  const owned=h.mods.dom.findClassInstance(h.root());
  const beforeRefresh = owned.reset.bind(owned);
  let resets = 0;
  owned.reset = (...args) => { resets++; return beforeRefresh(...args); };
  for (const response of [reply('done',another,0), reply('unknown',id), reply('done',id,'0'), reply('busy')]) {
   const keyed=[];
   const busy = JSON.parse(response.stdout).state === 'busy';
   h.mods.fs.exec=async(_path,args)=>{
    keyed.push(Array.from(args));
    if(args[0]==='--start') return busy?response:reply('started',id);
    return args.length===1?reply('idle'):response;
   };
   await owned.lookupOption('_update_subscriptions','subscription')[0].onclick(null,'subscription');
   assert(h.root().querySelector('.hp-subscription-result').textContent.includes(busy?'already running':'status is unavailable'),
    'busy or uncertain status is not proof of this update');
   assert.deepEqual(keyed,busy?[['--status'],['--start']]:[['--status'],['--start'],['--status',id]]);
   assert.equal(resets,0,'unowned or malformed results must not refresh the node list');
  }
  const fresh=h.mods.dom.findClassInstance(h.root());
  let saves=0;fresh.save=async()=>{saves++;throw Error('must not save during an existing job');};
  h.mods.fs.exec=async(_path,args)=>{assert.equal(args[0],'--status');return {code:0,stdout:'{"state":"running"}'};};
  await fresh.lookupOption('_update_subscriptions','subscription')[0].onclick(null,'subscription');
  assert.equal(saves,0,'reentry/busy task cannot apply or discard unrelated drafts');
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('already running'));
  h.mods.fs.exec=async()=>{throw Error('status transport failed');};
  await fresh.lookupOption('_update_subscriptions','subscription')[0].onclick(null,'subscription');
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('may still be running'));
  console.log('PASS: keyed polling, held worker, double-click/reset, busy before and after save, foreign/stale/malformed status rejection and exact done refresh');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
