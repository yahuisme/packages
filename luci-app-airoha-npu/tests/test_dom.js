'use strict';
// Real LuCI DOM, poll and RPC; deterministic clock and transport only.
const fs = require('fs'), path = require('path'), assert = require('assert/strict');
const { JSDOM } = require('jsdom');
const root = process.env.LUCI_RESOURCE_DIR;
if (!root) throw Error('Set LUCI_RESOURCE_DIR to upstream LuCI resources');
const j = new JSDOM('<!doctype html><body><div id="view"></div></body>', { url: 'http://localhost/', runScripts: 'outside-only' });
const w = j.window;
const read = n => fs.readFileSync(path.join(root, n + '.js'), 'utf8');
w.eval(read('luci').replace('window.LuCI = LuCI;', 'window.LuCI = LuCI; window.__classes = classes; window.__env = env;'));
const mods = w.__classes, L = w.L = Object.create(w.LuCI.prototype);
Object.assign(w.__env, { resource: '/luci-static/resources', sessionid: 'fixture', pollinterval: 5 });
L.require = n => Promise.resolve(mods[n]); w._ = s => s; w.E = mods.dom.create.bind(mods.dom);
if (process.env.NPU_ZH) {
 const add = w.document.addEventListener.bind(w.document);
 w.document.addEventListener = (type, ...args) => { if (type !== 'DOMContentLoaded') add(type, ...args); };
 w.eval(read('cbi')); w.document.addEventListener = add; require('./l10n')(w);
}
let now = 0, wallOffset = 0, timers = new Map(), next = 0;
w.Date.now = () => now + wallOffset;
w.performance.now = () => now;
w.setInterval = fn => { timers.set(++next, fn); return next; };
w.clearInterval = id => timers.delete(id);
let infoFail = false, fail = false, flowFail = false, held = false, release, statusHeld = false, releaseStatus, calls = 0;
const methodCalls = [];
let value = 500000, flowEnabled = true, boundEntries = 23, ppeFail = false, ppeHeld = false, releasePpe;
const ppe = () => ({ bound_entries: boundEntries });
const status = () => ({ cpu_cur_freq: value, cpu_max_freq: 1200000, cpu_count: 2, cpu_governor: 'schedutil', npu_bound: true, npu_clock: 800000000 });
mods.request.post = async (url, req, options) => {
 const method = req.params[2];
 calls++; methodCalls.push({ method, time: now });
 if (method === 'getStatus') { assert.equal(options.nobatch, true, 'CPU request bypasses unrelated RPC batches'); if (statusHeld) await new Promise(r => { releaseStatus = r; }); }
 if (held && method === 'getFlowOffload') await new Promise(r => { release = r; });
 if (ppeHeld && method === 'getPpeStatus') await new Promise(r => { releasePpe = r; });
 const failure = (method === 'getInfo' && infoFail) || (method === 'getStatus' && fail) || (method === 'getFlowOffload' && flowFail) || (method === 'getPpeStatus' && ppeFail);
 const payload = method === 'getStatus' ? status() : method === 'getInfo' ? { soc_compat: 'airoha,test', firmware_file_version: 'v1.2', firmware_file: 'npu.bin' } : method === 'getPpeStatus' ? ppe() : { enabled: flowEnabled };
 return { ok: true, status: 200, json: () => w.JSON.parse(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: failure ? [4] : [0, payload] })) };
};
function load(name) {
 const src = read(name), deps = [...src.matchAll(/'require ([^';]+)';/g)].map(m => m[1]);
 const C = w.Function(...deps.map(d => d.split(' as ')[1] || d.split('.').at(-1)), src)(...deps.map(d => mods[d.split(' as ')[0]]));
 mods[name] = typeof C === 'function' ? new C() : C;
}
load('rpc');
const src = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/view/airoha_npu/status.js'), 'utf8');
const C = w.Function('view', 'rpc', 'poll', src)(mods.view.extend({ __init__() {} }), mods.rpc, mods.poll);
const app = new C();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const points = () => [...w.document.querySelectorAll('.npu-chart-point')];
const segments = () => (w.document.querySelector('.npu-chart-line').getAttribute('d').match(/M/g) || []).length;
async function tick(ms = 3000) {
 now += ms;
 for (const fn of [...timers.values()]) fn();
 await app.pollFn(); await flush();
}
(async () => {
 try {
  if (process.env.NPU_ZH) assert.equal(w._('Max limit:'), '上限:');
  ppeHeld = true;
  let initial;
  const loading = app.load().then(data => { initial = data; });
  await flush();
  if (!initial) { ppeHeld = false; if (releasePpe) releasePpe(); await loading; assert.fail('initial CPU data must not await the PPE scan'); }
  let node = app.render(initial);
  assert.equal(node.querySelectorAll('.npu-chart-grid').length, 0, 'do not build a throwaway grid before mount');
  w.document.getElementById('view').append(node); await flush();
  assert(node.querySelector('.npu-chart-grid'), 'mounted chart needs an axis');
  assert.equal(node.querySelector('#npu-summary-freq .npu-card-value').textContent, '500 MHz');
  assert.match(node.querySelector('#npu-summary-flow .npu-card-sub').textContent, new RegExp(w._('Unknown') + '$'));
  assert.equal(methodCalls.filter(c => c.method === 'getPpeStatus').length, 1);
  ppeHeld = false; releasePpe(); await flush();
  assert.equal(node.querySelector(':scope > h2').textContent, w._('Airoha SoC Status'));
  assert.equal(node.querySelector('#npu-summary-gov .npu-card-sub').textContent, w._('Online CPUs:') + ' 2');
  assert.equal(node.querySelector('#npu-summary-npu .npu-card-title').textContent, w._('NPU Status'));
  assert.equal(node.querySelector('#npu-summary-flow .npu-card-title').textContent, w._('Firewall Offload Setting'));
  assert.deepEqual([...node.querySelectorAll('.npu-detail-value')].map(el=>el.textContent),
   ['airoha,test', '2', '500 MHz', '1200 MHz', w._('Scheduler utilization'),
    w._('Driver bound'), '800 MHz', 'v1.2', 'npu.bin', w._('Enabled')]);
  assert.deepEqual([...node.querySelectorAll('.npu-detail-group')].map(group => group.querySelectorAll('.npu-detail-row').length), [5, 5]);
  assert.equal(node.querySelector('#npu-summary-flow .npu-card-value').textContent,w._('Enabled'));
  assert.equal(node.querySelector('#npu-summary-npu .npu-card-value').textContent,w._('Driver bound'));
  assert.equal(node.querySelector('#npu-summary-npu .npu-card-sub').textContent,w._('Clock:')+' 800 MHz');
  assert.equal(node.querySelector('#npu-summary-freq .npu-card-sub').textContent,w._('Max limit:')+' 1200 MHz');
  assert.equal(node.querySelector('#npu-chart-value').textContent, '500 MHz');
  assert.equal(node.querySelector('#npu-summary-flow .npu-card-sub').textContent, w._('Bound PPE entries:') + ' 23');
  if (process.env.NPU_ZH) {
   assert.deepEqual([...node.querySelectorAll('.npu-detail-group-title')].map(el => el.textContent), ['SoC 与 CPU 架构', 'NPU 与加速引擎']);
   assert.equal(w._('Firewall Offload Setting'), '防火墙卸载配置');
   assert.equal(node.querySelector(':scope > .cbi-map-descr').textContent,'查看 CPU 和 NPU 状态。防火墙卸载配置和已绑定的 PPE 表项数分别读取，均不代表实际加速流量。');
   assert.equal(w._('Bound PPE entries:'), '已绑定 PPE 表项:');
   assert.equal(w._('Driver bound'),'驱动已绑定');assert.equal(w._('Driver not bound'),'驱动未绑定');assert.equal(w._('Clock:'),'时钟频率：');
  }
  assert.equal(points().length, 1, 'only initial real reading');
  assert.equal(points()[0].getAttribute('data-mhz'), '500');
  assert.equal(mods.poll.queue.length, 1);
  // Drive the actual LuCI scheduler: a tick arriving 1 ms early must not
  // postpone the next real sample by another five seconds.
  mods.poll.tick = 0;
  const start = now;
  for (let i = 0; i <= 7; i++) {
   now = start + (i ? i * 1000 - 1 : 0);
   mods.poll.step(); await flush();
  }
  assert.equal(points().length, 3, 'scheduler jitter retains normal sample cadence');
  assert.equal(segments(), 1, 'healthy jittered samples stay connected');
  assert.equal(methodCalls.filter(c => c.method === 'getStatus').length, 3);
  assert.equal(methodCalls.filter(c => c.method === 'getFlowOffload').length, 2, 'flow is not accelerated to CPU cadence');
  // A held firewall request must not block the independent CPU sampler.
  held = true; now += 6000; mods.poll.step(); await flush();
  const heldCalls = methodCalls.filter(c => c.method === 'getFlowOffload').length;
  const cpuCalls = methodCalls.filter(c => c.method === 'getStatus').length;
  for (let i = 0; i < 9; i++) { now += 1000; mods.poll.step(); await flush(); }
  assert.equal(methodCalls.filter(c => c.method === 'getStatus').length, cpuCalls + 3, 'held flow must not starve CPU');
  assert.equal(methodCalls.filter(c => c.method === 'getFlowOffload').length, heldCalls, 'flow remains single flight');
  assert.equal(points().at(-1).dataset.time, String(now), 'CPU still records actual replies');
  held = false; release(); await flush();
  const beforeSlow = points().length;
  statusHeld = true; now += 3000; mods.poll.step(); await flush();
  const statusCalls = methodCalls.filter(c => c.method === 'getStatus').length;
  const flowCalls = methodCalls.filter(c => c.method === 'getFlowOffload').length;
  const boundCalls = methodCalls.filter(c => c.method === 'getPpeStatus').length;
  boundEntries = 24; flowFail = true;
  for (let i=0;i<8;i++) { now+=1000; mods.poll.step(); await flush(); }
  assert.equal(points().length,beforeSlow,'slow CPU creates no replacement samples');
  assert.equal(methodCalls.filter(c => c.method === 'getStatus').length, statusCalls, 'held CPU remains single flight');
  assert(methodCalls.filter(c => c.method === 'getFlowOffload').length > flowCalls, 'held CPU must not starve firewall refresh');
  assert(methodCalls.filter(c => c.method === 'getPpeStatus').length > boundCalls, 'held CPU must not starve PPE refresh');
  assert.equal(node.querySelector('#npu-summary-flow .npu-card-value').textContent, w._('Unknown'));
  assert.equal(node.querySelector('#npu-summary-flow .npu-card-sub').textContent, w._('Bound PPE entries:') + ' 24');
  boundEntries = 23; flowFail = false;
  statusHeld=false; releaseStatus(); await flush();
  assert.equal(points().length,beforeSlow+1,'slow CPU publishes only its actual reply');
  assert(segments()>1,'slow CPU still breaks a genuine long gap');
  now = 0;
  const reset = app.render(await app.load()); node.replaceWith(reset); await flush();
  // Keep the remaining lifecycle assertions attached to the current root.
  node = reset;
  const svg = node.querySelector('svg');
  const retained = [...svg.children];
  for (const fn of timers.values()) fn();
  assert([...svg.children].every((n, i) => n === retained[i]), 'expiry redraw reuses unchanged grid, ticks, paths and samples');
  const writes=[]; const observer=new w.MutationObserver(rs=>writes.push(...rs));
  observer.observe(svg,{subtree:true,attributes:true});
  for (const fn of timers.values()) fn(); await flush(); observer.disconnect();
  console.log('NPU same-clock chart attribute writes:',writes.length);
  assert.equal(writes.length,0,'unchanged chart attributes must not be rewritten');
  // Aging a healthy window must not copy the sample array every second.
  const filter=w.Array.prototype.filter;
  let copies=0;
  w.Array.prototype.filter=function(...args) {
   if (this[0]?.node===points()[0]) copies++;
   return filter.apply(this,args);
  };
  const movement=[]; const motion=new w.MutationObserver(rs=>movement.push(...rs));
  motion.observe(svg,{subtree:true,attributes:true}); now+=1000;
  for (const fn of timers.values()) fn(); await flush(); motion.disconnect(); now-=1000;
  w.Array.prototype.filter=filter;
  assert.equal(copies,0,'chart aging reuses the sample window');
  assert(movement.some(r=>r.attributeName==='cx'),'one-second chart aging moves real sample');
  assert(!movement.some(r=>['viewBox','cy','r'].includes(r.attributeName)),'aging skips static geometry');
  const firstGrid = svg.querySelector('.npu-chart-grid');
  const firstPoint = points()[0], firstLine = svg.querySelector('.npu-chart-line');
  for (const width of [240, 360, 600, 960]) {
   Object.defineProperty(svg, 'clientWidth', { configurable: true, value: width });
   for (const fn of timers.values()) fn();
   assert.equal(svg.viewBox.baseVal ? svg.viewBox.baseVal.width : +svg.getAttribute('viewBox').split(' ')[2], width);
   const labels = [...svg.querySelectorAll('text')];
   assert.deepEqual(labels.filter(n => /^\d+$/.test(n.textContent)).map(n => n.textContent), ['0', '200', '400', '600', '800', '1000', '1200']);
   const times = labels.filter(n => / s$/.test(n.textContent));
   assert.equal(times.length, width < 480 ? 5 : width < 800 ? 7 : 9, 'responsive time ticks');
   assert.equal(svg.querySelectorAll('.npu-chart-grid').length, 7 + times.length);
  }
  assert.equal(svg.querySelector('.npu-chart-grid'), firstGrid, 'resize updates retained grid nodes');
  assert.equal(svg.querySelector('.npu-chart-line'), firstLine, 'resize retains trace');
  assert.equal(points()[0], firstPoint, 'resize retains actual sample nodes');
  const lineStyle = w.getComputedStyle(node.querySelector('.npu-chart-line'));
  assert.equal(lineStyle.stroke, 'var(--npu-chart-accent)');
  assert.match(node.querySelector(':scope > style').textContent, /--npu-chart-accent:var\(--success,light-dark\(#15803d,#16a34a\)\)/);
  assert.equal(lineStyle.strokeWidth, '1.5');
  assert.equal(node.querySelector('.npu-chart-line').getAttribute('vector-effect'), 'non-scaling-stroke');
  assert(+w.getComputedStyle(node.querySelector('.npu-chart-grid')).opacity <= 0.15, 'subtle grid');
  assert.equal(points()[0].getAttribute('r'), '2', 'isolated real sample stays visible');
  const before = calls; await app.pollFn(); assert.equal(calls, before, 'no immediate duplicate');
  // Stable status writes are measured after the history assertions below.
  await tick(2999); assert.equal(points().length, 1); await tick(1); assert.equal(points().length, 2);
  value = 800000; await tick(); assert.equal(points().at(-1).getAttribute('data-mhz'), '800'); assert.equal(segments(), 1);
  assert.equal(points()[0], firstPoint, 'new sample does not recreate previous samples');
  assert.match(node.querySelector('.npu-chart-line').getAttribute('d'), / H .* V /, 'normal readings use previous-value steps');
  assert(points().every(p => p.getAttribute('r') === '1'), 'connected samples are restrained');
  const actualSamples = points().map(p => [p.dataset.time, p.dataset.mhz]);
  now += 1000; for (const fn of timers.values()) fn();
  assert.deepEqual(points().map(p => [p.dataset.time, p.dataset.mhz]), actualSamples, 'redraw never fabricates samples');
  assert.match(node.querySelector('.npu-chart-line').getAttribute('d'), / H 944$/, 'brief latest-value hold');
  now += 3001; for (const fn of timers.values()) fn();
  assert(!/ H 944$/.test(node.querySelector('.npu-chart-line').getAttribute('d')), 'hold expires after 3s');
  now -= 4001;
  fail = true; await tick(); assert.equal(points().length, 3); assert.equal(w.document.querySelector('#npu-summary-freq .npu-card-value').textContent, w._('Unknown'));
  assert.equal(node.querySelector('#npu-summary-gov .npu-card-sub').textContent, w._('Online CPUs:') + ' ' + w._('Unknown'));
  assert(!/ H 944$/.test(node.querySelector('.npu-chart-line').getAttribute('d')), 'RPC failure stops display hold');
  fail = false; await tick(); assert.equal(segments(), 2, 'failure breaks path');
  assert.equal((node.querySelector('.npu-chart-area').getAttribute('d').match(/Z/g) || []).length, 2, 'area closes separately across null');
  flowFail = true; await tick(); await tick(); assert.equal(points().at(-1).getAttribute('data-time'), String(now), 'flow failure does not discard CPU reading'); assert.equal(node.querySelector('#npu-summary-flow .npu-card-value').textContent, w._('Unknown')); flowFail = false;
  assert.equal(node.querySelector('#npu-offload').textContent, w._('Unknown'));
  value = Infinity; await tick(); assert.equal(w.document.querySelector('#npu-summary-freq .npu-card-value').textContent, w._('Unknown'));
  for (const id of ['npu-current', 'npu-chart-value']) assert.equal(node.querySelector('#'+id).textContent, w._('Unknown'));
  value = 600000; await tick(); assert.equal(segments(), 3);
  for (const id of ['npu-current', 'npu-chart-value']) assert.equal(node.querySelector('#'+id).textContent, '600 MHz');
  await tick(15000); assert.equal(segments(), 4, 'missed intervals break path');
  assert.equal((node.querySelector('.npu-chart-area').getAttribute('d').match(/Z/g) || []).length, 4, 'area respects missing intervals');
  for (let i = 0; i < 41; i++) { value = [600000, 800000, 1000000, 800000][Math.floor(i / 6) % 4]; await tick(); }
  assert.equal(points().length, 41); assert(points().every(p => +p.getAttribute('data-time') >= now - 120000));
  if (process.env.NPU_DOM_EXPORT) fs.writeFileSync(process.env.NPU_DOM_EXPORT, w.document.documentElement.outerHTML);
  const stableValues = [...node.querySelectorAll('.npu-card-value,.npu-card-sub,.npu-detail-value')];
  const unchangedWrites = []; const unchangedObserver = new w.MutationObserver(records => unchangedWrites.push(...records));
  stableValues.forEach(n => unchangedObserver.observe(n, { childList: true, characterData: true, subtree: true }));
  await tick(); await flush(); unchangedObserver.disconnect();
  console.log('NPU unchanged status text mutations:', unchangedWrites.length);
  assert.equal(unchangedWrites.length, 0, 'unchanged status text must not be replaced');
  held = true; fail = true; now += 6000; app.pollFn(); await flush(); const inFlight = calls;
  await tick(); assert.equal(calls, inFlight + 1, 'status retries independently while flow stays pending');
  now += 121000; for (const fn of [...timers.values()]) fn(); assert.equal(points().length, 0, 'stalled RPC still expires history');
  assert.equal(node.querySelector('.npu-chart-area').getAttribute('d'), '', 'outage expires filled history');
  assert.equal(node.querySelector('#npu-summary-freq .npu-card-value').textContent, w._('Unknown'));
  const beforeDetach = calls, lateTick = app.pollFn; node.remove(); await flush(); assert.equal(mods.poll.queue.length, 0); assert.equal(timers.size, 0);
  const old = node.innerHTML; release(); await flush(); assert.equal(node.innerHTML, old, 'detached reply ignored');
  await lateTick(); assert.equal(calls, beforeDetach);
  held = false; fail = false;
  const again = app.render(await app.load()); w.document.body.append(again); await flush();
  Object.defineProperty(w.document, 'visibilityState', { configurable: true, value: 'hidden' });
  const hiddenCalls = calls;
  const hiddenWrites = [], hiddenObserver = new w.MutationObserver(rs => hiddenWrites.push(...rs));
  hiddenObserver.observe(again.querySelector('svg'), { attributes: true, childList: true, characterData: true, subtree: true });
  now += 6000;
  for (const fn of timers.values()) fn();
  await app.pollFn(); await flush(); hiddenObserver.disconnect();
  assert.equal(calls, hiddenCalls, 'hidden tab must not send telemetry RPCs');
  assert.equal(hiddenWrites.length, 0, 'hidden tab must not redraw the chart');
  Object.defineProperty(w.document, 'visibilityState', { configurable: true, value: 'visible' });
  await app.pollFn(); await flush();
  assert.equal(calls, hiddenCalls + 3, 'visible tab resumes overdue CPU, firewall and PPE reads');
  assert.equal(points().at(-1).dataset.time, String(now), 'resume records only an actual reply');
  assert(segments() > 1, 'background pause stays a real gap');
  const beforeRestore = calls;
  const timerIds = [...timers.keys()];
  assert(timers.has(app.chartTimer), 'positive control: the chart has a live timer');
  w.dispatchEvent(new w.PageTransitionEvent('pagehide', { persisted: true }));
  w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true }));
  assert.equal(mods.poll.queue.length, 1, 'back/forward restoration keeps exactly one poll');
  assert.deepEqual([...timers.keys()], timerIds, 'back/forward restoration preserves Poll and chart timers without duplication');
  await tick(6000);
  assert.equal(calls, beforeRestore + 3, 'restored view reads live CPU, firewall and PPE status');
  const flowSub = () => again.querySelector('#npu-summary-flow .npu-card-sub').textContent;
  for (const v of [0, null, -1, 1.5, '23', 23]) {
   boundEntries = v; await tick(6000);
   assert.equal(flowSub(), w._('Bound PPE entries:') + ' ' + (Number.isInteger(v) && v >= 0 ? v : w._('Unknown')));
  }
  ppeFail = true; await tick(6000); assert.equal(flowSub(), w._('Bound PPE entries:') + ' ' + w._('Unknown'));
  ppeFail = false; await tick(6000); assert.equal(flowSub(), w._('Bound PPE entries:') + ' 23');
  flowEnabled = false; await tick(6000);
  assert.equal(again.querySelector('#npu-offload').textContent, w._('Disabled'));
  assert.equal(again.querySelector('#npu-summary-flow .npu-card-value').textContent, w._('Disabled'));
  assert.equal(flowSub(),w._('Bound PPE entries:')+' 23','a disabled firewall setting cannot override observed PPE entries');
  flowEnabled = true;
  await tick();
  const recentPoint = points().at(-1), recentSegments = segments();
  wallOffset = -3600000;
  await tick();
  assert.equal(points().at(-1).dataset.time, String(now), 'a backward clock correction must not stall sampling');
  wallOffset = 3600000;
  await tick();
  assert(points().includes(recentPoint), 'a forward clock correction must not erase recent history');
  assert.equal(segments(), recentSegments, 'clock corrections must not split healthy samples');
  wallOffset = 0;
  statusHeld = true; releaseStatus = null; await tick(3000);
  assert.equal(typeof releaseStatus, 'function');
  const retiredFrequency = () => again.querySelector('#npu-summary-freq .npu-card-value').textContent;
  const beforeReplacement = retiredFrequency(), finishRetired = releaseStatus;
  // The old DOM may still be connected until the caller replaces it. A
  // completed RPC must only paint the render that still owns the view.
  const replacement = app.render([{ soc_compat: 'airoha,test' }, status(), { enabled: true }, ppe()]);
  assert(again.isConnected, 'positive control: the previous render has not been removed');
  statusHeld = false; value = 700000; finishRetired(); await flush();
  assert.equal(retiredFrequency(), beforeReplacement, 'a retired render must ignore its in-flight reply even while connected');
  again.replaceWith(replacement); await flush();
  ppeHeld = true; await tick(6000);
  const ppeCalls = methodCalls.filter(c => c.method === 'getPpeStatus').length;
  const cpuBefore = methodCalls.filter(c => c.method === 'getStatus').length;
  await tick(6000); await tick(6000);
  assert.equal(methodCalls.filter(c => c.method === 'getPpeStatus').length, ppeCalls, 'PPE remains single flight');
  assert.equal(methodCalls.filter(c => c.method === 'getStatus').length, cpuBefore + 2, 'held PPE does not block CPU sampling');
  w.dispatchEvent(new w.Event('pagehide')); assert.equal(mods.poll.queue.length, 0); assert.equal(timers.size, 0);
  const detached = replacement.innerHTML; ppeHeld = false; releasePpe(); await flush();
  assert.equal(replacement.innerHTML, detached, 'late PPE reply ignored after teardown');
  // A slow initial firewall read must not make an old CPU reply look fresh.
  replacement.remove();
  held = true; release = null;
  const delayed = app.load(); await flush();
  assert.equal(typeof release, 'function');
  const sampledAt = now;
  now += 7000; held = false; release();
  const slow = app.render(await delayed);
  const first = methodCalls.length;
  w.document.getElementById('view').replaceChildren(slow); await flush();
  assert.deepEqual(points().map(p => +p.dataset.time), [sampledAt, now]);
  assert.equal(segments(), 2, 'slow load preserves a genuine sampling gap');
  assert.deepEqual(methodCalls.slice(first).map(c => c.method).sort(), ['getPpeStatus', 'getStatus']);
  flowFail = true;
  const partial = await app.load(); flowFail = false;
  const retry = methodCalls.length;
  slow.replaceWith(app.render(partial)); await flush();
  assert.deepEqual(methodCalls.slice(retry).map(c => c.method).sort(), ['getFlowOffload', 'getPpeStatus']);
  // A transient info RPC failure must not leave static details unknown forever.
  infoFail = true;
  const unavailable = await app.load();
  const recovered = app.render(unavailable);
  w.document.getElementById('view').replaceChildren(recovered); await flush();
  assert.equal(recovered.querySelector('#npu-soc').textContent, w._('Unknown'));
  const infoReads = () => methodCalls.filter(c => c.method === 'getInfo').length;
  const failedReads = infoReads();
  infoFail = false;
  await tick(6000);
  assert.equal(recovered.querySelector('#npu-soc').textContent, 'airoha,test');
  assert.equal(recovered.querySelector('#npu-version').textContent, 'v1.2');
  assert.equal(recovered.querySelector('#npu-firmware').textContent, 'npu.bin');
  await tick(6000);
  assert.equal(infoReads(), failedReads + 1, 'successful static metadata must not be polled');
  app.cleanup();
  const abandoned = app.render(partial);
  const host = w.document.getElementById('view');
  host.replaceChildren(abandoned);
  abandoned.remove(); // Navigation can win before the observer's first callback.
  await flush();
  assert.equal(mods.poll.queue.length, 0, 'same-turn detach must release the poll');
  assert.equal(timers.size, 0, 'same-turn detach must release the chart timer');
  assert.equal(app.observer, null);
  console.log('PASS real LuCI DOM/RPC/poll: 3s sampling, 120s expiry, missing/invalid data gaps, stalled transport no overlap, detach/pagehide cleanup');
 } finally { w.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
