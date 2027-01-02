'use strict';
'require view';
'require form';
'require uci';
'require ui';

function validPoints(points) {
	var previousTemp = -1, previousPwm = 0;
	return Array.isArray(points) && points.length === 5 && points.every(function(point, index) {
		if (!point || !/^(0|[1-9][0-9]*)$/.test(point.temp) || !/^(0|[1-9][0-9]*)$/.test(point.pwm) ||
			+point.temp > 100 || +point.pwm > 255 || +point.temp <= previousTemp || +point.pwm < previousPwm ||
			(index === 4 && +point.pwm !== 255)) return false;
		previousTemp = +point.temp;
		previousPwm = +point.pwm;
		return true;
	});
}

function curvePreview() {
	return '<div class="fan-curve-preview"><svg role="img" aria-label="' + _('Curve preview') + '">' +
		'<g class="fan-curve-axes"></g>' +
		'<polyline class="fan-curve-line" points="" fill="none" stroke="var(--cbi-primary-color,light-dark(#2563eb,#60a5fa))" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/>' +
		'<g class="fan-curve-dots"></g></svg><span class="fan-curve-message"></span></div>';
}

function curveAxes(svg) {
	// Use CSS-pixel coordinates: resizing must not magnify text or markers.
	var width = svg.clientWidth || 320, left = 40, right = width - 24;
	var top = 28, bottom = 284, axes = svg.querySelector('.fan-curve-axes');
	if (axes._fanScale && axes._fanScale.width === width) return axes._fanScale;
	function element(tag, attrs, text) {
		var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
		Object.keys(attrs).forEach(function(key) { el.setAttribute(key, attrs[key]); });
		if (text != null) el.textContent = text;
		axes.appendChild(el);
	}
	function x(temp) { return left + temp * (right - left) / 100; }
	function y(pwm) { return bottom - pwm * (bottom - top) / 255; }
	axes.textContent = '';
	// Preserve every 10-degree label; stagger on narrow plots instead of shrinking text.
	[0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].forEach(function(temp, index) {
		element('line', { x1: x(temp), y1: top, x2: x(temp), y2: bottom });
		element('text', { x: x(temp), y: bottom + 20 + (right - left < 240 && index % 2 ? 16 : 0), 'text-anchor': 'middle', 'class': 'fan-curve-x-tick' }, temp);
	});
	[0, 32, 64, 96, 128, 160, 192, 224, 255].forEach(function(pwm) {
		element('line', { x1: left, y1: y(pwm), x2: right, y2: y(pwm) });
		element('text', { x: left - 8, y: y(pwm) + 4, 'text-anchor': 'end', 'class': 'fan-curve-y-tick' }, pwm);
	});
	element('text', { x: left, y: 16 }, 'PWM');
	element('text', { x: right, y: 348, 'text-anchor': 'end' }, '°C');
	return axes._fanScale = { width: width, x: x, y: y };
}

function updateCurvePreview(node) {
	var points = [];
	for (var i = 1; i <= 5; i++) {
		var temp = node.querySelector('[data-name="point' + i + '_temp"] input');
		var pwm = node.querySelector('[data-name="point' + i + '_pwm"] input');
		points.push({ temp: temp && temp.value, pwm: pwm && pwm.value });
	}
	var line = node.querySelector('.fan-curve-line');
	var dots = node.querySelector('.fan-curve-dots');
	var message = node.querySelector('.fan-curve-message');
	if (!line || !dots || !message) return;
	var axes = curveAxes(line.ownerSVGElement);
	if (!validPoints(points)) {
		if (line.getAttribute('points') !== '') line.setAttribute('points', '');
		if (dots.firstChild) dots.textContent = '';
		var invalid = _('Complete valid curve points to preview.');
		if (message.textContent !== invalid) message.textContent = invalid;
		return;
	}
	var coordinates = points.map(function(point) { return [axes.x(+point.temp), axes.y(+point.pwm)]; });
	var geometry = coordinates.map(function(point) { return point.join(','); }).join(' ');
	if (line.getAttribute('points') !== geometry) line.setAttribute('points', geometry);
	coordinates.forEach(function(point, index) {
		var dot = dots.children[index];
		if (!dot) {
			dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
			dot.setAttribute('r', '2.5'); dots.appendChild(dot);
		}
		if (dot.getAttribute('cx') !== String(point[0])) dot.setAttribute('cx', point[0]);
		if (dot.getAttribute('cy') !== String(point[1])) dot.setAttribute('cy', point[1]);
	});
	if (message.textContent !== '') message.textContent = '';
}

var previewCSS = '\
.fan-settings .cbi-section:has(>[data-section-id="settings"]){container-type:inline-size}@container(max-width:600px){.fan-settings [data-section-id="settings"]>.cbi-value:not(.hidden){display:flex;flex-direction:column;align-items:stretch;gap:8px}.fan-settings [data-section-id="settings"]>.cbi-value>.cbi-value-title{float:none;width:auto;flex:none;text-align:start;padding:0}.fan-settings [data-section-id="settings"]>.cbi-value>.cbi-value-field{width:100%;min-width:0;margin:0;padding:0}}\
.modal.fan-settings-modal{max-width:calc(100vw - 32px);box-sizing:border-box}\
.fan-settings .fan-curve-table{display:grid;grid-template-columns:76px 148px 148px;gap:0 14px;width:max-content;max-width:100%;margin:0 0 16px;min-width:0}.fan-settings .fan-curve-table-head,.fan-settings .fan-curve-row{display:grid;grid-column:1 / -1;grid-template-columns:subgrid;align-items:center}.fan-settings .fan-curve-table-head{min-height:32px;color:var(--cbi-muted-color,var(--text-muted,inherit));font-size:12px;font-weight:600}.fan-settings .fan-curve-row{min-height:60px;border-top:1px solid var(--cbi-border-color,var(--hairline,#edf0f3));padding:10px 0}.fan-settings .fan-curve-point{color:var(--cbi-muted-color,var(--text-muted,inherit));font-size:13px;font-weight:500;white-space:nowrap}.fan-settings .fan-curve-row>.cbi-value:not(.hidden){display:block;min-width:0;margin:0;padding:0}.fan-settings .fan-curve-row>.cbi-value .cbi-value-title{display:none}.fan-settings .fan-curve-row>.cbi-value .cbi-value-field{display:block;width:100%;min-width:0;margin:0;padding:0}.fan-settings .fan-curve-row>.cbi-value input{width:100%;min-width:0}\
.fan-settings .fan-curve-preview{max-width:none;margin:0;color:var(--cbi-text-color,currentColor)}\
.fan-settings .fan-curve-preview svg{display:block;width:100%;height:360px;border:1px solid var(--cbi-border-color,var(--hairline,#e0e0e0));border-radius:4px;background:var(--cbi-section-bg,transparent);box-sizing:border-box}\
.fan-settings .fan-curve-dots{fill:var(--cbi-primary-color,light-dark(#2563eb,#60a5fa))}.fan-settings .fan-curve-axes text{font-size:12px;fill:currentColor}.fan-settings .fan-curve-axes line{stroke:currentColor;stroke-opacity:.1;stroke-width:1;vector-effect:non-scaling-stroke}\
.fan-settings .fan-curve-message{display:block;margin:8px 0 0;color:var(--cbi-muted-color,var(--text-muted,inherit))}\
.fan-settings .cbi-section:has(>[data-section-id="custom"]){container-type:inline-size}\
.fan-settings .cbi-section-node[data-section-id="custom"]>.cbi-value{min-width:0}\
.fan-settings .cbi-section-node[data-section-id="custom"]>.cbi-value:not(.hidden):not([data-name="_curve_preview"]){display:grid;grid-template-columns:minmax(0,1fr) minmax(80px,120px);gap:8px;align-items:center}\
.fan-settings .cbi-section-node[data-section-id="custom"] .cbi-value-title{width:auto;padding:0;float:none;overflow-wrap:anywhere}\
.fan-settings .cbi-section-node[data-section-id="custom"] .cbi-value-field{min-width:0;margin:0;padding:0}\
.fan-settings .cbi-section-node[data-section-id="custom"] input{width:100%;min-width:0}\
.fan-settings [data-name="_curve_preview"]:not(.hidden){display:block;margin-top:0}.fan-settings [data-name="_curve_preview"] .cbi-value-field{display:block;width:100%}.fan-settings [data-name="_curve_preview"] .cbi-value-title{display:block;margin-bottom:8px;text-align:start}\
@container (max-width:440px){.fan-settings .fan-curve-table{grid-template-columns:64px 128px 128px;gap:0 12px}}\
@container (max-width:360px){.fan-settings .fan-curve-table{grid-template-columns:52px minmax(0,1fr) minmax(0,1fr);gap:0 8px;width:276px}.fan-settings .fan-curve-table-head{font-size:11px}.fan-settings .fan-curve-row{min-height:56px;padding:8px 0}.fan-settings .fan-curve-row>.cbi-value input{padding-left:8px;padding-right:8px}}\
@container (width < 640px){.fan-settings .cbi-section-node[data-section-id="custom"]{display:flex;flex-direction:column}.fan-settings .cbi-section-node[data-section-id="custom"]>[data-name="_curve_preview"]{order:-1;margin-bottom:16px}}\
@container (640px <= width < 1200px){.fan-settings .cbi-section-node[data-section-id="custom"]{display:grid;grid-template-columns:minmax(0,400px) minmax(0,1fr);column-gap:32px;align-items:start}.fan-settings .cbi-section-node[data-section-id="custom"]>.cbi-value{grid-column:1}.fan-settings .cbi-section-node[data-section-id="custom"]>[data-name="_curve_preview"]{grid-column:2;grid-row:1 / span 10}}\
@container (min-width:1200px){.fan-settings .cbi-section-node[data-section-id="custom"]{display:grid;grid-template-columns:minmax(0,35fr) minmax(0,65fr);column-gap:48px;align-items:start}.fan-settings .cbi-section-node[data-section-id="custom"]>.cbi-value{grid-column:1}.fan-settings .cbi-section-node[data-section-id="custom"]>[data-name="_curve_preview"]{grid-column:2;grid-row:1 / span 10}}\
';

function syncCurveSection(node) {
	var section = node && node.querySelector('.cbi-section-node[data-section-id="custom"]');
	if (!section) return;
	var wrapper = section.parentNode;
	var mode = node.querySelector('[data-name="mode"] select, [data-name="mode"] input');
	var preset = node.querySelector('[data-name="curve_preset"] select, [data-name="curve_preset"] input');
	var visible = !!(mode && preset && mode.value === 'auto' && preset.value === 'custom');
	if (wrapper.hidden !== !visible) wrapper.hidden = !visible;
	wrapper.classList.toggle('hidden', !visible);
	var ariaHidden = visible ? 'false' : 'true';
	if (wrapper.getAttribute('aria-hidden') !== ariaHidden) wrapper.setAttribute('aria-hidden', ariaHidden);
	if (visible) updateCurvePreview(node);
}

function decorateCurveTable(node) {
	var section = node && node.querySelector('.cbi-section-node[data-section-id="custom"]');
	if (!section || section.querySelector('.fan-curve-table')) return;
	var table = E('div', { 'class': 'fan-curve-table', 'role': 'table', 'aria-label': _('Custom fan curve') });
	var header = E('div', { 'class': 'fan-curve-table-head', 'role': 'row' }, [
		E('span', { 'role': 'columnheader' }, ''),
		E('span', { 'role': 'columnheader' }, _('Temperature (°C)')),
		E('span', { 'role': 'columnheader' }, _('PWM (0-255)'))
	]);
	table.appendChild(header);
	for (var i = 1; i <= 5; i++) {
		var temp = section.querySelector('[data-name="point' + i + '_temp"]');
		var pwm = section.querySelector('[data-name="point' + i + '_pwm"]');
		if (!temp || !pwm) return;
		temp.setAttribute('role', 'cell');
		pwm.setAttribute('role', 'cell');
		table.appendChild(E('div', { 'class': 'fan-curve-row', 'role': 'row' }, [
			E('span', { 'class': 'fan-curve-point', 'role': 'rowheader' }, _('Point %d').format(i)), temp, pwm
		]));
	}
	var preview = section.querySelector('[data-name="_curve_preview"]');
	section.insertBefore(table, preview || null);
}

function injectCSS(root) {
	var style = document.createElement('style');
	style.textContent = previewCSS;
	root.prepend(style);
}

return view.extend({
	load: function() { return uci.load('fan'); },

	async handleSaveApply(ev, mode) {
		const map = this.map;
		const active = () => this.map === map && map.root.isConnected && !map.readonly && L.hasViewPermission();
		if (!active()) return;
		await map.save();
		// A late Save may finish after navigation. Do not apply another page's changes.
		if (active()) ui.changes.apply(mode == '0');
	},

	render: function() {
		var map = new form.Map('fan', _('Airoha Fan Settings'), _('Configure fan control mode and speed curves.'));
		this.map = map;
		var parse = map.parse;
		map.parse = function() {
			// Native parse stages each option separately. Validate the active form
			// first so a rejected save cannot leave a partial UCI draft behind.
			if (uci.get('fan', 'settings', '.type') !== 'fancontrol')
				return Promise.reject(new TypeError(_('Fan settings are missing. Restore the fan configuration before saving.')));
			var mode = field('mode', 'settings');
			if (mode !== 'auto' && mode !== 'manual')
				return Promise.reject(new TypeError(_('Option "%s" contains an invalid input value.').format(_('Mode'))));
			if (mode === 'auto' && !validPreset(field('curve_preset', 'settings')))
				return Promise.reject(new TypeError(_('The selected fan curve is missing or invalid. Choose another preset or restore the fan configuration.')));
			for (var section of [settings, curve]) {
				for (var sid of section.cfgsections()) {
					for (const field of section.children) {
						if (field.option === '_curve_preview' || !field.isActive(sid)) continue;
						field.triggerValidation(sid);
						var value = field.formvalue(sid), invalid = !field.isValid(sid);
						if (invalid || (!field.rmempty && !field.optional && (value == null || value == ''))) {
							var title = field.stripTags(field.title).trim() || field.option;
							return Promise.reject(new TypeError(invalid
								? _('Option "%s" contains an invalid input value.').format(title) + ' ' + field.getValidationError(sid)
								: _('Option "%s" must not be empty.').format(title)));
						}
					}
				}
			}
			return parse.call(this);
		};
		// LuCI disables only the clicked action. Keep Save and the asynchronous
		// Reset redraw mutually exclusive so Apply cannot stage a discarded draft.
		var pending = false, reloadRequired = false, save = map.save, reset = map.reset;
		var resetHint = _('Saving was interrupted. Reset to reload the staged fan settings before saving again.');
		function busy() {
			var message = _('Another operation is in progress. Retry later.');
			ui.addNotification(null, E('p', {}, [message]), 'warning');
			return message;
		}
		map.reset = async function() {
			if (pending) { busy(); return; }
			pending = this.root.inert = true;
			try {
				// A rejected UCI save can leave local changes and partially staged
				// remote values. Redrawing cached widgets alone cannot reset either.
				if (reloadRequired) {
					uci.unload('fan');
					await this.load();
				}
				var node = await reset.call(this);
				reloadRequired = false;
				return node;
			}
			catch (error) {
				ui.addNotification(null, E('p', {}, _('Read failed')), 'error');
				throw error;
			}
			finally { pending = this.root.inert = false; }
		};
		map.save = async function(cb, silent) {
			if (pending) throw new Error(busy());
			pending = this.root.inert = true;
			// Own only this map's error dialog; keep native validation and rejection.
			try {
				if (reloadRequired) throw new Error(resetHint);
				var node = await save.call(this, function(result) {
					reloadRequired = true;
					if (typeof cb === 'function') return cb(result);
				}, true);
				reloadRequired = false;
				return node;
			}
			catch (error) {
				var detail = error?.message || String(error);
				if (reloadRequired && detail !== resetHint) detail += '\n' + resetHint;
				if (!silent) ui.showModal(_('Save error'), [
					E('p', {}, [ _('An error occurred while saving the form:') ]),
					E('p', {}, [ E('em', { 'style': 'white-space:pre-wrap' }, [ detail ]) ]),
					E('div', { 'class': 'right' }, [
						E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, [ _('Dismiss') ])
					])
				], 'fan-settings-modal');
				throw error;
			}
			finally { pending = this.root.inert = false; }
		};
		var settings = map.section(form.NamedSection, 'settings', 'fancontrol', _('Control Mode'));
		settings.anonymous = true;

		// Native selects fall back to the first item for an unrecognised saved value.
		function preserveUnknown(option) {
			var renderWidget = option.renderWidget;
			option.renderWidget = function(sid, index, value) {
				var node = renderWidget.apply(this, arguments);
				var select = node.querySelector('select');
				if (value != null && !Array.from(select.options).some(o => o.value === value)) {
					select.appendChild(E('option', { value: '', disabled: true }, [ _('Unknown') ]));
					select.value = '';
				}
				return node;
			};
		}
		var option = settings.option(form.ListValue, 'mode', _('Mode'));
		preserveUnknown(option);
		option.value('auto', _('Automatic (Follow Curve)'));
		option.value('manual', _('Manual (Fixed Speed)'));
		option.default = 'auto';
		option.rmempty = false;

		option = settings.option(form.Value, 'manual_pwm', _('Manual Fan Speed (PWM)'),
			_('Set a fixed PWM value from 0 to 255.') + ' ' + _('Low PWM values, including 0, may stop the fan. Monitor temperatures when using manual mode.'));
		option.datatype = 'and(uinteger,range(0,255))';
		option.default = '127';
		option.validate = function(sectionId, value) {
			return /^(0|[1-9][0-9]*)$/.test(value) && +value <= 255 ||
				_('Enter an integer from 0 to 255 without leading zeros.');
		};
		option.depends('mode', 'manual');
		option.retain = true;
		option.rmempty = false;

		option = settings.option(form.ListValue, 'curve_preset', _('Fan Curve Preset'));
		preserveUnknown(option);
		option.value('quiet', _('Quiet - Low noise priority'));
		option.value('balanced', _('Balanced - Balanced cooling'));
		option.value('performance', _('Performance - Maximum cooling'));
		option.value('custom', _('Custom - Adjust as needed'));
		option.default = 'balanced';
		option.depends('mode', 'auto');
		option.retain = true;
		option.rmempty = false;

		var curve = map.section(form.NamedSection, 'custom', 'curve', _('Custom Curve'));
		curve.anonymous = true;
		curve.addremove = false;
		curve.description = _('Temperatures must increase, PWM must not decrease, and the last point is fixed at full speed.');

		function field(name, section) {
			var options = map.lookupOption(name, section);
			var item = options && options[0];
			var value = item && item.formvalue(section);
			return value != null ? value : uci.get('fan', section, name);
		}

		function validPreset(preset) {
			// The service owns built-ins. Never consult preserved UCI copies.
			if (preset === 'custom') return uci.get('fan', preset, '.type') === 'curve';
			return preset === 'quiet' || preset === 'balanced' || preset === 'performance';
		}

		function validateCurve(sectionId, value) {
			if (field('mode', 'settings') !== 'auto' || field('curve_preset', 'settings') !== 'custom') return true;
			var points = [];
			for (var i = 1; i <= 5; i++) points.push({
				temp: this.option === 'point' + i + '_temp' ? value : field('point' + i + '_temp', sectionId),
				pwm: i === 5 ? '255' : this.option === 'point' + i + '_pwm' ? value : field('point' + i + '_pwm', sectionId)
			});
			return validPoints(points) || _('Temperatures must increase (0-100), PWM must not decrease (0-255), and point 5 is fixed at 255.');
		}

		var defaults = [[40, 40], [50, 65], [60, 110], [70, 175], [80, 255]];
		for (var i = 1; i <= 5; i++) {
			option = curve.option(form.Value, 'point' + i + '_temp', _('Point %d Temperature (°C)').format(i));
			option.datatype = 'and(uinteger,range(0,100))';
			option.default = String(defaults[i - 1][0]);
			option.validate = validateCurve;
			option.depends({ 'fan.settings.mode': 'auto', 'fan.settings.curve_preset': 'custom' });
			option.retain = true;
			option.rmempty = false;

			option = curve.option(form.Value, 'point' + i + '_pwm', _('Point %d PWM (0-255)').format(i));
			option.datatype = 'and(uinteger,range(0,255))';
			option.default = String(defaults[i - 1][1]);
			option.validate = validateCurve;
			option.depends({ 'fan.settings.mode': 'auto', 'fan.settings.curve_preset': 'custom' });
			option.retain = true;
			option.rmempty = false;
			if (i === 5) {
				option.readonly = true;
				option.forcewrite = true;
				option.cfgvalue = function() { return '255'; };
				option.write = function(sectionId) {
					// cfgvalue shows the fixed endpoint, not the strictly validated UCI value.
					if (uci.get('fan', sectionId, 'point5_pwm') !== '255')
						uci.set('fan', sectionId, 'point5_pwm', '255');
				};
			}
		}
		option = curve.option(form.DummyValue, '_curve_preview', _('Curve Preview'));
		option.depends({ 'fan.settings.mode': 'auto', 'fan.settings.curve_preset': 'custom' });
		option.rawhtml = true;
		option.cfgvalue = curvePreview;
		var resize, renderContents = map.renderContents;
		map.renderContents = function() {
			return renderContents.apply(this, arguments).then(function(node) {
				node.classList.add('fan-settings');
				injectCSS(node);
				node.querySelectorAll('[data-name="manual_pwm"] input, [data-name^="point"] input').forEach(function(input) {
					input.inputMode = 'numeric';
				});
				decorateCurveTable(node);
				syncCurveSection(node);
				var table = node.querySelector('.fan-curve-table');
				if (table) table.addEventListener('input', function() {
					// Correcting one point can make other fields valid without editing them.
					curve.children.forEach(function(field) {
						if (field.isActive('custom') && !field.isValid('custom'))
							field.triggerValidation('custom');
					});
				});
				var svg = node && node.querySelector('.fan-curve-preview svg');
				if (resize && resize._fanTarget !== svg) {
					if (resize._fanTarget) resize.disconnect();
					resize._fanTarget = svg;
					if (svg) resize.observe(svg);
				}
				return node;
			});
		};
		return map.render().then(function(node) {
			var refresh = function() { syncCurveSection(node); };
			node.addEventListener('input', refresh);
			node.addEventListener('change', refresh);
			if (typeof ResizeObserver !== 'undefined') {
				resize = new ResizeObserver(function() { if (node.isConnected) refresh(); });
				var svg = node && node.querySelector('.fan-curve-preview svg');
				if (svg) {
					resize._fanTarget = svg;
					resize.observe(svg);
				}
				// Watch the view container only: a document-wide subtree observer
				// fires on every unrelated DOM write, including this form's own.
				var host = node.parentNode || document.getElementById('view') || document.body;
				var removal = new MutationObserver(function() {
					if (node.isConnected) return;
					removal.disconnect();
					resize.disconnect();
					// A native Save can finish by rendering a new SVG after detach.
					resize = null;
				});
				removal.observe(host, { childList: true });
			}
			return node;
		});
	}
});
