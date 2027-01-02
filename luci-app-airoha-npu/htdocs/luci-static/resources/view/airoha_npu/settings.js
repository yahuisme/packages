'use strict';
'require view';
'require form';
'require rpc';
'require ui';

var getStatus = rpc.declare({ object: 'luci.airoha_npu', method: 'getStatus', expect: { '': {} }, reject: true });
var getCpuInfo = rpc.declare({ object: 'luci.airoha_npu', method: 'getCpuInfo', expect: { '': {} }, reject: true });
var getSettings = rpc.declare({ object: 'luci.airoha_npu', method: 'getSettings', expect: { '': {} }, reject: true });
var saveSettings = rpc.declare({ object: 'luci.airoha_npu', method: 'saveSettings', params: ['governor', 'freq', 'expected'], expect: { '': {} }, reject: true });
var applySettings = rpc.declare({ object: 'luci.airoha_npu', method: 'applySettings', params: ['expected'], expect: { '': {} }, reject: true });

var settingsCSS = '\
.npu-settings{container-type:inline-size}@container(max-width:600px){.npu-settings .cbi-value:not(.hidden){display:flex;flex-direction:column;align-items:stretch;gap:8px}.npu-settings .cbi-value > .cbi-value-title{float:none;width:auto;flex:none;text-align:start;padding:0}.npu-settings .cbi-value-field{width:100%;min-width:0;margin:0;padding:0}.npu-settings .cbi-value select{max-width:100%}}\
.npu-settings select,.npu-settings .cbi-input-select{max-width:280px}\
@media(max-width:640px){.npu-settings select,.npu-settings .cbi-input-select{max-width:100%}}\
';

function frequency(value) { return typeof value === 'number' && value > 0 ? (value / 1000) + ' MHz' : _('Unknown'); }
function governorLabel(value) {
	var labels = {
		performance: _('Performance'),
		powersave: _('Power saving'),
		schedutil: _('Scheduler utilization'),
		ondemand: _('On demand'),
		conservative: _('Conservative'),
		userspace: _('Userspace')
	};
	return labels[value] || value;
}

function message(code) {
	var errors = {
		storage: _('Cannot access saved settings. Check storage space and permissions, then refresh.'),
		invalid: _('The requested value is not supported by the kernel or is invalid.'),
		busy: _('Another operation is in progress. Retry later.'),
		unavailable: _('The required system interface is unavailable.'),
		write_failed: _('The change failed. Previous settings were restored.'),
		rollback_failed: _('The change failed and recovery could not be verified. Check the system settings.')
	};
	return Object.prototype.hasOwnProperty.call(errors, code) ? errors[code] : _('The operation failed. Refresh the page and try again.');
}

function readError(result) {
	return result && result.error === 'invalid' ? _('The saved CPU settings could not be read. Ask an administrator to check /etc/airoha-npu/pending.json, then refresh.') : message(result && result.error);
}

return view.extend({
	handleSaveApply: function(ev) {
		return this.settingsMap.save(true);
	},

	load: function() {
		return Promise.all([getCpuInfo(), getStatus(), getSettings()].map(function(p) {
			return p.catch(function() { return null; });
		}));
	},

	render: function(data) {
		var self = this;
		var info = data[0] || {};
		var status = data[1] || {};
		var saved = data[2];
		var baseline = saved && saved.result === 'ok' && saved.pending || {
			governor: status.cpu_governor || '', freq: status.cpu_max_freq ? String(status.cpu_max_freq) : ''
		};

		var words = function(value) { return typeof value === 'string' ? value.trim().split(/\s+/).filter(Boolean) : []; };
		var govList = words(info.governors).filter(function(v) { return /^[a-zA-Z0-9_-]+$/.test(v); });
		var freqList = words(info.frequencies).filter(function(v) { return /^[1-9][0-9]{0,9}$/.test(v); });
		// A runtime reading or retained pending pair is not a writable CPUFreq interface.
		var cpuAvailable = govList.length > 0 && freqList.length > 0 &&
			govList.indexOf(status.cpu_governor) >= 0 && freqList.indexOf(String(status.cpu_max_freq)) >= 0;

		if (!cpuAvailable) {
			delete this.settingsMap;
			this.handleSave = this.handleSaveApply = this.handleReset = null;
			return E('div', {}, [
				E('h2', {}, _('Airoha SoC Settings')),
				E('p', {}, [message(data[0] && data[1] ? 'unavailable' : null)])
			]);
		}

		// A prior failed load may have hidden the prototype's footer actions.
		delete this.handleSave;
		delete this.handleSaveApply;
		delete this.handleReset;
		var settingsState;
		function supported(pair) {
			return govList.indexOf(pair.governor) >= 0 && freqList.indexOf(pair.freq) >= 0;
		}
		function paintSettingsState() {
			if (!settingsState) return;
			var known = saved && saved.result === 'ok' && status && status.cpu_governor && status.cpu_max_freq;
			var matches = known && baseline.governor === status.cpu_governor && baseline.freq === String(status.cpu_max_freq);
			settingsState.hidden = !!matches;
			settingsState.textContent = !known ? _('Settings status unknown.')
				: !supported(baseline) ? _('Saved settings are no longer supported. Select supported values before saving or applying.')
				: matches ? '' : _('Settings pending application.');
		}
		var m, s;
		// NamedSection renders only sections present in the JSON data model.
		m = new form.JSONMap({ cpu: {} }, _('Airoha SoC Settings'),
			_('Adjust CPU governor and maximum frequency. Defaults are restored after reboot.'));
		m.readonly = !L.hasViewPermission() || !saved || saved.result !== 'ok';
		this.settingsMap = m;

		s = m.section(form.NamedSection, 'cpu', 'cpu', _('Kernel CPU Controls'));
		s.anonymous = true;

		function settingOption(name, title, values, label, key) {
			var option = s.option(form.ListValue, name, title);
			values.forEach(function(v) { option.value(v, label(v)); });
			option.default = baseline[key];
			var renderWidget = option.renderWidget;
			option.renderWidget = function() {
				var node = renderWidget.apply(this, arguments), value = baseline[key];
				if (value && values.indexOf(value) < 0) {
					// An absent choice would silently select the first supported one.
					var select = node.querySelector('select');
					select.appendChild(E('option', { value: value, disabled: true }, [label(value)]));
					select.value = value;
				}
				return node;
			};
		}
		settingOption('governor', _('Governor'), govList, governorLabel, 'governor');
		settingOption('frequency', _('Maximum CPU frequency'), freqList, function(v) { return frequency(Number(v)); }, 'freq');

		function getVal(name, section) {
			var opt = m.lookupOption(name, section);
			return opt && opt[0] ? opt[0].formvalue(section) : null;
		}

		var inFlight = null, applying = null, needsRefresh = !saved || saved.result !== 'ok';
		// Native footer buttons capture the map permission at mount.
		var footerReadonly = m.readonly;
		function syncFooter() {
			if (footerReadonly === m.readonly) return;
			var footer = m.root.nextElementSibling;
			if (footer && footer.classList.contains('cbi-page-actions')) footer.replaceWith(self.addFooter());
			footerReadonly = m.readonly;
		}
		if (needsRefresh) refreshNotice(readError(saved), 'error');
		function currentPair(current) {
			return current ? { governor: current.cpu_governor, freq: String(current.cpu_max_freq) } : {};
		}
		function lockInputs() {
			m.readonly = true;
			if (m.root)
				m.root.querySelectorAll('select').forEach(function(select) { select.disabled = true; });
		}
		function lockForRefresh() {
			status = null;
			lockInputs();
			paintSettingsState();
		}
		function setBaseline(result, pair) {
			saved = result;
			baseline = result.pending || pair;
			m.lookupOption('governor', 'cpu')[0].default = baseline.governor;
			m.lookupOption('frequency', 'cpu')[0].default = baseline.freq;
			paintSettingsState();
		}
		function refreshNotice(text, level) {
			ui.addNotification(null, E('p', {}, [text, ' ', E('button', {
				'class': 'cbi-button cbi-button-neutral', type: 'button',
				click: function() { return refresh(); }
			}, _('Refresh current state'))]), level);
		}
		function refresh() {
			if (!needsRefresh || !m.root || !m.root.isConnected) return Promise.resolve();
			if (inFlight) return busyNotice();
			applying = null;
			var failure = message();
			inFlight = Promise.all([getSettings(), getStatus()]).then(function(data) {
				if (!m.root.isConnected) return;
				var pair = currentPair(data[1]);
				if (!data[0] || data[0].result !== 'ok' || !supported(pair)) {
					failure = readError(data[0]);
					throw new Error(failure);
				}
				status = data[1];
				setBaseline(data[0], pair);
				m.readonly = !L.hasViewPermission();
				return reset.call(m).then(function() {
					needsRefresh = false;
					if (m.root.isConnected) {
						syncFooter();
						ui.addNotification(null, E('p', {}, _('Current state refreshed.')), 'info');
					}
				});
			}).catch(function() {
				lockForRefresh();
				if (m.root.isConnected) refreshNotice(failure, 'warning');
			}).finally(function() { inFlight = null; });
			return inFlight;
		}
		function busyNotice() {
			ui.addNotification(null, E('p', {}, [message('busy')]), 'warning');
			return Promise.resolve();
		}
		function finishOperation() {
			m.root.inert = false;
			inFlight = null;
		}
		var reset = m.reset;
		m.reset = function() {
			if (inFlight) return busyNotice();
			if (needsRefresh) { refreshNotice(_('Settings status unknown.'), 'warning'); return Promise.resolve(); }
			// A native Reset leaves the old controls mounted until redraw finishes.
			applying = null;
			m.root.inert = true;
			inFlight = Promise.resolve().then(() => reset.apply(this, arguments)).finally(finishOperation);
			return inFlight;
		};
		m.save = function(apply) {
			if (!m.root.isConnected || !L.hasViewPermission()) return Promise.resolve();
			if (inFlight) return applying === (apply === true) ? inFlight : busyNotice();
			if (needsRefresh) { refreshNotice(_('Settings status unknown.'), 'warning'); return Promise.resolve(); }
			if (m.readonly) return Promise.resolve();
			applying = apply === true;
			var failureMessage = message();
			function fail(code) {
				failureMessage = message(code);
				throw new Error(failureMessage);
			}
			function checkWrite(result) {
				// Either write can conflict with a newer pending pair. Refresh before retry.
				if (result && result.error === 'busy') fail('busy');
				if (result && typeof result.error === 'string' && result.error &&
				    result.error !== 'rollback_failed' && result.result !== 'ok') needsRefresh = false;
				if (!result || result.result !== 'ok') fail(result && result.error);
			}
			var desired = { governor: getVal('governor', 'cpu'), freq: getVal('frequency', 'cpu') };
			m.root.inert = true;
			inFlight = Promise.resolve().then(function() {
				if (!supported(desired))
					fail('invalid');
				needsRefresh = true;
				return saveSettings(desired.governor, desired.freq, JSON.stringify(saved.pending ?? null));
			}).then(checkWrite).then(getSettings).then(function(result) {
				if (!result || result.result !== 'ok') {
					failureMessage = readError(result);
					throw new Error(failureMessage);
				}
				if (!result.pending || result.pending.governor !== desired.governor || result.pending.freq !== desired.freq)
					fail('unavailable');
				needsRefresh = false;
				if (!m.root.isConnected) return;
				// A verified Save advances Reset, not our knowledge of live CPU state.
				if (apply !== true) status = null;
				setBaseline(result);
				if (apply !== true) {
					return getStatus().then(function(current) {
						if (supported(currentPair(current))) status = current;
					}, function() {}).then(paintSettingsState);
				}
				if (!L.hasViewPermission()) fail('unavailable');
				needsRefresh = true;
				return applySettings(JSON.stringify(desired)).then(function(result) {
					checkWrite(result);
					if (!m.root.isConnected) return;
					// The backend already verified both writes. A later status read
					// cannot turn that confirmed Apply into a failed transaction.
					status = null;
					return getStatus().then(function(current) {
						var pair = currentPair(current);
						if (pair.governor === desired.governor && pair.freq === desired.freq) {
							status = current;
							needsRefresh = false;
						}
					}, function() {}).then(paintSettingsState);
				});
			}).then(function() {
				if (!m.root.isConnected) return;
				if (needsRefresh)
					refreshNotice(_('Settings applied, but the current status could not be refreshed.'), 'warning');
				else ui.addNotification(null, E('p', {}, apply === true ? _('Settings applied.') : _('Settings saved.')), 'info');
			}).catch(function(err) {
				if (m.root.isConnected) {
					if (needsRefresh) refreshNotice(failureMessage, 'error');
					else ui.addNotification(null, E('p', {}, [failureMessage]), 'error');
				}
				throw err;
			}).finally(function() {
				finishOperation();
				if (needsRefresh) lockForRefresh();
				if (m.root.isConnected && !L.hasViewPermission()) {
					if (!m.readonly) lockInputs();
					syncFooter();
				}
			});
			return inFlight;
		};

		var renderContents = m.renderContents;
		m.renderContents = function() {
			return renderContents.apply(this, arguments).then(function(node) {
				node.classList.add('npu-settings');
				node.prepend(E('style', {}, settingsCSS));
				settingsState = E('p', { 'class': 'cbi-section-descr', 'data-settings-state': '', role: 'status' });
				node.querySelector('.cbi-map-descr').after(settingsState);
				paintSettingsState();
				return node;
			});
		};
		return m.render();
	}
});
