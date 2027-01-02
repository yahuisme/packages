'use strict';
'require view';
'require rpc';
'require ui';
'require form';

var getSettings = rpc.declare({ object: 'luci.airoha_flowsense', method: 'getSettings', reject: true });
var saveSettings = rpc.declare({ object: 'luci.airoha_flowsense', method: 'saveSettings', params: ['hardware', 'vlan', 'pppoe', 'ap', 'target', 'enabled', 'expected'], reject: true });
var applySettings = rpc.declare({ object: 'luci.airoha_flowsense', method: 'applySettings', params: ['expected'], reject: true });
// Acceleration RPC contract: each key is {supported, enabled, configured},
// strictly boolean or null. enabled is runtime readback, configured is the edit
// baseline. Setter parameters are 0/1, or -1 to leave unknown/unsupported keys alone.
var accelerationKeys = ['hardware', 'vlan', 'pppoe', 'ap'];
var getAcceleration = rpc.declare({ object: 'luci.airoha_flowsense', method: 'getAcceleration', reject: true });

function settingsError(code) {
	switch (code) {
	case 'pending_changes': return _('There are pending configuration changes. Apply or revert them before retrying.');
	case 'invalid': return _('Invalid settings. Check your input and try again.');
	case 'busy': return _('Another settings operation is in progress. Try again later.');
	case 'storage': return _('Unable to read or write saved settings. Check storage space and access permissions.');
	case 'prepare': return _('Unable to prepare the configuration update. Check available space and try again.');
	case 'read': return _('Unable to read the current configuration or runtime state. Refresh the page and try again.');
	case 'unsupported': return _('The device does not support this setting, or the relevant system parameters are not writable.');
	case 'ap_requires_vlan': return _('AP compatibility mode requires VLAN acceleration to be enabled.');
	case 'apply': return _('Apply failed; the previous configuration was restored. Check service status and try again.');
	case 'rollback': return _('Apply failed and the previous configuration could not be fully restored. Check the current configuration and service status immediately.');
	case 'probe_service': return _('Probe configuration is already saved, but the service state could not be confirmed. Check the service and retry Apply.');
	default: return _('The operation failed for an unknown reason. Refresh the page and check the system log before retrying.');
	}
}

function text(value) { return typeof value === 'string' ? value : ''; }
function validTarget(value) {
	value = text(value).trim();
	if (!value || value.length > 253 || !/^[a-zA-Z0-9.-]+$/.test(value)) return false;
	if (/^[0-9.]+$/.test(value)) {
		var parts = value.split('.');
		return parts.length === 4 && parts.every(function(part) { return /^(0|[1-9][0-9]*)$/.test(part) && +part <= 255; });
	}
	return value.split('.').every(function(part) { return part.length <= 63 && /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(part); });
}


return view.extend({
	handleSave: function() { return this.saveSettings(false); },
	handleSaveApply: function() { return this.saveSettings(true); },
	handleReset: function() { return this.resetSettings(); },
	load: function() { return Promise.all([getSettings().catch(function() { return null; }), getAcceleration().catch(function() { return null; })]); },

	render: function(initial) {
		var self = this, saved = Array.isArray(initial) ? initial[0] : null;
		var baseline = saved && saved.success === true ? saved.pending : null;
		var pendingRecord = baseline;
		var settingsReady = !!(saved && saved.success === true), monitorState = null;
		var initialAcceleration = Array.isArray(initial) ? initial[1] : null;
		initial = Array.isArray(initial) ? initial[0] : initial;
		var root, target, enabled, accelerationInputs = {}, accelerationState = initialAcceleration || {};
		var accelerationDescriptions = {};
		var accelerationSaving = false, monitorDraft = {}, accelerationDraft = {}, completed = null;
		function remaining(pending) {
			if (!pending || !completed) return pending;
			pending = Object.assign({}, pending);
			// Only discard a completed group from this exact saved request.
			if (completed.acceleration && accelerationKeys.every(function(key) { return pending[key] === completed.desired[key]; }))
				accelerationKeys.forEach(function(key) { pending[key] = -1; });
			if (completed.monitor && pending.enabled === completed.desired.enabled && pending.target === completed.desired.target) { pending.enabled = -1; pending.target = ''; }
			return accelerationKeys.every(function(key) { return pending[key] === -1; }) && pending.enabled === -1 ? null : pending;
		}
		var m = new form.JSONMap({ acceleration: {}, monitor: {} }, _('Airoha FlowSense'), _('Configure acceleration and periodic probes.'));
		m.readonly = !settingsReady || !L.hasViewPermission();
		var section = m.section(form.NamedSection, 'acceleration', 'acceleration', _('Acceleration'));
		var labels = [_('Hardware acceleration'), _('VLAN acceleration'), _('PPPoE acceleration'), _('Bridge compatibility mode')];
		accelerationKeys.forEach(function(key, i) {
			var o = section.option(form.Flag, key, labels[i]);
			o.default = editable(key) && (baseline && baseline[key] !== -1 ? baseline[key] === 1 : accelerationState[key].configured) ? '1' : '0';
			o.readonly = m.readonly || !editable(key);
			o.rmempty = false;
		});
		section = m.section(form.NamedSection, 'monitor', 'monitor', _('Probe Settings'));
		var o = section.option(form.Value, 'target', _('IPv4 address or hostname'));
		o.size = 32;
		o.default = baseline && baseline.enabled !== -1 ? baseline.target : initial && initial.monitor && initial.monitor.target || '';
		o = section.option(form.Flag, 'enabled', _('Enable periodic probes'));
		o.default = (baseline && baseline.enabled !== -1 ? baseline.enabled === 1 : initial && initial.monitor && initial.monitor.enabled) ? '1' : '0';
		o.rmempty = false;
		function editable(key) {
			var state = accelerationState[key];
			return state && state.supported === true && typeof state.enabled === 'boolean' && typeof state.configured === 'boolean';
		}
		function accelerationReadable() {
			return accelerationKeys.every(function(key) { return accelerationState[key].supported === false || editable(key); });
		}
		function readable(pending, unsupported) {
			return (pending.enabled === -1 || !!monitorState) &&
				accelerationKeys.every(function(key, i) {
					if (pending[key] === -1 || editable(key)) return true;
					if (accelerationState[key].supported !== false) return false;
					unsupported.push(labels[i]);
					return true;
				});
		}
		function lockAcceleration() {
			accelerationKeys.forEach(function(key) { accelerationInputs[key].disabled = accelerationSaving || !settingsReady || !L.hasViewPermission() || !editable(key); });
			target.disabled = enabled.disabled = accelerationSaving || !settingsReady || !L.hasViewPermission() || !monitorState;
		}
		function paintAcceleration(data, reset) {
			accelerationKeys.forEach(function(key) {
				var value = data && data[key] || {};
				var state = accelerationState[key] = {};
				['supported', 'enabled', 'configured'].forEach(function(field) { state[field] = typeof value[field] === 'boolean' ? value[field] : null; });
				var input = accelerationInputs[key], canEdit = editable(key);
				var reason = state.supported === false ? _('Unsupported') : !canEdit ? _('Unknown') :
					state.enabled !== state.configured ? _('Current state: %s. Unedited settings are left alone.').format(state.enabled ? _('Enabled') : _('Not enabled')) : '';
				input.title = reason;
				if (reason && !accelerationDescriptions[key]) {
					accelerationDescriptions[key] = E('div', { 'class': 'cbi-value-description' });
					input.closest('.cbi-value-field').appendChild(accelerationDescriptions[key]);
				}
				if (reason) accelerationDescriptions[key].textContent = reason;
				else if (accelerationDescriptions[key]) {
					accelerationDescriptions[key].remove(); delete accelerationDescriptions[key];
				}
				if (reset || state.supported === false) delete accelerationDraft[key];
				var configured = baseline && baseline[key] !== -1 ? baseline[key] === 1 : state.configured;
				input.checked = !!(canEdit && (accelerationDraft[key] ?? configured));
				input.indeterminate = !canEdit;
			});
		}
		function settingsBusy() {
			if (!accelerationSaving) return false;
			ui.addNotification(null, E('p', {}, [settingsError('busy')]), 'warning');
			return true;
		}
		self.resetSettings = function() {
			if (!root.isConnected || !L.hasViewPermission() || settingsBusy() || !settingsReady) return;
			monitorDraft = {}; accelerationDraft = {};
			paintAcceleration(accelerationState, true);
			paintMonitor();
			lockAcceleration();
		};
		function paintMonitor() {
			var saved = baseline && baseline.enabled !== -1 ? baseline : monitorState;
			target.value = monitorState ? (monitorDraft.target ?? saved.target ?? '') : '';
			enabled.checked = !!(monitorState && (monitorDraft.enabled ?? !!saved.enabled));
			enabled.indeterminate = !monitorState;
		}
		function refreshAction() {
			return E('button', { 'class': 'cbi-button cbi-button-neutral', 'type': 'button', 'click': function() { return self.refreshSettings(); } }, _('Refresh current state'));
		}
		function warnRead(data) {
			ui.addNotification(null, E('p', {}, [settingsError(data && data.error || 'read'), ' ', refreshAction()]), 'warning');
		}
		function refreshWarning(code) {
			return E('p', {}, [
				_('Settings were applied, but the current state could not be refreshed. Retry the read without applying again.'), ' ',
				code ? settingsError(code) + ' ' : '', refreshAction()
			]);
		}
		self.refreshSettings = function() {
			if (!root.isConnected || settingsBusy()) return Promise.resolve();
			accelerationSaving = true; lockAcceleration();
			return self.load().then(function(data) {
				if (!root.isConnected) return;
				var ready = !!(data[0] && data[0].success === true);
				// Keep edits across read-only retries, even if a different source fails.
				settingsReady = ready;
				// Native addFooter snapshots Map.readonly, including a failed initial read.
				var readonly = !ready || !L.hasViewPermission();
				if (m.readonly !== readonly) {
					m.readonly = readonly;
					var footer = root.nextElementSibling;
					if (footer && footer.classList.contains('cbi-page-actions')) footer.replaceWith(self.addFooter());
				}
				baseline = ready ? remaining(data[0].pending) : null;
				pendingRecord = ready && data[0].pending;
				paint(data[0]); paintAcceleration(data[1], false);
				if (!ready || !monitorState || !accelerationReadable())
					warnRead(data[0]);
				else ui.addNotification(null, E('p', {}, _('Current state refreshed.')), 'info');
			}).finally(function() { accelerationSaving = false; if (root.isConnected) lockAcceleration(); });
		};
		self.saveSettings = function(apply) {
			if (!root.isConnected || !L.hasViewPermission() || settingsBusy() || !settingsReady) return Promise.resolve();
			var unsupported = [];
			var missingDraft = (!monitorState && Object.keys(monitorDraft).length) ||
				Object.keys(accelerationDraft).some(function(key) { return !editable(key); });
			if (missingDraft || baseline && !readable(baseline, unsupported)) {
				ui.addNotification(null, E('p', {}, [_('Unable to verify saved settings.'), ' ', refreshAction()]), 'error');
				return Promise.resolve();
			}
			var values = accelerationKeys.map(function(key) {
				var state = accelerationState[key], checked = accelerationInputs[key].checked;
				return editable(key) && (baseline && baseline[key] !== -1 || checked !== state.configured ||
					key in accelerationDraft && checked !== state.enabled) ? +checked : -1;
			});
			// AP's effective state includes VLAN on filtering bridges. Carry both
			// visible choices when either changes, including an unchanged AP-off.
			if (values[1] !== -1 || values[3] !== -1) {
				if (editable('vlan')) values[1] = +accelerationInputs.vlan.checked;
				if (editable('ap')) values[3] = +accelerationInputs.ap.checked;
			}
			var desired = {};
			accelerationKeys.forEach(function(key, i) { desired[key] = values[i]; });
			// Explicitly re-enabling an already configured probe can recover a stopped service.
			var monitorChanged = monitorState && (baseline && baseline.enabled !== -1 || target.value.trim() !== (monitorState.target ?? '') ||
				enabled.checked !== monitorState.enabled || enabled.checked && monitorDraft.enabled);
			if (monitorChanged && !validTarget(target.value)) {
				ui.addNotification(null, E('p', {}, _('Enter a valid IPv4 address or hostname.')), 'error');
				return Promise.resolve();
			}
			desired.target = monitorChanged ? target.value.trim() : '';
			desired.enabled = monitorChanged ? +enabled.checked : -1;
			// A checkpoint can still need cleanup even when remaining() hid its applied groups.
			if (!pendingRecord && !monitorChanged && values.every(function(value) { return value === -1; })) {
				ui.addNotification(null, E('p', {}, _('No changes to save or apply.')), 'info');
				return Promise.resolve();
			}
			if (unsupported.length && !window.confirm(_('Remove these unsupported changes from saved settings and continue? %s').format(unsupported.join(', ')))) return Promise.resolve();
			var failureMessage = settingsError(), previousCompletion = completed;
			function fail(message) { failureMessage = message; throw new Error(message); }
			accelerationSaving = true; lockAcceleration();
			return Promise.resolve().then(function() {
				if (!root.isConnected || !L.hasViewPermission()) fail(_('Unable to save settings.'));
				// A lost reply cannot tell us whether staging was replaced.
				settingsReady = false;
				completed = null;
				return saveSettings.apply(null, values.concat([desired.target, desired.enabled, JSON.stringify(pendingRecord ?? null)]));
			}).then(function(result) {
				if (result && result.success === false) {
					settingsReady = result.error !== 'busy';
					completed = previousCompletion;
					fail(settingsError(result.error));
				}
				if (!result || result.success !== true) fail(settingsError());
				if (root.isConnected) return getSettings();
			}).then(function(result) {
				if (!root.isConnected) return;
				if (!result || result.success !== true || !result.pending || !Object.keys(desired).every(function(key) { return result.pending[key] === desired[key]; }))
					fail(result && result.error ? settingsError(result.error) : _('Unable to verify saved settings.'));
				settingsReady = true;
				baseline = pendingRecord = result.pending; monitorDraft = {}; accelerationDraft = {};
				if (!apply) { ui.addNotification(null, E('p', {}, _('Settings saved; not yet applied.')), 'info'); return; }
				if (!L.hasViewPermission()) fail(_('Unable to save settings.'));
				settingsReady = false;
				return applySettings(JSON.stringify(desired)).then(function(result) {
					if (!result || typeof result.success !== 'boolean') fail(settingsError());
					// applySettings already verified live writes. Independent reads
					// cannot undo that commit boundary, including partial completion.
					completed = { desired: desired, acceleration: result.acceleration === 'applied', monitor: result.monitor === 'applied' };
					baseline = remaining(baseline);
					return Promise.all([getAcceleration(), getSettings()].map(function(request) { return request.catch(function() { return null; }); })).then(function(data) {
						if (!root.isConnected) return;
						var checkpoint = result.error === 'storage' && (completed.acceleration || completed.monitor);
						// Don't let another click replace a pending record we could not read.
						settingsReady = !!(data[1] && data[1].success === true);
						baseline = settingsReady ? remaining(data[1].pending) : null;
						pendingRecord = settingsReady && data[1].pending;
						// Losing an unedited control also needs a read-only recovery action.
						var previouslyEditable = accelerationKeys.filter(editable);
						paintAcceleration(data[0], true); paint(data[1]);
						var refreshed = settingsReady && !!data[0] && !!monitorState && previouslyEditable.every(editable);
						var accOK = accelerationKeys.every(function(key) { return desired[key] === -1 || editable(key) && accelerationState[key].configured === !!desired[key] && accelerationState[key].enabled === !!desired[key]; });
						var monOK = desired.enabled === -1 || monitorState && monitorState.target === desired.target && monitorState.enabled === !!desired.enabled;
						if (checkpoint) {
							ui.addNotification(null, E('p', {}, [
								_('Settings were applied, but the pending record could not be updated. Check storage and retry.') + ' ' +
								_('Acceleration') + ': ' + (result.acceleration === 'applied' ? _('Applied') : result.acceleration === 'unchanged' && accOK ? _('Unchanged') : _('Not verified; check current settings.')) + '; ' +
								_('Probe Settings') + ': ' + (result.monitor === 'applied' ? _('Applied') : result.monitor === 'unchanged' && monOK ? _('Unchanged') : _('Not verified; check current settings.')), ' ', !refreshed ? refreshAction() : ''
							]), 'warning'); return;
						}
						if (result.error) {
							ui.addNotification(null, E('p', {}, [settingsError(result.error), !refreshed ? ' ' : '', !refreshed ? refreshAction() : '']), 'error');
							return;
						}
						if (result.success && (!refreshed || !accOK || !monOK || baseline)) {
							ui.addNotification(null, refreshWarning(data[1] && data[1].error), 'warning'); return;
						}
						if (!result.success) {
							ui.addNotification(null, E('p', {}, [
								_('Acceleration') + ': ' + (result.acceleration === 'unchanged' && accOK ? _('Unchanged') : result.acceleration === 'applied' ? _('Applied') : _('Not verified; check current settings.')) + (result.acceleration_error ? ' (' + settingsError(result.acceleration_error) + ')' : '') + '; ' +
								_('Probe Settings') + ': ' + (result.monitor === 'unchanged' && monOK ? _('Unchanged') : result.monitor === 'applied' ? _('Applied') : _('Not verified; check current settings.')) + (result.monitor_error ? ' (' + settingsError(result.monitor_error) + ')' : ''), ' ', !refreshed ? refreshAction() : ''
							]), 'error'); return;
						}
						ui.addNotification(null, E('p', {}, _('Settings saved and applied.')), 'info');
					});
				});
			}).catch(function() {
				// After an uncertain write, use only the next verified staging snapshot.
				if (!settingsReady) { monitorDraft = {}; accelerationDraft = {}; }
				if (root.isConnected) ui.addNotification(null, E('p', {}, [failureMessage, !settingsReady ? ' ' : '', !settingsReady ? refreshAction() : '']), 'error');
			}).finally(function() { accelerationSaving = false; if (root.isConnected) lockAcceleration(); });
		};
		function paint(data) {
			var monitor = data && data.monitor;
			monitorState = monitor && typeof monitor.enabled === 'boolean' &&
				(validTarget(monitor.target) || (!monitor.enabled && monitor.target === null)) ? monitor : null;
			paintMonitor();
		}
		return m.render().then(function(node) {
			root = node; root.classList.add('flowsense-settings');
			root.prepend(E('style', {}, '.flowsense-settings{container-type:inline-size}.flowsense-settings [data-name="target"] input{max-width:100%;box-sizing:border-box}@container(max-width:600px){.flowsense-settings .cbi-value:not(.hidden){display:flex;flex-direction:column;align-items:stretch;gap:8px}.flowsense-settings .cbi-value > .cbi-value-title{float:none;width:auto;flex:none;text-align:start;padding:0}.flowsense-settings .cbi-value-field{width:100%;min-width:0;margin:0;padding:0}}'));
			accelerationKeys.forEach(function(key) { accelerationInputs[key] = root.querySelector('[data-name="' + key + '"] input[type="checkbox"]'); accelerationInputs[key].addEventListener('change', function() { accelerationDraft[key] = this.checked; }); });
			target = root.querySelector('[data-name="target"] input[type="text"]');
			target.maxLength = 253;
			enabled = root.querySelector('[data-name="enabled"] input[type="checkbox"]');
			target.addEventListener('input', function() { monitorDraft.target = this.value; });
			enabled.addEventListener('change', function() { monitorDraft.enabled = this.checked; });
			paint(initial); paintAcceleration(initialAcceleration, true); lockAcceleration();
			if (!settingsReady || !monitorState || !accelerationReadable()) warnRead(saved);
			return root;
		});
	}
});

