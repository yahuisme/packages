'use strict';
// Real LuCI loader, widgets, UCI client and Chinese catalog, no transport.
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fs = require('node:fs'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const base = process.env.LUCI_RESOURCE_DIR;
const root = path.resolve(__dirname, '..');
const name = path.basename(root);
const read = file => fs.readFileSync(file, 'utf8');
const source = read(`${root}/htdocs/luci-static/resources/view/sbe1v1kfan.js`);
const menu = JSON.parse(read(`${root}/root/usr/share/luci/menu.d/${name}.json`))['admin/status/sbe1v1kfan'];
const acl = JSON.parse(read(`${root}/root/usr/share/rpcd/acl.d/${name}.json`))[name];
assert.deepEqual(acl.write, { uci: ['sbe1v1kfan'] });
assert.deepEqual(acl.read.ubus, { 'luci.sbe1v1kfan': ['status'] });
assert.equal(menu.action.path, 'sbe1v1kfan');
assert.deepEqual(menu.depends.acl, [name]);

function translations() {
	const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'sbe-lmo-'));
	try {
		const po = `${root}/po/zh_Hans/${name}.po`, pot = `${root}/po/templates/${name}.pot`;
		const ids = f => [...read(f).matchAll(/^msgid "(.+)"$/gm)].map(m => m[1]).sort();
		const keys = [...new Set([...source.matchAll(/_\('([^']+)'\)/g)].map(m => m[1]).concat(menu.title, acl.description))].sort();
		assert.deepEqual(ids(po), keys);
		assert.deepEqual(ids(pot), keys);
		execFileSync('msgfmt', ['--check', '-o', '/dev/null', po]);
		execFileSync(path.resolve(base, '../../../src/po2lmo'), [po, `${dir}/sbe1v1kfan.zh-cn.lmo`]);
		const table = JSON.parse(execFileSync(process.env.UCODE || '/opt/test-tools/openwrt/packages-ci/bin/ucode',
			['-lcore=luci.core', '-D', `dir=${dir}`, '-D', `ids=${JSON.stringify(keys)}`, '-e', `
				assert(core.load_catalog('zh-cn', dir));
				let out = {};
				for (let id in ids) { let value = core.translate(id); assert(value); out[id] = value; }
				print(out);`], { encoding: 'utf8' }));
		assert.equal(table[menu.title], '风扇控制');
		return table;
	} finally { fs.rmSync(dir, { recursive: true }); }
}
const table = translations();

async function exercise(writable, available, offline = false) {
	const { window: w } = new JSDOM('<!doctype html><div id="maincontent"><div id="view"></div></div>',
		{url:'http://localhost/cgi-bin/luci/admin/status/sbe1v1kfan',runScripts:'outside-only',pretendToBeVisual:true});
	try {
		const doc = w.document, view = doc.querySelector('#view');
		w.scrollTo = () => {};
		const add = doc.addEventListener.bind(doc);
		doc.addEventListener = (k,...args) => { if (k !== 'DOMContentLoaded') add(k,...args); };
		w.eval(read(`${base}/cbi.js`)); doc.addEventListener = add;
		w.TR = Object.fromEntries(Object.entries(table).map(([key, val]) => [w.sfh(key), val]));
		w.eval(read(`${base}/luci.js`).replace('window.LuCI = LuCI;', 'window.LuCI = LuCI; window.mods=classes; window.env=env;'));
		const m = w.mods, L = w.L = Object.create(w.LuCI.prototype);
		Object.assign(w.env, {base_url:'/resources',resource:'/resources',scriptname:'/cgi-bin/luci',sessionid:'fixture'});
		L.hasViewPermission = () => writable;
		w.E = m.dom.create.bind(m.dom);
		m.view = m.view.extend({__init__(){}});
		m.fs = {};
		m.request.get = async url => ({ok:true,url,text:()=>url.endsWith('/view/sbe1v1kfan.js') ? source : read(base + url.slice(10))});
		let reply = {mode:'auto', supported:true, profile_supported:available, pwm:36, temp:44250, rpm:1230};
		let frame, tick, reads = 0, removed = 0, applies = 0, fail = false;
		// Committed state and staged selection are independent.
		let staged = 'boost';
		const writes = [];
		w.requestAnimationFrame = fn => { frame = fn; };
		m.poll.add = (fn, n) => { assert.equal(n,5); tick = fn; fn(); };
		m.poll.remove = fn => { assert.equal(fn,tick); removed++; };
		m.rpc = {declare: spec => async (config, section, opts) => {
			if (spec.object === 'session') return writable;
			if (spec.object === 'luci.sbe1v1kfan') {
				assert.equal(spec.method, 'status'); reads++;
				if (!reply) throw Error('offline');
				return reply;
			}
			if (spec.method === 'get') return w.JSON.parse(JSON.stringify({settings:{'.name':'settings','.type':'fan',mode:staged}}));
			if (spec.method === 'set') {
				writes.push({...opts});
				assert.equal(config, 'sbe1v1kfan'); assert.equal(section, 'settings');
				assert(writable); if (fail === true) throw Error('set failed'); staged = opts.mode;
				if (fail === 'lost') throw Error('reply lost');
			}
			return {};
		}};
		const app = await L.require('view.sbe1v1kfan');
		const initial = reply;
		if (offline) reply = null;
		view.append(await app.render(await app.load()));
		const select = () => view.querySelector('select');
		const choices = () => Array.from(select().options).filter(o => !o.disabled).map(o => o.value);
		const all = ['auto','quiet','boost','full'];
		assert.equal(select().value,'boost','never replace a staged mode with the first option');
		if (offline) {
			assert(select().disabled, 'an RPC outage must not offer an implicit switch to auto');
			reply = initial; frame(); await new Promise(setImmediate);
			assert.equal(reads,2); assert(!select().disabled); assert.equal(select().value,'boost');
			assert.equal(select().options.length,4);
			return;
		}
		assert.equal(select().disabled, !writable);
		assert.deepEqual(choices(), available ? all : ['auto']);
		const hints = Array.from(view.querySelectorAll('.sbe-fan > div > span:last-child'), e => e.textContent);
		assert.deepEqual(hints.slice(0, 2), ['芯片温区', 'PWM 风扇']);
		const help = () => view.querySelector('.cbi-value-description').textContent;
		const profiles = '静音仅将第二档 PWM 降至 54，增强最低 128，全速 255。均保留高温保护。';
		assert.equal(help(), available ? profiles : '缺少配套驱动，仅支持系统自动。');
		assert.equal(view.querySelector('h2').textContent, 'SBE1V1K 风扇控制');
		frame(); await new Promise(setImmediate); assert.equal(reads,1,'reuse a fresh status across the synchronous first poll');
		const values = () => Array.from(view.querySelectorAll('strong'), e => e.textContent);
		assert.deepEqual(values(), ['44.3°C','1230 RPM','36 / 255','系统自动']);
		if (!available) {
			m.ui.changes.apply = () => applies++;
			await app.handleSaveApply(null,'0'); assert.equal(applies,0);
			reply = {...initial,profile_supported:true}; await tick();
			assert.equal(select().disabled,!writable);
			assert.deepEqual(choices(),all); assert.equal(select().value,'boost');
			assert.equal(help(), profiles);
			assert.doesNotMatch(view.textContent,/仅支持系统自动/);
			await app.handleSave(); assert.equal(staged,'boost'); assert.deepEqual(writes,[]);
		}
		if (!writable) return;
		select().value = 'full';
		for (const capability of [null, false, undefined, true]) {
			reply = capability === undefined ? null : {...initial,profile_supported:capability};
			await tick(); assert.equal(select().value,'full');
			assert.equal(select().disabled, capability == null);
			if (capability == null) assert.equal(help(), '模式检测失败，正在重试…');
			if (capability !== true) { await app.handleSave(); assert.deepEqual(writes,[]); }
		}
		await app.handleSave(); assert.deepEqual(writes,[{mode:'full'}]);
		select().value = 'boost'; await app.handleSave(); assert.equal(staged,'boost');
		if (available) {
			view.append(app.addFooter());
			const map = m.dom.findClassInstance(view.querySelector('.cbi-map'));
			const render = map.renderChildren;
			let release;
			function holdRender(...args) {
				map.renderChildren = render;
				return new Promise(resolve => { release = () => resolve(render.apply(this,args)); });
			}
			map.renderChildren = holdRender;
			select().value = 'full';
			view.querySelector('.cbi-button-reset').click(); await new Promise(setImmediate); assert(release);
			m.ui.changes.apply = () => applies++;
			view.querySelector('.cbi-button-apply').click(); await new Promise(setImmediate);
			assert.match(doc.body.textContent,/有其他操作正在进行/);
			release(); await new Promise(setImmediate);
			assert.equal(staged,'boost','pending Reset must not save the old widget'); assert.equal(applies,0);
			map.renderChildren = holdRender;
			release = null;
			const applying = app.handleSaveApply(null,'0'); await new Promise(setImmediate); assert(release);
			reply = null; await tick(); release(); await applying;
			assert.equal(applies,0,'do not apply when support becomes unknown during Save');
			reply = initial; await tick(); assert.equal(select().value,'boost');
		}
		if (process.env.SBE_DOM) fs.writeFileSync(process.env.SBE_DOM, view.innerHTML);
		reply = {mode:'boost', supported:true, pwm:128, temp:44250, rpm:1230}; await tick();
		assert.doesNotMatch(view.textContent,/需要内核原生支持|模式已生效/);
		reply = {...reply, profile_supported:false}; await tick();
		assert.equal(values()[3], '增强');
		assert.match(view.textContent,/需要内核原生支持/);
		if (available) {
			reply = {...reply, profile_supported:true, pending:false}; await tick();
			assert.match(view.textContent,/模式已生效/);
			reply = {...reply, pending:true}; await tick();
			assert.match(view.textContent,/模式未确认生效/);
			const map = m.dom.findClassInstance(view.querySelector('.cbi-map'));
			select().value = 'full'; fail = true;
			await assert.rejects(map.save(null,true),/set failed/);
			fail = false; select().value = 'boost'; await app.handleSave();
			assert.equal(staged,'boost','abandoned failed Save must not leak into a later Save');
			select().value = 'full'; fail = 'lost';
			await assert.rejects(map.save(null,true),/reply lost/); assert.equal(staged,'full');
			fail = false; select().value = 'boost'; await app.handleSave(); assert.equal(staged,'boost');
			select().value = 'quiet'; await app.handleSave(); assert.equal(staged,'quiet');
			reply = {...reply, mode:'quiet', pwm:54, pending:false}; await tick();
			assert.deepEqual(values().slice(2), ['54 / 255', '静音']);
			select().value = 'full'; await app.handleSave(); assert.equal(staged,'full');
			select().value = 'boost'; await app.handleSave(); assert.equal(staged,'boost');
		}
		select().value = 'auto'; fail = true;
		await assert.rejects(m.dom.findClassInstance(view.querySelector('.cbi-map')).save(null,true),/set failed/);
		fail = false; await app.handleReset(); assert.equal(staged,'boost');
		select().value = 'auto'; await app.handleSave(); assert.equal(staged,'auto');
		assert.equal(values()[3], available ? '静音' : '增强');
		m.ui.changes.apply = () => applies++;
		await app.handleSaveApply(null, '0'); assert.equal(staged,'auto'); assert.equal(applies,1);
		reply = {mode:'auto', supported:true, temp:65001, rpm:0, pwm:128, fault:true}; await tick();
		assert.deepEqual(values(), ['65°C','0 RPM','128 / 255','系统自动']);
		assert.match(view.textContent,/请检查风扇/);
		assert.match(view.textContent,/请检查散热状态/);
		assert.equal(view.querySelector('strong').style.color, 'rgb(249, 115, 22)');
		let changes = 0;
		const observer = new w.MutationObserver(records => { changes += records.length; });
		observer.observe(view.querySelector('.sbe-fan'), { attributes:true, childList:true, subtree:true });
		await tick(); assert.equal(changes + observer.takeRecords().length, 0, 'unchanged readings must not rewrite styles');
		observer.disconnect();
		reply = null; await tick(); assert.deepEqual(values(), ['—','—','—','—']);
		assert.equal(view.querySelector('strong').style.color, '');
		reply = {temp:0, rpm:false, pwm:'', mode:'invalid'}; await tick(); assert.deepEqual(values(), ['0°C','—','—','—']);
		reply = initial; await tick();
		Object.defineProperty(doc, 'hidden', {value:true}); const before = reads; await tick(); assert.equal(reads,before);
		const saving = app.handleSaveApply(null, '0');
		view.remove(); await saving;
		assert.equal(applies,1,'leaving while Save is pending must not apply all staged changes');
		await tick(); assert.equal(removed,1);
	} finally { w.close(); }
}
(async () => { await exercise(true, false); await exercise(true, true, true); await exercise(true, true); await exercise(false, true); await exercise(false, false); console.log('LuCI loader, form, ACL, polling, native LMO:',Object.keys(table).length); })()
	.catch(e => { console.error(e); process.exitCode = 1; });
