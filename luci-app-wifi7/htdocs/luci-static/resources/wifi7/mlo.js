'use strict';
'require baseclass';
'require form';
'require dom';
'require uci';
'require ui';
'require poll';
'require rpc';
'require wifi7.telemetry as telemetry';

var callWirelessDevices = rpc.declare({
	object: 'luci-rpc',
	method: 'getWirelessDevices',
	reject: true
});

var revertWireless = rpc.declare({ object: 'uci', method: 'revert', params: ['config'], reject: true });

var mloRefresh = null;
var mloActive = true;

function listValues(value) {
	return L.toArray(value).map(value => String(value).trim()).filter(Boolean);
}

function uniqueValues(value) {
	return Array.from(new Set(listValues(value)));
}

function nextSectionName(prefix) {
	let index = 0;
	let name;

	do {
		name = '%s%d'.format(prefix, index++);
	} while (uci.get('wireless', name) != null);

	return name;
}

function editableSection(sectionId) {
	let section = uci.get('wireless', sectionId) || {};

	return [ 'ap', 'sta' ].includes(section.mode) &&
		[ 'sae', 'sae-mixed', 'psk2', 'psk-mixed', 'owe', 'none' ].includes(section.encryption);
}

function wirelessLink() {
	return E('a', { href: L.url('admin/network/wireless') }, _('Manage in Wireless'));
}

function radioLabel(radio, grouped) {
	let label = [ radio['.name'] ];

	if (radio.band)
		label.push(radio.band);
	if (radio.channel)
		label.push(_('channel %s').format(radio.channel === 'auto' ? _('Auto') : radio.channel));
	if (radio.disabled == '1')
		label.push(_('Disabled'));

	return grouped ? label.map((part, index) => E('span', {}, [ (index ? '· ' : '') + part ])) : label.join(' · ');
}

function radioMap(radios) {
	let result = Object.create(null);

	for (let radio of radios)
		result[radio['.name']] = radio;

	return result;
}

function flattenRuntime(status, hasMloLinks) {
	let runtime = { sections: Object.create(null), activeMldIfnames: [] };

	for (let radioName in status) {
		let radio = status[radioName];

		for (let iface of L.toArray(radio.interfaces)) {
			// Optional when the radio supplies the state; never coerce a malformed flag.
			if (radio.up && 'up' in iface && typeof iface.up !== 'boolean')
				throw new Error('Invalid interface status');
			if (!iface.section)
				continue;

			let section = runtime.sections[iface.section] ||= { up: false };
			let up = radio.up === true && iface.up !== false && !iface.error;
			section.up ||= up;
			if (!up) continue;
			let ifname = iface.ifname || iface.iwinfo?.ifname;
			let named = typeof ifname === 'string' && ifname.trim();
			let linked = named ? hasMloLinks && hasMloLinks(ifname) : null;
			let mldDetected = iface.mld === true || linked ||
				(Array.isArray(iface.mld_links) && iface.mld_links.length > 1) ||
				(Array.isArray(iface.links) && iface.links.length > 1);

			if (linked === null && (mldDetected || iface.config?.mlo_bands))
				runtime.linksUnknown = true;
			if (named && mldDetected && !runtime.activeMldIfnames.includes(ifname))
				runtime.activeMldIfnames.push(ifname);
		}
	}


	runtime.activeMldIfnames.sort(L.naturalCompare);
	return runtime;
}

function fetchRuntime(operation) {
	let readWireless = operation && operation.readWireless;
	// The parent bounds its own refresh; a direct call needs the same guard.
	return (readWireless ? readWireless() : telemetry.guard(callWirelessDevices())).then(function(status) {
		if (!status || typeof status != 'object' || Array.isArray(status) || !Object.keys(status).length ||
			Object.values(status).some(radio => !radio || typeof radio.up != 'boolean' ||
				(radio.up && !Array.isArray(radio.interfaces))))
			throw new Error('Invalid wireless status');
		return flattenRuntime(status, operation && operation.hasMloLinks);
	}).catch(function() {
		return { unknown: true, sections: Object.create(null), activeMldIfnames: [] };
	});
}

function mloSections() {
	return uci.sections('wireless', 'wifi-iface').filter(section => section.mlo == '1');
}

function summary(runtime, radios, node) {
	let sections = mloSections();
	let radioNames = new Set(radios.map(radio => radio['.name']));
	let invalid = sections.filter(section => uniqueValues(section.device).filter(name => radioNames.has(name)).length < 2).length;
	let unknown = runtime.unknown || (runtime.linksUnknown && !runtime.activeMldIfnames.length);
	let state = unknown ? _('Unavailable') : runtime.activeMldIfnames.length ? _('Active') : _('Inactive');
	let detail = unknown ? _('Runtime status unavailable') :
		runtime.activeMldIfnames.length ? runtime.activeMldIfnames.join(', ') : _('No active MLD interface');
	let incomplete = sections.length ? _('%d incomplete').format(invalid) : _('Pending addition');
	let bands = uniqueValues(radios.map(radio => radio.band).filter(Boolean)).join(' / ') || _('Unknown');
	let stateClass = runtime.unknown || !runtime.activeMldIfnames.length ? 'mlo-muted' : 'mlo-active';

	if (node) {
		let values = [ String(sections.length), incomplete, state, detail, String(radios.length), bands ];
		node.querySelectorAll('strong, small').forEach(function(cell, index) {
			if (cell.textContent !== values[index]) cell.textContent = values[index];
		});
		let active = node.children[1].querySelector('strong');
		if (active.className !== stateClass) active.className = stateClass;
		return node;
	}

	return E('div', { class: 'mlo-summary', 'data-mlo-summary-status': '' }, [
		E('div', { class: 'mlo-summary-item' }, [
			E('span', { class: 'wifi7-label' }, _('MLO interfaces')),
			E('strong', {}, String(sections.length)),
			E('small', {}, incomplete)
		]),
		E('div', { class: 'mlo-summary-item' }, [
			E('span', { class: 'wifi7-label' }, _('Active MLD')),
			E('strong', { class: stateClass }, state),
			E('small', {}, [ detail ])
		]),
		E('div', { class: 'mlo-summary-item' }, [
			E('span', { class: 'wifi7-label' }, _('Configured radios')),
			E('strong', {}, String(radios.length)),
			E('small', {}, [ bands ])
		])
	]);
}

function runtimeState(sectionId, runtime, node) {
	let state = runtime.sections[sectionId];
	let stateText = runtime.unknown ? _('Unavailable') : !state ? _('No runtime state') : state.up ? _('Active') : _('Down');
	let stateClass = runtime.unknown || !state || !state.up ? 'mlo-muted' : 'mlo-active';
	if (node) {
		if (node.className !== stateClass) node.className = stateClass;
		if (node.textContent !== stateText) node.textContent = stateText;
		return node;
	}
	return E('span', { class: stateClass, 'data-mlo-runtime-section': sectionId }, stateText);
}

function overviewRadios(sectionId, radiosByName) {
	let section = uci.get('wireless', sectionId) || {};
	let devices = uniqueValues(section.device);
	return E('span', { class: 'mlo-overview-radios' }, devices.length
		? devices.map(device => E('span', {}, radiosByName[device] ? radioLabel(radiosByName[device], true) : [ device ]))
		: _('None'));
}

function overview(sectionId, radiosByName, runtime) {
	let section = uci.get('wireless', sectionId) || {};

	return E('div', { class: 'mlo-overview', 'data-mlo-overview-section': sectionId }, [
		E('span', { class: 'mlo-overview-primary' }, [ section.ssid || _('Unnamed network') ]),
		E('span', {}, [ overviewRadios(sectionId, radiosByName) ]),
		runtimeState(sectionId, runtime)
	]);
}

return baseclass.extend({
	load: function(operation) {
		// LuCI caches even a rejected loadPackage promise. Allow the next tab click to retry.
		let network = uci.load('network').catch(error => {
			uci.unload('network');
			throw error;
		});
		return Promise.all([ uci.load('wireless'), network, fetchRuntime(operation).then(runtime => {
			runtime.sampled = performance.now();
			return runtime;
		}) ]);
	},

	pause: function() {
		mloActive = false;
	},

	resume: function(initial) {
		mloActive = true;
		return mloRefresh ? mloRefresh(initial) : Promise.resolve();
	},

	render: function(data, operation) {
		let runtime = data[2];
		let radios = uci.sections('wireless', 'wifi-device');
		let radiosByName = radioMap(radios);
		let inflight;
		let refresh;
		let map = new form.Map('wireless', null, _('Configured MLO interfaces may be inactive. Active MLD shows running interfaces. See Connected Clients for actual client links.'));
		map.chain('network');
		let actionRoot;
		operation ||= {
			pending: false,
			acquire: function() { if (this.pending) return false; this.pending = true; lockActions(); return true; },
			release: function() { this.pending = false; lockActions(); }
		};
		if (operation.unknownHardware) map.readonly = true;
		operation.lockMlo = lockActions;
		// GridSection inserts a local section before the modal is even rendered.
		// Only native modal Save/Dismiss should resolve that unfinished draft.
		operation.hasUnfinishedAdd = function() { return map.addedSection != null; };
		function blocked() { return operation.pending || !L.hasViewPermission() || map.readonly; }
		function stagingLocked() { return blocked() || operation.stagingReadbackFailed; }
		function showStagingError(modal, message, warning) {
			if (modal) modal.root.prepend(E('p', { class: 'alert-message error', role: 'alert', 'data-wifi7-staging-error': '' }, [message]));
			if (!modal || warning) ui.addNotification(null, E('p', {}, [message]), 'warning');
		}
		function stagingNeedsReview(modal, message) {
			operation.stagingReadbackFailed = true;
			showStagingError(modal, message, true);
		}
		function stagedRefreshFailed(modal) {
			stagingNeedsReview(modal, _('Changes staged, but configuration refresh failed.') + ' ' + _('Reload this page and review pending changes before applying.'));
		}
		function stageChanges(save, modal, isValidationError) {
			let state = uci.state;
			let loaded = state?.values.wireless;
			// LuCI does not expose local delta rollback. Snapshot before native
			// Remove or form parse so earlier wireless drafts can be preserved.
			let snapshot = state && Object.fromEntries(['values', 'creates', 'changes', 'deletes'].map(key => {
				let sections = state[key].wireless;
				return [key, sections && Object.fromEntries(Object.entries(sections).map(([id, value]) =>
					[id, value === true ? true : { ...value }]))];
			}));
			let reachedSave = false;
			return Promise.resolve().then(() => save(() => { reachedSave = true; })).catch(error => {
				if (state && state.values.wireless !== loaded) {
					// Native UCI invalidates the cache after its writes. Don't replay them.
					stagedRefreshFailed(modal);
				} else {
					let validationFailed = isValidationError?.(error);
					if (snapshot && !validationFailed) for (let [key, value] of Object.entries(snapshot)) {
						if (value) state[key].wireless = value;
						else delete state[key].wireless;
					}
					let message = _('Failed to stage MLO changes: %s').format(validationFailed ? error.message : telemetry.errorText(error));
					// One rejected request does not rule out other server-side staging.
					if (reachedSave) stagingNeedsReview(modal, message + ' ' + _('Reload this page and review pending changes before applying.'));
					else showStagingError(modal, message);
				}
				throw error;
			});
		}
		const disabledBeforeLock = new WeakMap();
		function lockActions() {
			let node = actionRoot, locked = stagingLocked();
			if (node) node.querySelectorAll('button').forEach(button => {
				let action = button.getAttribute('data-mlo-action');
				if (action) {
					button.disabled = locked || operation.hasUnfinishedAdd() || (action === 'reset' && !!operation.refreshApplied);
					if (action === 'apply') {
					let label = operation.refreshApplied ? _('Refresh applied configuration') : _('Apply staged changes');
					if (button.textContent !== label) button.textContent = label;
				}
				}
				else if (locked || operation.hasUnfinishedAdd() || operation.refreshApplied) {
					// LuCI disables the source button temporarily while its handler runs.
				if (!disabledBeforeLock.has(button)) disabledBeforeLock.set(button, button.disabled && !button.classList.contains('spinning'));
					button.disabled = true;
				}
				else if (disabledBeforeLock.has(button)) {
					button.disabled = disabledBeforeLock.get(button);
					disabledBeforeLock.delete(button);
				}
			});
		}
		function runAction(reset) {
			let reverted = false;
			lockActions();
			if (stagingLocked() || operation.hasUnfinishedAdd() || !actionRoot.isConnected) return;
			if (operation.refreshApplied ? reset : !window.confirm(reset
				? _('Discard all staged wireless changes and radio drafts?')
				: _('Apply all staged configuration changes? Wireless connections may be interrupted.'))) return;
			if (!operation.acquire()) return;
			return Promise.resolve().then(function() {
				if (operation.refreshApplied) return operation.refreshApplied();
				if (reset) return revertWireless('wireless').then(function() {
					reverted = true;
					return reloadConfiguration(operation.wirelessReverted);
				}).then(function() {
					ui.addNotification(null, E('p', {}, _('Wireless changes reset; radio drafts were discarded.')), 'info');
				});
				return map.save().then(async function() {
					if (!actionRoot.isConnected) return;
					if (map.readonly || !L.hasViewPermission())
						return ui.addNotification(null, E('p', {}, _('Permission denied')), 'warning');
					await uci.apply();
					operation.refreshApplied = function() {
						return reloadConfiguration(operation.wirelessApplied).then(function() {
							ui.addNotification(null, E('p', {}, _('Configuration applied. Runtime status will refresh.')), 'info');
							operation.refreshApplied = null;
						});
					};
					return operation.refreshApplied();
				});
			}).catch(function(error) {
				// Only a definite rejection permits retry. A lost reply may hide a completed revert.
				if (reset && (reverted || ![1, 2, 3, 4, 6, 8].includes(telemetry.ubusCode(error))))
					stagingNeedsReview(null, _('Failed to update configuration: %s').format(telemetry.errorText(error)) + ' ' + _('Reload this page and review pending changes before applying.'));
				else if (operation.refreshApplied)
					ui.addNotification(null, E('p', {}, [_('Configuration applied, but runtime status refresh failed. %s').format(telemetry.errorText(error))]), 'warning');
				else
					ui.addNotification(null, E('p', {}, [ (reset ? _('Failed to update configuration: %s') : _('Failed to apply configuration: %s')).format(telemetry.errorText(error)) ]), 'error');
			}).finally(function() { operation.release(); });
		}
		function reloadConfiguration(syncRadios) {
			uci.unload('wireless');
			return uci.load('wireless').then(function() {
				if (actionRoot.isConnected && syncRadios) return syncRadios();
			}).then(function() { if (actionRoot.isConnected) return map.reset(); });
		}

		let section = map.section(form.GridSection, 'wifi-iface', _('MLO Interfaces'));
		// This embedded section has the same heading level as the radio settings.
		section.hidetitle = true;
		section.renderContents = function() {
			let node = form.GridSection.prototype.renderContents.apply(this, arguments);
			node.prepend(E('h4', {}, this.title));
			return node;
		};
		section.anonymous = true;
		section.addremove = true;
		section.sortable = true;
		section.addbtntitle = _('Add MLO');
		section.modaltitle = _('Edit MLO interface');
		section.cfgsections = function() { return mloSections().map(section => section['.name']); };
		section.sectiontitle = function(sectionId) {
			return '%h'.format(uci.get('wireless', sectionId, 'ssid') || sectionId);
		};
		section.addModalOptions = function(modalSection, sectionId) {
			let modal = modalSection.map, parse = modal.parse;
			let validationError;
			modal.parse = function() {
				// Preflight only this editor, including fields on inactive tabs but
				// not dependency-hidden fields. Native parse still owns all writes.
				for (let option of modalSection.children) {
					if (!option.isActive(sectionId)) continue;
					option.triggerValidation(sectionId);
					let value = option.formvalue(sectionId), invalid = !option.isValid(sectionId);
					if (invalid || (!option.rmempty && !option.optional && (value == null || value == ''))) {
						let title = option.stripTags(option.title).trim() || option.option;
						validationError = new TypeError(invalid
							? _('Option "%s" contains an invalid input value.').format(title) + ' ' + option.getValidationError(sectionId)
							: _('Option "%s" must not be empty.').format(title));
						return Promise.reject(validationError);
					}
				}
				return parse.call(this);
			};
			let nativeSave = modal.save;
			modal.save = function(cb) {
				// Native GridSection swallows save rejections. Catch them at the
				// Map boundary, before native handling can treat the editor as saved.
				this.root.querySelector('[data-wifi7-staging-error]')?.remove();
				validationError = null;
				return stageChanges(markSave => nativeSave.call(this, () => {
					markSave();
					return cb?.();
				}, true), this, error => error === validationError).then(result => {
					this.wifi7Staged = true;
					return result;
				});
			};
		};
		section.handleAdd = function(event) {
			if (event)
				event.preventDefault();
			if (stagingLocked() || operation.hasUnfinishedAdd() || operation.refreshApplied || !actionRoot.isConnected)
				return Promise.resolve();
			return form.GridSection.prototype.handleAdd.call(this, event, nextSectionName('mlo')).catch(function(error) {
				if (section.map.addedSection != null) {
					uci.remove('wireless', section.map.addedSection);
					delete section.map.addedSection;
					if (operation.changed) operation.changed();
					else lockActions();
				}
				throw error;
			});
		};
		section.renderMoreOptionsModal = function(sectionId, event) {
			if (stagingLocked() || operation.refreshApplied || (operation.hasUnfinishedAdd() && this.map.addedSection !== sectionId))
				return Promise.resolve();
			if (this.map.addedSection == sectionId) {
				uci.set('wireless', sectionId, 'mode', 'ap');
				uci.set('wireless', sectionId, 'mlo', '1');
				uci.set('wireless', sectionId, 'encryption', 'sae');
				uci.set('wireless', sectionId, 'ieee80211w', '2');
			}
			if (!editableSection(sectionId)) {
				ui.addNotification(null, E('p', {}, [ _('This mode or encryption is not supported by this editor.'), ' ', wirelessLink() ]));
				return Promise.resolve();
			}
			if (!operation.acquire()) return Promise.resolve();
			return Promise.resolve().then(() => form.GridSection.prototype.renderMoreOptionsModal.call(this, sectionId, event)).then(function(result) {
				let modal = document.querySelector('body.modal-overlay-active > #modal_overlay > .modal.cbi-modal');
				if (modal) {
					modal.classList.add('wifi7-mlo-modal', 'wifi7-modal');
					if (!modal.querySelector('[data-wifi7-modal-style]'))
						modal.appendChild(E('style', { 'data-wifi7-modal-style': '' }, '#modal_overlay > .wifi7-mlo-modal{max-width:calc(100vw - 32px)}.wifi7-mlo-modal input:not([type="checkbox"]),.wifi7-mlo-modal select,.wifi7-mlo-modal .cbi-button{height:32px}.wifi7-mlo-modal .cbi-button{padding-top:0;padding-bottom:0}'));
				}
				return result;
			}).finally(() => operation.release());
		};
		section.renderRowActions = function(sectionId) {
			return this.map.readonly || !editableSection(sectionId)
				? E('td', { class: 'td cbi-section-actions' }, wirelessLink())
				: form.GridSection.prototype.renderRowActions.call(this, sectionId);
		};

		// Guard native staging entry points without replacing native form semantics.
		let nativeCancel = section.handleModalCancel;
		section.handleModalCancel = function(modal, event, isSaving) {
			if (operation.pending && !isSaving) return Promise.resolve();
			try { return nativeCancel.apply(this, arguments); }
			finally {
				if (operation.changed) operation.changed();
				else lockActions();
			}
		};
		section.handleRemove = function(sectionId) {
			if (stagingLocked() || operation.hasUnfinishedAdd() || operation.refreshApplied || !operation.acquire()) return Promise.resolve();
			return stageChanges(markSave => {
				// Keep GridSection's remove-before-save order and native Map redraw.
				map.data.remove(this.uciconfig ?? map.config, sectionId);
				return map.save(markSave, true);
			}).catch(() => {
				// Native click handling re-enables the source button on settlement.
				if (operation.stagingReadbackFailed) window.requestAnimationFrame(lockActions);
			}).finally(() => operation.release());
		};
		let nativeModalSave = section.handleModalSave;
		section.handleModalSave = function() {
			if (stagingLocked() || operation.refreshApplied) return Promise.resolve();
			let editorNode = this.getActiveModalMap();
			let editor = editorNode && dom.findClassInstance(editorNode);
			if (editor?.parent !== map || !operation.acquire()) return Promise.resolve();
			let args = arguments;
			return Promise.resolve().then(() => nativeModalSave.apply(this, args)).then(result => {
				// The native handler also swallows parent load/redraw failures.
				if (editor.wifi7Staged && this.getActiveModalMap() === editor.root)
					stagedRefreshFailed(editor);
				return result;
			}).finally(() => operation.release());
		};
		let nativeSort = section.handleSort;
		section.handleSort = function(event) {
			if (stagingLocked() || operation.hasUnfinishedAdd() || operation.refreshApplied || !operation.acquire()) return;
			try { nativeSort.call(this, event); }
			finally { window.requestAnimationFrame(() => operation.release()); }
		};

		let option = section.option(form.DummyValue, '_overview', _('Interface'));
		option.textvalue = sectionId => overview(sectionId, radiosByName, runtime);

		section.tab('general', _('General'));
		section.tab('security', _('Security'));
		section.tab('advanced', _('Advanced'));

		option = section.taboption('general', form.Flag, 'disabled', _('Enabled'));
		option.enabled = '0'; option.disabled = '1'; option.default = '0'; option.rmempty = false;
		option = section.taboption('general', form.ListValue, 'mode', _('Mode'));
		option.value('ap', _('Access Point')); option.value('sta', _('Client')); option.default = 'ap'; option.rmempty = false;
		option = section.taboption('general', form.MultiValue, 'device', _('Radio devices'), _('Select at least two radios for MLO.'));
		let radioOption = option;
		function refreshRadios(updateEditor) {
			radios = uci.sections('wireless', 'wifi-device');
			radiosByName = radioMap(radios);
			radioOption.keylist = [];
			radioOption.vallist = [];
			for (let radio of radios) radioOption.value(radio['.name'], radioLabel(radio));
			// Update only radio choices in an open native editor, not its draft fields.
			let modalNode = updateEditor && actionRoot && section.getActiveModalMap && section.getActiveModalMap();
			let modal = modalNode && dom.findClassInstance(modalNode);
			for (let iface of modal ? mloSections() : []) {
				let option = modal.lookupOption('device', iface['.name']);
				let widget = option && option[0].getUIElement(iface['.name']);
				if (!widget) continue;
				let selected = widget.getValue();
				widget.clearChoices(true);
				widget.addChoices(radioOption.keylist, radioOption.transformChoices());
				widget.setValue(selected);
			}
			// A radio Apply rereads wireless without redrawing the native Map.
			if (!updateEditor || !actionRoot) return;
			let status = actionRoot.querySelector('[data-mlo-summary-status]');
			if (status) summary(runtime, radios, status);
			for (let node of actionRoot.querySelectorAll('[data-mlo-overview-section]')) {
				let id = node.getAttribute('data-mlo-overview-section');
				let primary = node.querySelector('.mlo-overview-primary');
				let ssid = uci.get('wireless', id, 'ssid') || _('Unnamed network');
				if (primary && primary.textContent !== ssid) primary.textContent = ssid;
				let label = node.querySelector('.mlo-overview-radios');
				if (label) {
					let next = overviewRadios(id, radiosByName);
					label.replaceWith(next);
				}
			}
		}
		operation.refreshMloConfiguration = function() { refreshRadios(true); };
		refreshRadios();
		option.widget = 'select'; option.rmempty = true;
		option.validate = function(sectionId, value) {
			return uniqueValues(value).filter(name => radiosByName[name]).length >= 2 || _('MLO requires at least two radio devices');
		};
		option = section.taboption('general', form.MultiValue, 'network', _('Attached network(s)'));
		for (let network of uci.sections('network', 'interface')) option.value(network['.name']);
		option.widget = 'select'; option.rmempty = true;
		option = section.taboption('general', form.Value, 'ssid', _('SSID'));
		option.datatype = 'maxlength(32)'; option.rmempty = false;
		option = section.taboption('general', form.Flag, 'hidden', _('Hide SSID'));
		option.depends('mode', 'ap');

		option = section.taboption('security', form.ListValue, 'encryption', _('Encryption'));
		option.value('sae', _('WPA3-SAE')); option.value('sae-mixed', _('WPA2/WPA3 mixed'));
		option.value('psk2', _('WPA2-PSK')); option.value('psk-mixed', _('WPA/WPA2 mixed PSK'));
		option.value('owe', _('OWE')); option.value('none', _('No encryption')); option.default = 'sae'; option.rmempty = false;
		option = section.taboption('security', form.Value, 'key', _('Passphrase'));
		option.password = true; option.datatype = 'wpakey'; option.rmempty = false;
		option.validate = function(sectionId, value) {
			let encryption = this.section.children.find(option => option.option == 'encryption').formvalue(sectionId);
			if ([ 'sae', 'sae-mixed' ].includes(encryption) && value.length === 64 && /^[a-fA-F0-9]{64}$/.test(value))
				return _('Enter 8–63 characters for WPA3-SAE.');
			return true;
		};
		for (let encryption of [ 'sae', 'sae-mixed', 'psk2', 'psk-mixed' ]) option.depends('encryption', encryption);
		option = section.taboption('security', form.ListValue, 'ieee80211w', _('802.11w Management Frame Protection'));
		option.value('0', _('Disabled')); option.value('1', _('Optional')); option.value('2', _('Required')); option.default = '2'; option.rmempty = false;
		option.validate = function(sectionId, value) {
			let encryption = this.section.children.find(option => option.option == 'encryption').formvalue(sectionId);
			return [ 'sae', 'owe' ].includes(encryption) && value != '2'
				? _('SAE and OWE require Management Frame Protection: select Required.') : true;
		};
		option.depends('encryption', 'sae-mixed'); option.depends('encryption', 'psk2'); option.depends('encryption', 'psk-mixed');
		option = section.taboption('security', form.ListValue, '_pmf_required', _('802.11w Management Frame Protection'));
		option.value('2', _('Required')); option.readonly = true; option.forcewrite = true; option.rmempty = false;
		option.depends('encryption', 'sae'); option.depends('encryption', 'owe');
		option.cfgvalue = function() { return '2'; };
		option.write = function(sectionId) { uci.set('wireless', sectionId, 'ieee80211w', '2'); };
		option.remove = function() {};

		option = section.taboption('advanced', form.Value, 'ifname', _('Interface name'), _('Optional override.'));
		option.datatype = 'netdevname'; option.placeholder = 'ap-mld0';
		option = section.taboption('advanced', form.Value, 'macaddr', _('MAC address'));
		option.datatype = 'macaddr';
		option = section.taboption('advanced', form.Value, 'bssid', _('BSSID'));
		option.datatype = 'macaddr'; option.depends('mode', 'sta');
		option = section.taboption('advanced', form.Flag, 'wds', _('Enable WDS / 4-address mode'));
		option = section.taboption('advanced', form.Flag, 'uapsd', _('Enable U-APSD'));
		option.depends('mode', 'ap');
		option = section.taboption('advanced', form.Flag, 'ocv', _('Enable OCV'));
		for (let encryption of [ 'sae', 'sae-mixed', 'owe' ]) option.depends('encryption', encryption);
		option = section.taboption('advanced', form.Flag, 'disassoc_low_ack', _('Disassociate on low ACK'));
		option.depends('mode', 'ap');

		for (let child of section.children)
			child.modalonly = child.option != '_overview';

		// Include local presentation in every native Map reset/save redraw.
		map.renderContents = function() {
			refreshRadios();
			return form.Map.prototype.renderContents.apply(this, arguments).then(function(nodes) {
				nodes.classList.add('mlo-map');
				actionRoot = nodes;
				nodes.appendChild(E('style', {}, '.mlo-map .mlo-summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:0 0 16px}.mlo-map .mlo-summary-item{min-width:0;min-height:96px;padding:8px 16px;gap:4px;line-height:1.5;overflow-wrap:anywhere;box-sizing:border-box;border:1px solid var(--cbi-border-color,var(--hairline,#e0e0e0));border-radius:6px;background:var(--cbi-section-bg,transparent);display:flex;flex-direction:column;justify-content:center}.mlo-map .mlo-summary-item strong{font-size:1.125em;font-weight:600}.mlo-map .mlo-summary-item small{font-size:inherit;color:var(--cbi-muted-color,var(--text-muted,inherit));overflow-wrap:anywhere}.mlo-map .mlo-active{color:inherit}.mlo-map .mlo-muted{color:var(--cbi-muted-color,var(--text-muted,inherit))}.mlo-map{container-type:inline-size}.mlo-map .wifi7-save-bar{gap:8px;flex-wrap:wrap}@container(max-width:600px){.mlo-map .cbi-section-table-titles .th:first-child,.mlo-map .cbi-section-table-row > .td:first-child{min-width:104px;width:30%}.mlo-map .cbi-section-actions > div{display:flex;flex-direction:column;gap:8px}.mlo-map .cbi-section-actions .cbi-button{margin:0}.mlo-map .mlo-overview [data-mlo-runtime-section]{white-space:nowrap}}.mlo-map .mlo-overview{display:grid;gap:8px;min-width:0;overflow-wrap:break-word;word-break:keep-all}.mlo-map .mlo-overview-radios{display:grid;gap:4px}.mlo-map .mlo-overview-radios > span{display:flex;flex-wrap:wrap;column-gap:4px}.mlo-map .mlo-overview-radios > span > span{white-space:nowrap}.mlo-map .mlo-overview-primary{overflow-wrap:anywhere}@media(max-width:760px){.mlo-map .mlo-summary{grid-template-columns:1fr}}'));
				nodes.appendChild(E('div', { class: 'wifi7-save-bar' }, [
					E('button', { class: 'cbi-button cbi-button-apply', 'data-mlo-action': 'apply', click: function() { return runAction(false); } }, _('Apply staged changes')),
					E('button', { class: 'cbi-button cbi-button-reset', 'data-mlo-action': 'reset', click: function() { return runAction(true); } }, _('Reset wireless changes'))
				]));
				let description = nodes.querySelector('.cbi-map-descr');
				let status = summary(runtime, radios);
				description && description.parentNode.insertBefore(status, description.nextSibling);
				lockActions();
				return nodes;
			});
		};

		return map.render().then(function(nodes) {
			if (operation.isConnected && !operation.isConnected()) return nodes;
			let seen = false;
			refresh = function(initial) {
				if (!nodes.isConnected) {
					// Ticks may fire between render and mount; only a node that was
					// mounted once can be considered detached.
					if (seen) {
						poll.remove(refresh);
						if (mloRefresh === refresh) mloRefresh = null;
					}
					return Promise.resolve();
				}
				seen = true;
				// Reuse a successful first paint, not a failed read or a tab reentry.
				if (!mloActive || document.visibilityState === 'hidden' ||
					(initial === true && !runtime.unknown && performance.now() - runtime.sampled < 5000))
					return Promise.resolve();
				if (inflight)
					return inflight;
				inflight = fetchRuntime(operation).then(function(nextRuntime) {
					if (!nodes.isConnected || !mloActive || document.visibilityState === 'hidden')
						return;
					runtime = nextRuntime;
					let oldSummary = nodes.querySelector('[data-mlo-summary-status]');
					oldSummary && summary(runtime, radios, oldSummary);
					for (let oldState of nodes.querySelectorAll('[data-mlo-runtime-section]')) {
						let sectionId = oldState.getAttribute('data-mlo-runtime-section');
						runtimeState(sectionId, runtime, oldState);
					}
				}).then(function(result) { inflight = null; return result; }, function(error) { inflight = null; throw error; });
				return inflight;
			};
			mloRefresh = refresh;
			// Polling starts with the render; the first tick already sees a mounted
			// node, so no mount detection (and no document observer) is needed.
			poll.add(refresh, 5);
			let observer = new MutationObserver(function() {
				if (nodes.isConnected) return;
				poll.remove(refresh);
				if (mloRefresh === refresh) mloRefresh = null;
				observer.disconnect();
			});
			// #view also owns nested MLO panes; observe their removal without
			// watching the sidebar or the rest of the document.
			let host = document.getElementById('view');
			observer.observe(host || nodes.parentNode || document.body, { childList: true, subtree: !!host });
			return nodes;
		});
	}
});
