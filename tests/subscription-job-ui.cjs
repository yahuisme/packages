'use strict';
const assert=require('assert/strict');
const {pageBoot,tick}=require('./helpers/test_page_lifecycle.cjs');
const id='a'.repeat(32), another='b'.repeat(32);
const reply=(state,job,code)=>({code:0,stdout:JSON.stringify({state,job,code})});
const waitFor = async (ready, label) => {
 const deadline = performance.now() + 3000;
 while (!ready()) { assert(performance.now() < deadline, label); await tick(); }
};
const userAgent = h => h.root().querySelector('[data-name="user_agent"] input');
const locked = el => !!el.closest('[inert]');
const edit = (h, input, value) => {
 input.value = value;
 input.dispatchEvent(new h.w.Event('input', {bubbles:true}));
};

async function initialSave(fail) {
 const h = await pageBoot('node');
 try {
  h.w.setTimeout = fn => setTimeout(fn, 0);
  const footers = h.root().closest('#view').querySelectorAll('.cbi-page-actions');
  assert.equal(footers.length, 1, 'use the unique native page footer');
  const footer = footers[0];
  assert(footer.querySelector('.hp-bulk-latency-test'), 'the list action shares the native footer');
  const post = h.mods.request.post;
  let releaseStatus, releaseWrite, releaseLoad, sent, changesRead = false, starts = 0;
  h.mods.fs.exec = async (_path, args) => {
   if (args.length === 1 && args[0] === '--status') {
    await new Promise(resolve => { releaseStatus = resolve; });
    return reply('idle');
   }
   if (args[0] === '--start') { starts++; return reply('started', id); }
   return reply('done', id, 0);
  };
  h.mods.request.post = async (url, req) => {
   const [, obj, method, p] = req.params;
   if (obj === 'uci' && method === 'set' && p.section === 'subscription') {
    sent = p.values.user_agent;
    await new Promise((resolve, reject) => { releaseWrite = fail ? () => reject(Error('injected UCI write failure')) : resolve; });
   }
   if (obj === 'uci' && method === 'changes' && sent) {
    changesRead = true;
    const changes = {homeproxy:[['set','subscription','user_agent',sent]]};
    return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[0,{changes}]}))};
   }
   const response = await post(url, req);
   if (obj === 'uci' && method === 'get' && sent) {
    if (!releaseLoad) await new Promise(resolve => { releaseLoad = resolve; });
    const body = await response.json();
    body.result[1].values.subscription.user_agent = sent;
    return {...response, json: () => body};
   }
   return response;
  };
  h.root().querySelector('.cbi-tabmenu li[data-tab="subscription"] a').click();
  const draft = userAgent(h);
  edit(h, draft, 'initial draft');
  const option = h.map.lookupOption('_update_subscriptions', 'subscription')[0];
  const pending = option.onclick(null, 'subscription');
  await waitFor(() => releaseStatus, 'initial status is held before save');
  assert(!locked(draft) && !locked(footer), 'status preflight must not lock editing');
  edit(h, draft, 'draft just before save');
  releaseStatus();
  await waitFor(() => releaseWrite, 'native UCI set is held after parsing the form');
  assert.equal(sent, 'draft just before save', 'initial draft reaches the native write');
  assert.equal(userAgent(h), draft);
  const writeLocked = locked(draft) && locked(footer);
  // jsdom exposes the inert attribute but does not implement user-input suppression.
  if (!locked(draft)) edit(h, draft, 'new draft during write');
  releaseWrite();
  if (fail) {
   await pending;
   assert(writeLocked, 'failed write must lock both the map and its real footer');
   assert.equal(userAgent(h), draft, 'failed write did not redraw the form');
   assert.equal(draft.value, sent);
   assert(!locked(draft) && !locked(footer), 'failed write releases the controls');
   assert.equal(changesRead, false);
   assert.equal(starts, 0);
   assert.match(h.root().querySelector('.hp-subscription-result').textContent, /Unable to save/);
   return;
  }
  await waitFor(() => releaseLoad, 'native UCI reload is held before redraw');
  const loadLocked = locked(draft) && locked(footer);
  releaseLoad();
  await pending;
  assert(changesRead, 'check pending settings after native save');
  assert.notEqual(userAgent(h), draft, 'the native save really redrew the form');
  assert(writeLocked && loadLocked,
   `native save left a draft editable before redraw: ${draft.value} → ${userAgent(h).value}`);
  assert.equal(userAgent(h).value, sent, 'initial draft survives the native redraw');
  assert(!locked(userAgent(h)) && !locked(footer), 'editing resumes after the settings check');
  assert.equal(starts, 0);
  assert.equal(userAgent(h).value, sent);
  assert.match(h.root().querySelector('.hp-subscription-result').textContent, /Apply the pending changes/);
 } finally { h.w.close(); }
}

(async()=>{
 await initialSave(false);
 await initialSave(true);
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
  await waitFor(() => held, 'background status requested');
  assert.deepEqual(calls,['--start','--status']);
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('background'));
  const before=calls.length;await option.onclick(null,'subscription');assert.equal(calls.length,before,'single flight while job runs');
  await h.map.reset();
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('background'),'progress survives reset');
  assert(!locked(userAgent(h)), 'reset during the worker must not relock the form');
  held();await task;
  assert(h.root().querySelector('.hp-subscription-result').textContent.includes('successfully'));
  assert.equal(polls,1);
  const result = () => h.root().querySelector('.hp-subscription-result');
  for (const [editDuringRefresh, code] of [[false, 3], [true, 0], [false, 4]]) {
   let finish, refresh, run = false;
   h.mods.fs.exec = async (_path, args) => {
    if (args[0] === '--start') { run = true; return reply('started', id); }
    if (!run) return reply('idle');
    await new Promise(resolve => { finish = resolve; });
    return reply('done', id, code);
   };
   h.mods.request.post = async (url, req) => {
    if (editDuringRefresh && run && req.params[1] === 'uci' && req.params[2] === 'get')
     await new Promise(resolve => { refresh = resolve; });
    if (req.params[1] === 'uci' && req.params[2] === 'apply')
     return {ok:true,status:200,json:()=>h.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[5]}))};
    return post(url, req);
   };
   const pending = option.onclick(null, 'subscription');
   await waitFor(() => finish, 'owned job status is held');
   if (editDuringRefresh) {
    finish();
    await waitFor(() => refresh, 'completed job is fetching a fresh UCI snapshot');
    assert.equal(h.mods.uci.get('homeproxy', 'n1', '.type'), 'node',
     'the live UCI cache stays usable while fetching the replacement');
   }
   const draft = userAgent(h);
   assert(!draft.disabled && !locked(draft), 'background work and refresh fetch must not lock the editor');
   edit(h, draft, 'new unsaved User-Agent');
   (editDuringRefresh ? refresh : finish)();
   await pending;
   assert.equal(userAgent(h), draft, 'completion must not replace a newly edited native widget');
   assert.equal(userAgent(h).value, 'new unsaved User-Agent');
   assert.match(result().textContent, /reload/i, 'explains how to refresh after keeping the draft');
   assert.match(result().textContent, code === 3 ? /Some subscriptions failed/ : code === 4 ? /cleanup failed/i : /updated successfully/);
   if (code === 3) {
    const beforeSave = h.calls.length;
    await h.map.save(null, true);
    const writes = h.calls.slice(beforeSave).filter(call => call.obj === 'uci' && call.method === 'set');
    assert(writes.some(call => call.p.section === 'subscription' && call.p.values.user_agent === draft.value),
     'the preserved draft is saveable through the native UCI transport');
   }
   await h.map.reset();
  }
  let finishReorder, reordering = false;
  h.mods.fs.exec = async (_path, args) => {
   if (args[0] === '--start') { reordering = true; return reply('started', id); }
   if (!reordering) return reply('idle');
   await new Promise(resolve => { finishReorder = resolve; });
   return reply('done', id, 0);
  };
  const reorderTask = option.onclick(null, 'subscription');
  await waitFor(() => finishReorder, 'job keyed status before reorder');
  const uci = h.mods.uci;
  assert(uci.move('homeproxy', 'n1', 'subscription'), 'native UCI records the pending reorder');
  const reordered = Array.from(uci.sections('homeproxy'), section => section['.name']);
  finishReorder(); await reorderTask;
  assert.match(result().textContent, /reload/i);
  assert.deepEqual(Array.from(uci.sections('homeproxy'), section => section['.name']), reordered);
  assert.equal(uci.state.reorder.homeproxy, true, 'automatic refresh must not erase pending native order');
  // Consume the staged order before testing clean progress/completion.
  await h.map.save(null, true);
  let release, count = 0;
  h.mods.fs.exec = async (_path, args) => {
   if (args[0] === '--start') return reply('started', id);
   if (args.length === 1) return reply('idle');
   if (++count === 1) { await new Promise(resolve => { release = resolve; }); return reply('running', id); }
   await new Promise(resolve => { finishProgress = resolve; });
   return reply('done', id, 0);
  };
  let finishProgress;
  const progressTask = option.onclick(null, 'subscription');
  await waitFor(() => release, 'first running reply is held');
  const progress = result();
  release();await waitFor(() => finishProgress, 'second polling iteration reached');
  assert.equal(result(), progress, 'equal running result must not replace the live-region DOM');
  finishProgress();await progressTask;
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
  h.mods.fs.exec=async(_path,args)=>args[0]==='--start'?reply('started',id):args.length===1?reply('idle'):reply('done',id,5);
  await option.onclick(null,'subscription');
  assert.match(result().textContent,/outcome is unknown/i);
  assert.equal(resets,0,'unknown outcome does not reload the form');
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
  console.log('PASS: held native UCI save and failure cleanup, keyed polling, held worker, draft-safe completion and refresh, stable progress DOM, cleanup/unknown outcomes, double-click/reset and foreign/stale/malformed rejection');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
