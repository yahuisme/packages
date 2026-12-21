'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require poll';
'require ui';

const config = 'sbe1v1kfan';
const status = rpc.declare({ object: 'luci.sbe1v1kfan', method: 'status', reject: true });
const degrees = new Intl.NumberFormat('en', { maximumFractionDigits: 1, useGrouping: false });
const modes = { auto: _('System automatic'), quiet: _('Quiet'), boost: _('Enhanced'), full: _('Full speed') };

function color(t) {
	if (t == null) return '';
	if (t < 50) return 'var(--success,var(--success-color-high,#15803d))';
	if (t <= 65) return '#eab308';
	if (t <= 75) return '#f97316';
	return 'var(--danger,var(--error-color-high,#b91c1c))';
}

function dashboard(initial, sampled, recover) {
	const cards = [_('SoC temperature'), _('Fan speed'), _('PWM output'), _('Committed mode')].map(title =>
		E('div', {}, [ E('span', {}, title), E('strong'), E('span') ]));
	const box = E('div', { 'class': 'sbe-fan' }, cards);
	const style = E('style', {}, `
		.sbe-fan{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr));gap:8px;margin-bottom:16px}
		.sbe-fan>div{min-width:0;min-height:96px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;gap:4px;padding:8px 16px;overflow-wrap:anywhere;border:1px solid var(--cbi-border-color,var(--hairline,#ddd));border-radius:6px;background:var(--cbi-section-bg,transparent)}
		.sbe-fan strong{font-size:1.125em;font-variant-numeric:tabular-nums}
		.sbe-fan span{color:var(--cbi-muted-color,var(--text-muted,#666))}`);
	function set(i, value, sub) {
		const [, main, hint] = cards[i].children;
		if (main.textContent !== value) main.textContent = value;
		if (hint.textContent !== sub) hint.textContent = sub;
	}
	let lastColor;
	function draw(s) {
		const t = Number.isInteger(s.temp) && s.temp >= -40000 && s.temp <= 150000 ? s.temp / 1000 : null;
		const pwm = Number.isInteger(s.pwm) && s.pwm >= 0 && s.pwm <= 255 ? s.pwm : null;
		const rpm = Number.isInteger(s.rpm) && s.rpm >= 0 && s.rpm <= 1350000 ? s.rpm : null;
		const mode = Object.hasOwn(modes, s.mode) ? modes[s.mode] : null;
		set(0, t == null ? '—' : degrees.format(t) + '°C', 'top-glue-thermal');
		const nextColor = color(t);
		if (nextColor !== lastColor) {
			cards[0].children[1].style.color = nextColor;
			lastColor = nextColor;
		}
		set(1, rpm == null ? '—' : rpm + ' RPM', rpm === 0 ? _('Check the fan') : 'pwm-fan');
		set(2, pwm == null ? '—' : pwm + ' / 255', pwm == null ? '—' : Math.round(pwm * 100 / 255) + '%');
		let hint = !mode ? _('Read failed') : !s.profile_supported && s.mode !== 'auto' ? _('Requires native kernel support') :
			s.pending || s.fault ? _('Mode not confirmed') : s.mode === 'auto' ? _('No override requested') :
			_('Mode active');
		if (mode && (!s.supported || s.fault)) hint += ' · ' + _('Check cooling');
		set(3, mode || '—', hint);
	}
	let busy = false, mounting = true;
	async function update() {
		if (!box.isConnected) return poll.remove(update);
		if (busy || document.hidden || (mounting && initial && performance.now() - sampled < 5000)) return;
		busy = true;
		try {
			const reply = await status().catch(() => null);
			if (!box.isConnected) return;
			draw(reply || {});
			if (reply && recover) {
				await recover(reply);
				recover = null;
			}
		} finally {
			busy = false;
		}
	}
	draw(initial || {});
	requestAnimationFrame(() => {
		if (!box.isConnected) return;
		update();
		poll.add(update, 5);
		mounting = false;
	});
	return [style, box];
}

return view.extend({
	async load() {
		const initial = await status().catch(() => null);
		return { initial, sampled: performance.now() };
	},
	// Native footer buttons disable only themselves. Never apply a skipped Save.
	async action(kind, checked) {
		const map = this.map;
		if (map.readonly || !map.root.isConnected || !L.hasViewPermission()) return;
		if (this.busy || !this.ready)
			return ui.addNotification(null, E('p', {}, this.busy ? _('Another operation is in progress. Retry later.') : _('Read failed')), 'warning');
		this.busy = true;
		try {
			if (kind === 'reset') return await map.reset();
			await map.save();
			if (kind === 'apply' && this.map === map && map.root.isConnected && !map.readonly && L.hasViewPermission())
				ui.changes.apply(checked);
		} finally {
			this.busy = false;
		}
	},
	handleSave() { return this.action('save'); },
	handleSaveApply(ev, mode) { return this.action('apply', mode == '0'); },
	handleReset() { return this.action('reset'); },
	render({ initial, sampled }) {
		const map = new form.Map(config);
		this.map = map;
		const section = map.section(form.NamedSection, 'settings', 'fan', _('Fan settings'));
		const mode = section.option(form.ListValue, 'mode', _('Control mode'));
		mode.rmempty = false;
		mode.value('auto', modes.auto);
		function configure(reply) {
			mode.readonly = reply ? null : true;
			const available = reply?.profile_supported === true;
			mode.description = !reply ? _('Read failed') : available ?
				_('Quiet reduces the second PWM step from 72 to 54. Enhanced keeps PWM at or above 128; full speed uses 255. High-temperature protection stays active.') :
				_('Only system automatic is available without the matching kernel driver.');
			if (available) {
				mode.value('quiet', modes.quiet);
				mode.value('boost', modes.boost);
				mode.value('full', modes.full);
			}
			mode.validate = (sid, value) => (value === 'auto' || (available && Object.hasOwn(modes, value))) || _('Invalid mode');
		}
		configure(initial);
		this.ready = !!initial;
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
			reload = true;
			await form.Map.prototype.save.apply(this, args);
			reload = false;
		};
		const recover = async reply => {
			configure(reply);
			await map.renderContents();
			this.ready = true;
		};
		return map.render().then(node => E('div', {}, [
			E('h2', {}, _('SBE1V1K Fan Control')), ...dashboard(initial, sampled, initial ? null : recover), node
		]));
	}
});
