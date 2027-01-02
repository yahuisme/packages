'use strict';
// NODE_PATH=$(npm root -g) LUCI_RESOURCE_DIR=/path/to/resources node tests/test_settings_form.js
// Actual LuCI form, UCI, DOM and widgets; only transport and page bootstrap are isolated.
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const resources = process.env.LUCI_RESOURCE_DIR;
if (!resources) throw Error('Set LUCI_RESOURCE_DIR to upstream LuCI resources');
const j = new JSDOM('<!doctype html><div id="maincontent"><div id="view"></div></div>', {url:'http://localhost/cgi-bin/luci/admin/system/fan',runScripts:'outside-only'});
const w = j.window;
(async () => {
 try {
  w._=s=>s; w.N_=(n,a,b)=>n===1?a:b; w.scrollTo=()=>{};
  const read=n=>fs.readFileSync(path.join(resources,n+'.js'),'utf8');
  const add=w.document.addEventListener.bind(w.document);
  w.document.addEventListener=(type,...args)=>{if(type!=='DOMContentLoaded')add(type,...args);};
  w.eval(read('cbi')); w.document.addEventListener=add;
  w.eval(read('luci').replace('window.LuCI = LuCI;', 'window.LuCI = LuCI; window.mods=classes; window.environment=env;'));
  const mods=w.mods,L=w.L=Object.create(w.LuCI.prototype);
  Object.assign(w.environment,{resource:'/luci-static/resources',scriptname:'/cgi-bin/luci',sessionid:'fixture'});
  L.require=n=>Promise.resolve(mods[n]);L.hasViewPermission=()=>true;w.E=mods.dom.create.bind(mods.dom);
  const values={settings:{'.name':'settings','.type':'fancontrol',mode:'auto',curve_preset:'custom',manual_pwm:'127'},custom:{'.name':'custom','.type':'curve'}};
  [[40,54],[50,69],[60,95],[70,199],[80,255]].forEach(([t,p],i)=>{values.custom[`point${i+1}_temp`]=String(t);values.custom[`point${i+1}_pwm`]=String(p);});
  values.balanced={...values.custom,'.name':'balanced'};
  let holdSet, setStarted;
  mods.rpc={declare:spec=>async(config,section,options)=>{
   if(spec.object==='session')return true;
   if(spec.method==='get')return w.JSON.parse(JSON.stringify(values));
   if(spec.method==='set'){
    if (holdSet) { setStarted(); await holdSet; }
    Object.assign(values[section],options);
   }
   return {};
  }};
  function load(n){const text=read(n),deps=[...text.matchAll(/'require ([^';]+)';/g)].map(m=>m[1]);const C=w.Function(...deps.map(d=>d.split(' as ')[1]||d.split('.').at(-1)),text)(...deps.map(d=>mods[d.split(' as ')[0]]));mods[n]=new C();}
  load('uci'); mods.fs={};load('validation');load('ui');load('form');
  const source=fs.readFileSync(path.join(__dirname,'../htdocs/luci-static/resources/view/fan/settings.js'),'utf8');
  const observed=[];let disconnects=0;
  let resizeCallback;
  w.ResizeObserver=class { constructor(callback){resizeCallback=callback;} observe(svg){observed.push(svg);} disconnect(){disconnects++;} };
  const C=w.Function('view','form','uci','ui',source)(mods.view.extend({__init__(){}}),mods.form,mods.uci,mods.ui);
  const app=new C();await app.load();const node=await app.render();w.document.querySelector('#view').append(node);
  assert.equal(node.querySelector(':scope > h2').textContent, 'Airoha Fan Settings');
  const section=node.querySelector('.cbi-section-node[data-section-id="custom"]');assert(section);
  assert.equal(node.querySelectorAll('[data-section-id="custom"] .cbi-section-node').length,0,'section id is on the node itself, not its ancestor');
  const curveTable=section.querySelector('.fan-curve-table');assert(curveTable,'custom curve uses a structured parameter table');
  assert.deepEqual([...curveTable.querySelectorAll('.fan-curve-table-head [role="columnheader"]')].map(e=>e.textContent.trim()),['','Temperature (°C)','PWM (0-255)']);
  assert.equal(curveTable.querySelectorAll('.fan-curve-row').length,5);
  assert.equal(curveTable.querySelectorAll('.fan-curve-row > [role="cell"]').length,10,'each native field is a table cell');
  assert.deepEqual([...curveTable.querySelectorAll('.fan-curve-point')].map(e=>e.textContent.trim()),['Point 1','Point 2','Point 3','Point 4','Point 5']);
  assert.equal(section.querySelectorAll('[data-name^="point"] input').length,10);
  function checkNumericInputs() {
   const fields=node.querySelectorAll('[data-name="manual_pwm"] input, [data-name^="point"] input');
   assert.equal(fields.length,11);
   for(const field of fields) {
    assert.equal(field.type,'text','preserve strict native text validation');
    assert.equal(field.inputMode,'numeric','offer a numeric keyboard for PWM and temperature');
   }
  }
  checkNumericInputs();
  assert.equal(section.parentNode.hidden,false,'custom section is visible for auto custom mode');
  assert.equal(section.parentNode.getAttribute('aria-hidden'),'false');
  const modeSelect=node.querySelector('[data-name="mode"] select');
  const presetSelect=node.querySelector('[data-name="curve_preset"] select');
  assert.equal(presetSelect.querySelector('[value="custom"]').textContent,'Custom - Adjust as needed');
  assert.equal(w.getComputedStyle(node.querySelector('[data-name="_curve_preview"] .cbi-value-title')).textAlign,'start');
  assert(node.textContent.includes('Low PWM values, including 0, may stop the fan. Monitor temperatures when using manual mode.'));
  let layoutReads=0;
  const preview=section.querySelector('.fan-curve-preview svg');
  Object.defineProperty(preview,'clientWidth',{configurable:true,get(){layoutReads++;return 400;}});
  modeSelect.value='manual';modeSelect.dispatchEvent(new w.Event('change',{bubbles:true}));
  node.querySelector('[data-name="manual_pwm"] input').dispatchEvent(new w.Event('input',{bubbles:true}));
  resizeCallback();
  assert.equal(layoutReads,0,'manual edits and hidden resize must not measure the inactive SVG');
  assert.equal(section.parentNode.hidden,true,'custom section hides outside automatic mode');
  modeSelect.value='auto';presetSelect.value='balanced';presetSelect.dispatchEvent(new w.Event('change',{bubbles:true}));
  assert.equal(section.parentNode.hidden,true,'custom section hides for non-custom preset');
  presetSelect.value='custom';presetSelect.dispatchEvent(new w.Event('change',{bubbles:true}));
  assert.equal(section.parentNode.hidden,false,'custom section returns for automatic custom mode');
  assert(layoutReads > 0,'restoring the custom curve measures the visible SVG');
  const po=fs.readFileSync(path.join(__dirname,'../po/zh_Hans/luci-app-airoha-fancontrol.po'),'utf8');
  assert.match(po,/msgid "Point %d"[\s\S]*?msgstr "第 %d 点"/);
  assert.match(po,/msgid "Temperature \(°C\)"[\s\S]*?msgstr "温度（°C）"/);
  assert.match(po,/msgid "PWM \(0-255\)"[\s\S]*?msgstr "PWM（0-255）"/);
  assert.equal(section.querySelectorAll('.cbi-value').length,11);
  const constraint = 'Temperatures must increase, PWM must not decrease, and the last point is fixed at full speed.';
  assert.equal(section.parentNode.querySelector(':scope > .cbi-section-descr').textContent, constraint);
  assert.equal(node.textContent.split(constraint).length - 1, 1, 'one native visible constraint, no duplicate preview description');
  assert.equal(section.lastElementChild.dataset.name,'_curve_preview','CSS reorders preview visually without changing native form DOM order');
  assert.deepEqual([...section.querySelectorAll('[data-name^="point"]')].map(e=>e.dataset.name),
   Array.from({length:5},(_,i)=>[`point${i+1}_temp`,`point${i+1}_pwm`]).flat(),'preserve parameter and keyboard order');
  const map=mods.dom.findClassInstance(node);
  assert.equal(map.lookupOption('point1_temp','custom')[0].formvalue('custom'),'40');
  assert.equal(section.querySelector('[data-name="point5_pwm"] input').disabled,true);
  assert.equal(section.querySelectorAll('.fan-curve-dots circle').length,5);
  const svg=section.querySelector('.fan-curve-preview svg');
  assert.match(svg.querySelector('.fan-curve-line').getAttribute('stroke'), /var\(--cbi-primary-color/);
  assert.match(node.querySelector(':scope > style').textContent, /\.fan-curve-dots\{fill:var\(--cbi-primary-color/);
  assert.deepEqual([...svg.querySelectorAll('.fan-curve-x-tick')].map(e=>e.textContent),['0','10','20','30','40','50','60','70','80','90','100']);
  assert.deepEqual([...svg.querySelectorAll('.fan-curve-y-tick')].map(e=>e.textContent),['0','32','64','96','128','160','192','224','255']);
  assert(svg.textContent.includes('°C') && svg.textContent.includes('PWM'));
  assert.equal(svg.hasAttribute('viewBox'),false,'SVG coordinates remain CSS pixels at every width');
  assert.equal(svg.querySelector('.fan-curve-line').getAttribute('stroke-width'),'1.5');
  assert.equal(svg.querySelector('.fan-curve-line').getAttribute('vector-effect'),'non-scaling-stroke');
  const input=section.querySelector('[data-name="point1_temp"] input'), line=section.querySelector('.fan-curve-line'), before=line.getAttribute('points');
  const axes=svg.querySelector('.fan-curve-axes'), firstAxis=axes.firstElementChild;
  const dots=[...svg.querySelectorAll('.fan-curve-dots circle')];
  const mutations=new w.MutationObserver(()=>{});mutations.observe(svg.parentNode,{subtree:true,childList:true,attributes:true,characterData:true});
  const sectionMutations=new w.MutationObserver(()=>{});
  sectionMutations.observe(section.parentNode,{attributes:true});
  input.dispatchEvent(new w.Event('input',{bubbles:true}));
  input.dispatchEvent(new w.Event('change',{bubbles:true}));resizeCallback();
  assert.equal(sectionMutations.takeRecords().length,0,'unchanged mode and preset do not rewrite section visibility');
  sectionMutations.disconnect();
  assert.equal(axes.firstElementChild,firstAxis,'same-size events reuse axes');
  assert.equal(mutations.takeRecords().length,0,'same displayed curve makes no DOM writes');
  input.value='41';input.dispatchEvent(new w.Event('input',{bubbles:true}));assert.notEqual(line.getAttribute('points'),before);
  assert.equal(axes.firstElementChild,firstAxis,'changed input reuses axes');
  assert.deepEqual([...svg.querySelectorAll('.fan-curve-dots circle')],dots,'changed input repositions existing markers');
  let width=640;Object.defineProperty(svg,'clientWidth',{get:()=>width});resizeCallback();
  assert.notEqual(axes.firstElementChild,firstAxis,'resize regenerates pixel axes');
  assert.deepEqual([...svg.querySelectorAll('.fan-curve-dots circle')],dots);
  assert.equal(line.getAttribute('points').split(' ')[0].split(',')[0],String(40+41*(640-64)/100));
  width=0;resizeCallback();assert.equal(line.getAttribute('points').split(' ')[0].split(',')[0],String(40+41*(320-64)/100));
  width=480;resizeCallback();assert.equal(line.getAttribute('points').split(' ')[0].split(',')[0],String(40+41*(480-64)/100));
  mutations.disconnect();
  input.value='90';input.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(line.getAttribute('points'),'');assert(section.querySelector('.fan-curve-message').textContent);
  assert.equal(svg.querySelectorAll('.fan-curve-dots circle').length,0,'invalid curve removes misleading markers');
  mutations.observe(svg.parentNode,{subtree:true,childList:true,attributes:true,characterData:true});
  input.dispatchEvent(new w.Event('change',{bubbles:true}));resizeCallback();
  assert.equal(mutations.takeRecords().length,0,'repeated invalid events make no DOM writes');mutations.disconnect();
  input.value='40';input.dispatchEvent(new w.Event('input',{bubbles:true}));
  input.dispatchEvent(new w.KeyboardEvent('keyup',{bubbles:true,key:'0'}));
  assert.equal(svg.querySelectorAll('.fan-curve-dots circle').length,5,'valid recovery recreates markers');
  assert.equal(section.querySelectorAll('input.cbi-input-invalid').length,0,'all coupled fields clear stale errors when the curve becomes valid');
  assert.equal(node.querySelectorAll(':scope > style').length,1);assert.equal(w.document.head.querySelectorAll('style').length,0);
  if(process.env.EXPORT_DOM){for(const e of node.querySelectorAll('input'))e.setAttribute('value',e.value);fs.writeFileSync(process.env.EXPORT_DOM,w.document.documentElement.outerHTML);}
  await map.reset();
  assert.equal(node.querySelectorAll(':scope > style').length,1,'reset retains responsive layout and preview styles');
  checkNumericInputs();
  const resetSVG=node.querySelector('.fan-curve-preview svg');
  assert.notEqual(resetSVG,svg,'native reset replaces SVG');
  assert.equal(observed.at(-1),resetSVG,'observer is rebound to replacement SVG');
  assert.equal(disconnects,1,'old SVG observer disconnected on reset');
  assert.equal(resetSVG.querySelectorAll('.fan-curve-dots circle').length,5,'reset redraws valid curve');
  assert.deepEqual([...resetSVG.querySelectorAll('.fan-curve-x-tick')].map(e=>e.textContent),['0','10','20','30','40','50','60','70','80','90','100']);
  assert.deepEqual([...resetSVG.querySelectorAll('.fan-curve-y-tick')].map(e=>e.textContent),['0','32','64','96','128','160','192','224','255']);
  assert.equal(resetSVG.querySelector('.fan-curve-dots circle:last-child').getAttribute('cy'),'28','PWM 255 remains actual top endpoint');
  assert.equal(resetSVG.querySelectorAll('.fan-curve-axes line').length,20,'all tick gridlines remain after reset');
  map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('balanced');
  await map.save();
  mods.uci.set('fan','custom','point1_pwm','53');
  const uciSnapshot=()=>JSON.stringify(mods.uci.state);
  const resetInput=node.querySelector('[data-name="point1_temp"] input');
  resetInput.value='90';resetInput.dispatchEvent(new w.Event('input',{bubbles:true}));
  const originalShowModal=mods.ui.showModal, originalMapSave=mods.form.Map.prototype.save;
  const modal=()=>w.document.querySelector('#modal_overlay .modal');
  const active=()=>w.document.body.classList.contains('modal-overlay-active');
  for(const kind of ['curve','manual']) {
   if(kind==='curve') {
    map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('custom');map.checkDepends();
   }
   if(kind==='manual') {
    map.lookupOption('mode','settings')[0].getUIElement('settings').setValue('manual');map.checkDepends();
    map.lookupOption('manual_pwm','settings')[0].getUIElement('settings').setValue('999');
   }
   const baseline=uciSnapshot(); // Reset can merge legitimate drafts into native UCI values.
   let callbackCalled=false;
   await assert.rejects(map.save(()=>{callbackCalled=true;}));
   assert.equal(callbackCalled,false,'invalid parse never calls save callback');
   assert.equal(uciSnapshot(),baseline,`invalid ${kind} must not leave partial mode/preset edits in the UCI cache`);
   assert(active());assert(modal().classList.contains('fan-settings-modal'));
   assert.equal(modal().querySelector('h4').textContent,'Save error');
   assert.equal(modal().querySelectorAll('style').length,0,'no typography injection');
   modal().querySelector('button').click();assert(!active(),'native dismissal works');
   await assert.rejects(map.save());assert(active(),'invalid save reopens');
   w.document.querySelector('#modal_overlay').dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
   assert(!active(),'native Escape dismisses');
   mods.ui.showModal('Unrelated',[w.E('p',{},['Independent modal'])]);
   assert(!modal().classList.contains('fan-settings-modal'),'next modal does not inherit fan styling');
   await assert.rejects(map.save(null,true));
   assert.equal(uciSnapshot(),baseline,'all rejected saves preserve the draft');
   assert.equal(modal().querySelector('h4').textContent,'Unrelated','silent failure preserves unrelated modal');
   mods.ui.hideModal();
   if(kind==='curve') {
    await map.reset();
    assert.equal(map.lookupOption('curve_preset','settings')[0].formvalue('settings'),'balanced');
   }
  }
  assert.equal(mods.ui.showModal,originalShowModal,'no global UI monkey patch');
  assert.equal(mods.form.Map.prototype.save,originalMapSave,'no global Map monkey patch');
  map.lookupOption('manual_pwm','settings')[0].getUIElement('settings').setValue('128');
  let callbackCalled=false;await map.save(()=>{callbackCalled=true;});
  assert(callbackCalled,'valid save forwards callback');assert(!active(),'valid save has no modal');
  map.lookupOption('mode','settings')[0].getUIElement('settings').setValue('auto');
  map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('custom');
  map.checkDepends();
  const writes=[];
  const originalSet=mods.uci.set.bind(mods.uci);
  mods.uci.set=(...args)=>{writes.push(args);return originalSet(...args);};
  node.querySelector('[data-name="point1_temp"] input').value='41';
  await map.save();
  assert(writes.some(a=>a[0]==='fan'&&a[1]==='custom'&&a[2]==='point1_temp'&&a[3]==='41'),
   'native save persists custom inputs after table reparenting');
  assert(!writes.some(a=>a[2]==='point5_pwm'), 'saving another point must not restage an already-correct endpoint');
  originalSet('fan','custom','point5_pwm','254');
  await map.reset();
  assert.equal(node.querySelector('[data-name="point5_pwm"] input').value,'255','fixed endpoint remains visible');
  writes.length=0;
  await map.save();
  assert(writes.some(a=>a[0]==='fan'&&a[1]==='custom'&&a[2]==='point5_pwm'&&a[3]==='255'),
   'native Save repairs an incorrect persisted fixed endpoint');
  assert.equal(values.custom.point5_pwm,'255');
  mods.uci.set=originalSet;
  for (const section of ['custom','settings']) {
   const original = values[section]['.type'];
   values[section]['.type']='legacy';
   mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
   const before=uciSnapshot();
   await assert.rejects(map.save(null,true),/missing|invalid/i,section);
   assert.equal(uciSnapshot(),before,'wrong section type must not stage edits');
   if (section==='custom') {
    map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('balanced');
    await map.parse();
    assert.equal(mods.uci.get('fan','settings','curve_preset'),'balanced');
   }
   values[section]['.type']=original;
  }
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  mods.uci.remove('fan','settings');
  await map.reset();
  assert(!node.querySelector('[data-section-id="settings"]'));
  const missingSettings = uciSnapshot();
  await assert.rejects(map.save(null,true),/missing/i);
  assert.equal(uciSnapshot(),missingSettings,'missing settings must not stage an unusable configuration');
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  // An unsupported retained preset must not silently become the first option.
  values.settings.mode='legacy';
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  await assert.rejects(map.save(null,true),/invalid input/i);
  assert.equal(values.settings.mode,'legacy');
  values.settings.mode='auto';
  values.settings.curve_preset='legacy';
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  const legacyState=uciSnapshot();
  await assert.rejects(map.save(null,true),/missing or invalid/i);
  assert.equal(uciSnapshot(),legacyState);
  assert.equal(values.settings.curve_preset,'legacy');
  const unknownPreset=node.querySelector('[data-name="curve_preset"] select');
  assert.equal(unknownPreset.selectedOptions[0].textContent,'Unknown');
  assert(unknownPreset.selectedOptions[0].disabled);
  unknownPreset.value='balanced';unknownPreset.dispatchEvent(new w.Event('change',{bubbles:true}));
  await map.save(null,true);
  assert.equal(values.settings.curve_preset,'balanced');
  values.settings.curve_preset='custom';
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  // Retained custom curves can be incomplete. Fill only missing points from the shipped defaults.
  const factory=fs.readFileSync(path.join(__dirname,'../root/etc/config/fan'),'utf8');
  const retained=values.custom;
  values.custom={'.name':'custom','.type':'curve',point1_temp:'39'};
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  for(const [,key,value] of factory.matchAll(/option (point\d+_\w+) '(\d+)'/g))
   assert.equal(map.lookupOption(key,'custom')[0].formvalue('custom'),values.custom[key] ?? value,key);
  await map.save(null,true);
  for(const [,key,value] of factory.matchAll(/option (point\d+_\w+) '(\d+)'/g))
   assert.equal(values.custom[key],key==='point1_temp'?'39':value,'service needs persisted '+key);
  values.custom=retained;
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  // A retained config can lack an entire curve section. Native NamedSection
  // then renders no fields, so per-widget validation alone cannot catch it.
  const disconnectsBeforeMissingCurve=disconnects;
  mods.uci.remove('fan','custom');
  await map.reset();
  assert(!node.querySelector('[data-section-id="custom"]'));
  assert.equal(disconnects,disconnectsBeforeMissingCurve+1,'reset to a missing curve must stop observing its removed SVG');
  const missingBaseline=uciSnapshot();
  await assert.rejects(map.save(null,true),/missing/i);
  assert.equal(uciSnapshot(),missingBaseline);
  map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('balanced');
  mods.uci.set('fan','balanced','point3_temp','42');
  await map.parse(); // Legacy UCI points cannot block a packaged preset.
  for (const preset of ['quiet','performance']) {
   map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue(preset);
   await map.parse(); // Fresh installs have no UCI section for these presets.
   assert.equal(mods.uci.get('fan','settings','curve_preset'),preset);
  }
  map.lookupOption('mode','settings')[0].getUIElement('settings').setValue('manual');
  await map.parse(); // Broken inactive presets must not block manual control.
  mods.uci.unload('fan');await mods.uci.load('fan');await map.load();await map.reset();
  assert.equal(observed.at(-1),node.querySelector('.fan-curve-preview svg'),'restored curve gets a new resize target');
  // LuCI removes values equal to an optional default during parse. These
  // settings are required by the init script, even for automatic/balanced.
  map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('balanced');
  await map.save(()=>{
   assert.equal(mods.uci.get('fan','settings','mode'),'auto');
   assert.equal(mods.uci.get('fan','settings','curve_preset'),'balanced');
  });
  // A failed UCI set leaves the parsed pair in LuCI's change cache. A later
  // unrelated Save must not submit a manual mode discarded by Reset.
  const callSet=mods.uci.callSet;
  mods.uci.callSet=async()=>{throw new Error('set failed');};
  map.lookupOption('mode','settings')[0].getUIElement('settings').setValue('manual');
  map.lookupOption('manual_pwm','settings')[0].getUIElement('settings').setValue('0');
  await assert.rejects(map.save(),/set failed/);
  assert(!node.inert,'failed Save releases the form');
  assert.match(modal().textContent,/set failed[\s\S]*Reset to reload/);
  mods.ui.hideModal();
  mods.uci.callSet=callSet;
  const callLoad=mods.uci.callLoad;
  mods.uci.callLoad=async()=>{throw new Error('read failed');};
  await assert.rejects(map.reset(),/read failed/);
  await assert.rejects(map.save(null,true),/Reset/);
  mods.uci.callLoad=callLoad;
  await map.reset();
  assert.equal(map.lookupOption('mode','settings')[0].formvalue('settings'),'auto');
  map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('custom');
  await map.save();
  assert.equal(values.settings.mode,'auto','Reset must not leak failed manual settings into the next Save');
  assert.equal(values.settings.manual_pwm,'128');
  assert.equal(values.settings.curve_preset,'custom');
  // A response lost after staging must reload the actual server-side pair.
  mods.uci.callSet=async(...args)=>{await callSet(...args);throw new Error('reply lost');};
  map.lookupOption('curve_preset','settings')[0].getUIElement('settings').setValue('balanced');
  await assert.rejects(map.save(null,true),/reply lost/);
  mods.uci.callSet=callSet;
  await app.handleReset();
  assert.equal(map.lookupOption('curve_preset','settings')[0].formvalue('settings'),'balanced');
  let applies=0;
  mods.ui.changes.apply=()=>{applies++;};
  await app.handleSaveApply(null,'0');
  assert.equal(applies,1,'normal Apply works after earlier rejected saves');
  // Hold the native reset at renderChildren: the old controls still exist.
  const renderChildren=map.renderChildren;
  let releaseReset;
  const resetGate=new Promise(resolve=>{releaseReset=resolve;});
  map.renderChildren=async function(...args){map.renderChildren=renderChildren;await resetGate;return renderChildren.apply(this,args);};
  map.lookupOption('mode','settings')[0].getUIElement('settings').setValue('manual');
  const pendingReset=app.handleReset();
  try {
   assert(node.inert,'pending Reset must block edits to the discarded controls');
   await assert.rejects(app.handleSaveApply(null,'0'),/in progress/,'Apply cannot stage the draft Reset is discarding');
   assert.equal(applies,1);
   assert.equal(values.settings.mode,'auto');
  } finally {releaseReset();await pendingReset;map.renderChildren=renderChildren;}
  assert.equal(map.lookupOption('mode','settings')[0].formvalue('settings'),'auto');
  assert(!node.inert,'Reset restores editing');
  let releaseSet, startSet;
  holdSet=new Promise(resolve=>{releaseSet=resolve;});
  const reachedSet=new Promise(resolve=>{startSet=resolve;});
  setStarted=startSet;
  map.lookupOption('mode','settings')[0].getUIElement('settings').setValue('manual');
  const lateSave=app.handleSaveApply(null,'0');
  await Promise.race([reachedSet, lateSave.then(()=>assert.fail('Save must reach the held UCI write'))]);
  const currentMode=node.querySelector('[data-name="mode"] select');
  assert.equal(currentMode.value,'manual');
  assert(node.inert,'pending Save must block edits that would be lost on redraw');
  await app.handleReset();
  assert.equal(node.querySelector('[data-name="mode"] select'),currentMode,'busy Reset must not replace the saving form');
  await assert.rejects(app.handleSaveApply(null,'0'),/in progress/);
  assert(w.document.querySelector('.alert-message').textContent.includes('Another operation is in progress. Retry later.'));
  assert.equal(applies,1,'a concurrent Apply must not commit a pending Save');
  const disconnectsBeforeDetach=disconnects, observationsBeforeDetach=observed.length;
  node.remove();assert.equal(w.document.querySelectorAll('.fan-settings style').length,0);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(disconnects,disconnectsBeforeDetach+1,'detach disposes the final resize observer');
  releaseSet();await lateSave;
  assert.equal(applies,1,'leaving while saving must not apply global changes from the old view');
  assert.equal(values.settings.mode,'manual','an already-dispatched Save still completes');
  assert.equal(observed.length,observationsBeforeDetach,'a late native Save must not observe a new detached SVG');
  console.log('PASS real LuCI settings: custom section, ten widgets, defaults, fixed PWM, live valid/invalid curve, local style cleanup');
 } finally {j.window.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
