'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require poll';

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

function dashboard(initial) {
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
	function draw(s) {
		const t = Number.isInteger(s.temp) && s.temp >= -40000 && s.temp <= 150000 ? s.temp / 1000 : null;
		const pwm = Number.isInteger(s.pwm) && s.pwm >= 0 && s.pwm <= 255 ? s.pwm : null;
		const rpm = Number.isInteger(s.rpm) && s.rpm >= 0 && s.rpm <= 1350000 ? s.rpm : null;
		const mode = Object.hasOwn(modes, s.mode) ? modes[s.mode] : null;
		set(0, t == null ? '—' : degrees.format(t) + '°C', 'top-glue-thermal');
		const temp = cards[0].children[1];
		if (temp.style.color !== color(t)) temp.style.color = color(t);
		set(1, rpm == null ? '—' : rpm + ' RPM', rpm === 0 ? _('Check the fan') : 'pwm-fan');
		set(2, pwm == null ? '—' : pwm + ' / 255', pwm == null ? '—' : Math.round(pwm * 100 / 255) + '%');
		let hint = !mode ? _('Read failed') : !s.profile_supported && s.mode !== 'auto' ? _('Requires native kernel support') :
			s.pending || s.fault ? _('Mode not confirmed') : s.mode === 'auto' ? _('No override requested') :
			_('Mode active');
		if (mode && (!s.supported || s.fault)) hint += ' · ' + _('Check cooling');
		set(3, mode || '—', hint);
	}
	let busy = false;
	async function update() {
		if (!box.isConnected) return poll.remove(update);
		if (busy || document.hidden) return;
		busy = true;
		try {
			const reply = await status().catch(() => null);
			if (box.isConnected) draw(reply || {});
		} finally {
			busy = false;
		}
	}
	draw(initial || {});
	requestAnimationFrame(() => {
		if (!box.isConnected) return;
		update();
		poll.add(update, 5);
	});
	return [style, box];
}

return view.extend({
	async load() {
		return status().catch(() => null);
	},
	render(initial) {
		const map = new form.Map(config);
		const section = map.section(form.NamedSection, 'settings', 'fan', _('Fan settings'));
		const available = initial?.profile_supported === true;
		const mode = section.option(form.ListValue, 'mode', _('Control mode'), available ?
			_('Quiet reduces the second PWM step from 72 to 54. Enhanced keeps PWM at or above 128; full speed uses 255. High-temperature protection stays active.') :
			_('Only system automatic is available without the matching kernel driver.'));
		mode.rmempty = false;
		mode.value('auto', modes.auto);
		if (available) {
			mode.value('quiet', modes.quiet);
			mode.value('boost', modes.boost);
			mode.value('full', modes.full);
		}
		mode.validate = (sid, value) => (value === 'auto' || (available && Object.hasOwn(modes, value))) || _('Invalid mode');
		// A failed set may have reached rpcd. Reset from this session only.
		map.reset = function() {
			uci.unload(config);
			return this.load().then(() => this.renderContents());
		};
		return map.render().then(node => E('div', {}, [
			E('h2', {}, _('SBE1V1K Fan Control')), ...dashboard(initial), node
		]));
	}
});
