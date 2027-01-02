'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require poll';
'require ui';

const config = 'sbe1v1kfan';
const status = rpc.declare({ object: 'luci.sbe1v1kfan', method: 'status', reject: true });
const temperatures = rpc.declare({ object: 'luci', method: 'getTempInfo', reject: true, nobatch: true });
const degrees = new Intl.NumberFormat('en', { maximumFractionDigits: 1, useGrouping: false });
const modes = { auto: _('System automatic'), quiet: _('Quiet'), boost: _('Enhanced'), full: _('Full speed') };

function color(t) {
	if (t == null) return '';
	if (t < 50) return 'var(--success,var(--success-color-high,#15803d))';
	if (t <= 65) return '#eab308';
	if (t <= 75) return '#f97316';
	return 'var(--danger,var(--error-color-high,#b91c1c))';
}

// The firmware overview exposes CPU, WAN and WiFi separately from the fan.
function sample(request, previous) {
	if (previous && performance.now() - previous.time < 5000) return previous;
	return request().then(data => ({ data, time: performance.now() }), () => null);
}

function dashboard(fan, sensors, configure) {
	const cards = [_('Cooling level'), _('Fan speed'), _('PWM output'), _('Committed mode')].map(title =>
		E('div', {}, [ E('span', {}, title), E('strong'), E('span') ]));
	const box = E('div', { 'class': 'sbe-fan' }, cards);
	const meters = ['CPU', 'SoC', '10G WAN', 'WiFi'].map(label =>
		E('div', {}, [ E('span', {}, label), E('b'), E('div', { 'aria-hidden': 'true' }, [ E('i') ]) ]));
	const panel = E('div', { 'class': 'cbi-section' }, [
		E('h3', { 'class': 'cbi-section-title' }, _('Temperatures')),
		E('div', { 'class': 'sbe-temps' }, meters)
	]);
	const style = E('style', {}, `
		.sbe-fan:not(.hidden){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:16px}
		.sbe-fan>div{min-width:0;min-height:96px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;gap:4px;padding:8px 16px;overflow-wrap:anywhere;border:1px solid var(--cbi-border-color,var(--hairline,#ddd));border-radius:6px;background:var(--cbi-section-bg,transparent)}
		.sbe-fan strong{font-size:1.125em;font-variant-numeric:tabular-nums}
		.sbe-fan span{color:var(--cbi-muted-color,var(--text-muted,#666))}
		.sbe-temps:not(.hidden){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 24px}
		.sbe-temps>div{display:grid;grid-template-columns:1fr auto;gap:8px;padding:8px 0}
		.sbe-temps b{color:var(--heat,inherit);font-weight:inherit;font-variant-numeric:tabular-nums}
		.sbe-temps>div>div{grid-column:1/-1;height:6px;border-radius:3px;overflow:hidden;background:var(--cbi-input-bg,var(--surface-sunken,#eee))}
		.sbe-temps i{display:block;height:100%;border-radius:inherit;background:var(--heat);transition:width .3s,background .3s}
		.sbe-dashboard{container-type:inline-size}
		@container (min-width:664px){.sbe-fan:not(.hidden){grid-template-columns:repeat(4,minmax(0,1fr))}}
		@container (max-width:520px){.sbe-temps:not(.hidden){grid-template-columns:1fr}.sbe-fan>div{padding:8px}}`);
	function set(i, value, sub) {
		const [, main, hint] = cards[i].children;
		if (main.textContent !== value) main.textContent = value;
		if (hint.textContent !== sub) hint.textContent = sub;
	}
	function drawTemps(temps, soc) {
		[temps.cpu, soc, temps.wan, temps.wifi].forEach((raw, i) => {
			const meter = meters[i], value = meter.children[1], fill = meter.lastChild.firstChild;
			const t = Number.isInteger(raw) && raw >= -40000 && raw <= 150000 ? raw / 1000 : null;
			const text = t == null ? '—' : degrees.format(t) + '°C';
			const heat = color(t), width = (t == null ? 0 : Math.min(100, Math.max(3, t))) + '%';
			if (value.textContent !== text) value.textContent = text;
			if (meter.style.getPropertyValue('--heat') !== heat) meter.style.setProperty('--heat', heat);
			if (fill.style.width !== width) fill.style.width = width;
		});
	}
	function drawFan(s) {
		const pwm = Number.isInteger(s.pwm) && s.pwm >= 0 && s.pwm <= 255 ? s.pwm : null;
		const rpm = Number.isInteger(s.rpm) && s.rpm >= 0 && s.rpm <= 1350000 ? s.rpm : null;
		const mode = Object.hasOwn(modes, s.mode) ? modes[s.mode] : null;
		const limit = s.max_state === undefined ? 3 : s.max_state;
		const valid = [3, 8, 15].includes(limit) && Number.isInteger(s.state) && s.state >= 0 && s.state <= limit;
		set(0, valid ? `${s.state + 1}/${limit + 1}` : '—', _('Kernel request'));
		set(1, rpm == null ? '—' : rpm + ' RPM', rpm === 0 ? _('Check the fan') : _('PWM fan'));
		set(2, pwm == null ? '—' : pwm + ' / 255', pwm == null ? '—' : Math.round(pwm * 100 / 255) + '%');
		let hint = !mode ? _('Read failed') : typeof s.profile_supported !== 'boolean' ? _('Mode not confirmed') :
			s.profile_supported === false && s.mode !== 'auto' ? _('Requires native kernel support') :
			s.pending || s.fault ? _('Mode not confirmed') : s.mode === 'auto' ? _('No override requested') :
			_('Mode active');
		if (mode && (!s.supported || s.fault)) hint += ' · ' + _('Check cooling');
		set(3, mode || '—', hint);
	}
	let fanBusy = false, tempsBusy = false, mounting = true, removal;
	function detach() {
		if (!removal) return;
		removal.disconnect();
		removal = null;
		poll.remove(update);
	}
	let currentFan = fan?.data || {}, currentTemps = sensors?.data || {};
	function refreshFan() {
		if (fanBusy) return;
		const next = sample(status, mounting && typeof fan?.data?.profile_supported === 'boolean' && fan);
		if (next === fan) return;
		fanBusy = true;
		Promise.resolve(next).then(reply => {
			if (!box.isConnected) return;
			currentFan = reply?.data || {};
			drawFan(currentFan);
			drawTemps(currentTemps, currentFan.temp);
			configure(reply?.data);
		}).finally(() => { fanBusy = false; });
	}
	function refreshTemps() {
		if (tempsBusy) return;
		const next = sample(temperatures, mounting && sensors);
		if (next === sensors) return;
		tempsBusy = true;
		Promise.resolve(next).then(readings => {
			if (!box.isConnected) return;
			currentTemps = readings?.data || {};
			drawTemps(currentTemps, currentFan.temp);
		}).finally(() => { tempsBusy = false; });
	}
	function update() {
		if (!box.isConnected) { detach(); return; }
		if (document.hidden) return;
		refreshFan();
		refreshTemps();
	}
	drawFan(currentFan);
	drawTemps(currentTemps, currentFan.temp);
	requestAnimationFrame(() => {
		if (!box.isConnected) return;
		removal = new MutationObserver(() => { if (!box.isConnected) detach(); });
		const page = box.closest('#view') || box.parentElement.parentElement;
		removal.observe(page, { childList: true, subtree: true });
		if (page.parentElement) removal.observe(page.parentElement, { childList: true });
		update();
		poll.add(update, 5);
		mounting = false;
	});
	return [style, E('div', { 'class': 'sbe-dashboard' }, [box, panel])];
}

function warn(message) {
	ui.addNotification(null, E('p', {}, message), 'warning');
}

return view.extend({
	load() {
		return Promise.all([sample(status), sample(temperatures)]);
	},
	// Native footer buttons disable only themselves. Never apply a skipped Save.
	async action(kind, checked) {
		const map = this.map;
		if (map.readonly || !map.root.isConnected || !L.hasViewPermission()) return;
		if (this.busy) return warn(_('Another operation is in progress. Retry later.'));
		this.busy = true;
		try {
			if (kind === 'reset') return await map.reset();
			if (!await map.save()) return;
			if (kind === 'apply' && this.map === map && map.root.isConnected && !map.readonly && L.hasViewPermission()) {
				const changed = map.modeError();
				if (changed) return warn(changed);
				ui.changes.apply(checked);
			}
		} finally {
			this.busy = false;
		}
	},
	handleSave() { return this.action('save'); },
	handleSaveApply(ev, mode) { return this.action('apply', mode == '0'); },
	handleReset() { return this.action('reset'); },
	render([fan, sensors]) {
		const map = new form.Map(config);
		this.map = map;
		const section = map.section(form.NamedSection, 'settings', 'fan', _('Fan settings'));
		const mode = section.option(form.ListValue, 'mode', _('Control mode'));
		mode.rmempty = false;
		for (const key in modes) mode.value(key, modes[key]);
		// Native selects otherwise default an unknown saved mode to auto.
		const renderWidget = mode.renderWidget;
		mode.renderWidget = function(sid, index, value) {
			const node = renderWidget.apply(this, arguments);
			if (typeof value !== 'string' || !Object.hasOwn(modes, value)) {
				const select = node.querySelector('select');
				select.appendChild(E('option', { value: '', disabled: true }, [ _('Invalid mode') ]));
				select.value = '';
			}
			return node;
		};
		let available, writable;
		const canEdit = () => !map.readonly && L.hasViewPermission();
		mode.validate = (sid, value) => (Object.hasOwn(modes, value) && (available || value === 'auto')) || _('Invalid mode');
		map.modeError = () => uci.get(config, 'settings', '.type') !== 'fan' ? _('Restore the fan configuration before saving.') :
			available == null ? _('Read failed') :
			!mode.formvalue('settings') ? _('Invalid mode') :
			!available && mode.formvalue('settings') !== 'auto' && _('Requires native kernel support');
		// Preserve the native selection and any unsaved draft. Only Save/Reset
		// may replace the form controls; polling just updates their availability.
		function syncMode() {
			const select = map.root.querySelector('select');
			if (!select) return;
			writable = canEdit();
			select.disabled = available == null || !writable;
			for (const option of select.options) {
				option.disabled = !option.value || (!available && option.value !== 'auto');
				option.hidden = option.disabled && !option.selected;
			}
			map.root.querySelector('.cbi-value-description').textContent = mode.description;
		}
		function configure(reply) {
			const next = typeof reply?.profile_supported === 'boolean' ? reply.profile_supported : null;
			if (next === available && writable === canEdit()) return;
			available = next;
			mode.description = available == null ? _('Mode support unknown. Retrying…') : available ?
				_('Quiet lowers PWM at low and medium temperatures. Enhanced: minimum 128. Full speed: 255. All modes retain overheat protection.') :
				_('Only system automatic is available without the matching kernel driver.');
			if (map.root) {
				syncMode();
				mode.triggerValidation('settings');
			}
		}
		configure(fan?.data);
		map.renderContents = async function() {
			const node = await form.Map.prototype.renderContents.call(this);
			syncMode();
			return node;
		};
		// A failed set may have reached rpcd. Reload this session's baseline
		// before comparing the next selection, without discarding the widget.
		let reload = false;
		map.reset = async function() {
			reload = true;
			uci.unload(config);
			await this.load();
			await this.renderContents();
			reload = false;
		};
		map.save = async function(...args) {
			if (reload) {
				uci.unload(config);
				await this.load();
			}
			if (!map.root.isConnected || !canEdit()) return false;
			const error = map.modeError();
			if (error) return warn(error);
			reload = true;
			await form.Map.prototype.save.apply(this, args);
			reload = false;
			return true;
		};
		return map.render().then(node => E('div', {}, [
			E('h2', {}, _('SBE1V1K Fan Control')),
			E('div', { 'class': 'cbi-map-descr' }, _('Monitor fan speed and temperature and switch fan control modes.')),
			...dashboard(fan, sensors, configure), node
		]));
	}
});