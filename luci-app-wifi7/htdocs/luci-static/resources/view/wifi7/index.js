'use strict';
'require view';
'require rpc';
'require uci';
'require ui';
'require poll';
'require wifi7.telemetry as telemetry';
'require wifi7.mlo as mloView';

var boardJSON = rpc.declare({ object: 'luci-rpc', method: 'getBoardJSON', reject: true });
var wireless = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', reject: true });
var devices = rpc.declare({ object: 'iwinfo', method: 'devices', reject: true });
var assoc = rpc.declare({ object: 'iwinfo', method: 'assoclist', params: ['device'], reject: true });
var info = rpc.declare({ object: 'iwinfo', method: 'info', params: ['device'], reject: true });
var probe = rpc.declare({ object: 'file', method: 'exec', params: ['command', 'params'], reject: true });
var frequencies = rpc.declare({ object: 'iwinfo', method: 'freqlist', params: ['device'], expect: { results: [] }, reject: true });
var names = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' }, POWER_MAX = 30;

function settled(promise) {
	return promise.then(function(value) { return { ok: true, value: value }; }, function() { return { ok: false }; });
}
function integer(value) {
	return /^(0|[1-9][0-9]*)$/.test(value || '');
}
function countryCode(value) {
	return (value || '').toUpperCase();
}
function countryChanged(control) {
	return countryCode(control.country.value) !== countryCode(control.original.country);
}
function rate(value) {
	var match = typeof value === 'string' && value.match(/^\s*([\d.]+)\s*Mbit\/s\b/i);
	var mbits = match ? Number(match[1]) : value && typeof value === 'object' ? value.rate / 1000 : NaN;
	return Number.isFinite(mbits) && mbits > 0 ? mbits.toFixed(1).replace(/\.0$/, '') + ' Mbit/s' : '—';
}
function firmwareText(version, ath12k) {
	var pattern = ath12k ? /^([\da-f]+:[\da-f]+:[\da-f]+\.[0-7]): (fw_version .+)$/i : /^(WM|DSP|WA) (Firmware Version: .+)$/;
	var groups = new Map();
	for (var line of version.split('\n')) {
		var match = pattern.exec(line);
		if (!match) return version;
		if (!groups.has(match[2])) groups.set(match[2], []);
		groups.get(match[2]).push(match[1]);
	}
	return Array.from(groups, function([details, devices]) {
		return devices.join(', ') + (ath12k ? ': ' : ' ') + details;
	}).join('\n');
}
// Count associations, not unique clients. Multiple control sockets may
// report the same BSS list; never sum overlapping or incomplete samples.
function associations(status, seen) {
	var total = 0, found = false;
	for (var key in status) {
		var m = /^bss\[(\d+)\]$/.exec(key);
		if (!m) continue;
		found = true;
		var name = status[key], raw = status['num_sta[' + m[1] + ']'];
		if (!name || !/^\d{1,6}$/.test(raw)) return null;
		if (seen[name] != null && seen[name] !== Number(raw)) return null;
		if (seen[name] == null) total += seen[name] = Number(raw);
	}
	return found ? total : null;
}
function mloBands(devices) {
	var groups = [];
	for (var iface in devices) {
		var links = Object.values(devices[iface].links);
		if (links.length < 2) continue;
		var bands = links.map(function(link) { return telemetry.band(link.frequency); });
		if (bands.includes(null)) continue;
		var label = Object.keys(names).filter(function(b) { return bands.includes(b); }).map(function(b) { return names[b]; }).join(' + ');
		if (!groups.includes(label)) groups.push(label);
	}
	return groups.join(' / ') || '—';
}
function radioWidth(mode) {
	var match = /^(?:HT|VHT|HE|EHT)(20|40|80|80\+80|160|320)$/.exec(mode);
	return match ? match[1] + ' MHz' : null;
}
// Reports the link's own label and width; MLO summaries pick the widest one.
function standard(value) {
	var label = '—', width = null, bw;
	if (typeof value === 'string') {
		label = /EHT/.test(value) ? 'Wi-Fi 7' : /HE/.test(value) ? 'Wi-Fi 6' : /VHT/.test(value) ? 'Wi-Fi 5' : /HT|\bMCS\s+\d/.test(value) ? 'Wi-Fi 4' : _('Legacy');
		bw = value.match(/(\d+)\s*MHz/);
		if (bw) width = Number(bw[1]);
	} else if (value) {
		label = value.eht ? 'Wi-Fi 7' : value.he ? 'Wi-Fi 6' : value.vht ? 'Wi-Fi 5' : value.ht ? 'Wi-Fi 4' : _('Legacy');
		if (value.mhz) width = Number(value.mhz);
	}
	if (!Number.isFinite(width) || width <= 0) width = null;
	return { label: width ? label + ' / ' + width + ' MHz' : label, width: width };
}
function select(id, values, current, labels) {
	values = values.slice();
	if (current && values.indexOf(String(current)) < 0) values.push(String(current));
	var el = E('select', { id: id, name: id, 'class': 'cbi-input-select' }, values.map(function(v) {
		return E('option', { value: v }, [labels && labels[v] || (v === 'auto' || v === '' ? _('Auto') : v)]);
	}));
	el.value = current || values[0];
	return el;
}
function restoreSelectValue(input, value) {
	input.value = value;
	if (input.selectedIndex === -1) {
		// Match initial render: preserve a stored value the driver did not list.
		input.appendChild(E('option', { value: value }, [value || _('Auto')]));
		input.value = value;
	}
}
// wifi-detect.uc: modes belong to a wiphy band; ranges belong to the
// hardware radio index (not the wifi-device suffix or array position).
function radioLimits(wlan, radio) {
	var band = typeof radio.band === 'string' && radio.band.toUpperCase();
	var matches = Object.keys(wlan || {}).filter(function(name) {
		var path = wlan[name]?.path;
		return radio.path ? (Array.isArray(path) ? path.includes(radio.path) : path === radio.path) : name === radio.phy;
	});
	if (matches.length !== 1) return null;
	var phy = wlan[matches[0]]?.info;
	if (!phy) return null;
	var ranges;
	if (Array.isArray(phy.radios) && phy.radios.length) {
		var parts = phy.radios.filter(function(part) {
			return part?.bands?.[band] && (radio.radio == null || String(part.index) === radio.radio);
		});
		if (parts.length !== 1) return { modes: [], ranges: [] };
		ranges = parts[0].freq_ranges;
	}
	return { name: matches[0], modes: phy.bands?.[band]?.modes, ranges: ranges };
}
function channelChoices(result, radio, limits) {
	return result && result.ok ? result.value.filter(function(f) {
		if (Array.isArray(limits?.ranges) && !limits.ranges.some(function(range) {
			return Array.isArray(range) && range[0] <= f.mhz * 1000 && f.mhz * 1000 <= range[1];
		})) return false;
		return telemetry.band(f.mhz) === radio.band && !(f.restricted && (!f.flags || f.flags.indexOf('no_ir') !== -1));
	}) : [];
}
// A disabled radio or a custom UCI section name may not resolve in
// iwinfo. Share one fallback per matched wiphy, never across refreshes.
function resolveChannels(result, radio, limits, requests) {
	if (!limits?.name || (result.ok && result.value.some(function(f) { return telemetry.band(f?.mhz) === radio.band; })))
		return Promise.resolve(result);
	return requests[limits.name] ||= settled(telemetry.guard(frequencies(limits.name)));
}
function channelDescription(choices) {
	return choices.length ? _('Channels reported by the driver; current configuration is preserved.') : _('Channel discovery unavailable; only the current setting is preserved.');
}
function channelSelect(id, choices, radio) {
	var labels = Object.create(null);
	var values = choices.map(function(f) {
		var value = String(f.channel);
		// Duplicate channel options keep the first driver's label, as before.
		if (!(value in labels)) labels[value] = f.channel + ' (' + f.mhz + ' MHz)';
		return value;
	});
	return select(id, ['auto'].concat(values), radio.channel || 'auto', labels);
}
function field(label, input, description) {
	return E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title', 'for': input.id }, label),
		E('div', { 'class': 'cbi-value-field' }, [input, description ? E('div', { 'class': 'cbi-value-description' }, description) : '']) ]);
}

return view.extend({
	load: function() {
		return Promise.all([uci.load('wireless').then(function() {
			return Promise.all(uci.sections('wireless', 'wifi-device').map(function(r) {
				var channels = settled(telemetry.guard(frequencies(r['.name'])));
				var capabilities = settled(telemetry.guard(info(r['.name']))).then(function(reply) {
					reply.sampled = performance.now();
					return reply;
				});
				return Promise.all([channels, capabilities]).then(function(result) {
					return { id: r['.name'], radio: r, result: result[0], capabilities: result[1] };
				});
			}));
		}), settled(telemetry.guard(probe('/usr/libexec/wifi7-firmware', [])))]).then(function(data) {
			var firmware = data[1];
			// rpcd omits stdout for an empty probe. A failed probe must not
			// make an SBE1V1K look like an MT7996.
			var version = firmware.ok && firmware.value?.code === 0 && typeof firmware.value.stdout === 'string' ? firmware.value.stdout.trim() : '';
			var ath12k = /^@@ ath12k(?:\n|$)/.test(version);
			var result = { radios: data[0], ath12k: ath12k, version: version.replace(/^@@ ath12k(?:\n|$)/, '') };
			if (!ath12k && version) return result;
			return settled(telemetry.guard(boardJSON())).then(function(board) {
				var model = board.value?.model?.id;
				result.ath12k ||= model === 'askey,sbe1v1k';
				result.unknown = !result.ath12k && !(typeof model === 'string' && /(?:^|,)w1700k$/i.test(model));
				if (!result.ath12k) return result;
				var requests = Object.create(null);
				return Promise.all(result.radios.map(function(item) {
					item.limits = radioLimits(board.value?.wlan, item.radio);
					return resolveChannels(item.result, item.radio, item.limits, requests).then(function(reply) {
						item.result = reply;
					});
				})).then(function() { return result; });
			});
		});
	},
	render: function(data) {
		var radios = uci.sections('wireless', 'wifi-device');
		var radiosById = Object.create(null), uniqueByBand = Object.create(null);
		radios.forEach(function(radio) {
			var id = radio['.name'], band = radio.band;
			radiosById[id] = radio;
			if (band === '2g' || band === '5g' || band === '6g')
				uniqueByBand[band] = band in uniqueByBand ? null : id;
		});
		var cells = Object.create(null), controls = [], previous = Object.create(null), lastSurvey = 0, busy = false, channelLists = Object.create(null), clientNodes = {};
		var wirelessSnapshot, linkDevices;
		var activeTab = 0, pendingClients = { rows: [], empty: _('Client data unavailable') };
		var operation = {
			pending: false,
			unknownHardware: data.unknown,
			// netifd's ucode status carries mlo_bands in config, not an
			// active MLD flag. Require actual iw links on that interface.
			hasMloLinks: function(ifname) {
				if (!data.ath12k) return data.unknown ? null : false;
				var dev = linkDevices?.[ifname];
				return dev ? Object.keys(dev.links).length > 1 : null;
			},
			isConnected: function() { return root && root.isConnected; },
			readWireless: function() {
				return update().then(function() {
					if (!wirelessSnapshot || !wirelessSnapshot.ok) throw new Error('Wireless status unavailable');
					return wirelessSnapshot.value;
				});
			},
			changed: function() { lockControls(); if (operation.lockMlo) operation.lockMlo(); },
			acquire: function() {
				if (data.unknown || operation.pending || !root || !root.isConnected || !L.hasViewPermission()) return false;
				operation.pending = true; operation.changed(); return true;
			},
			wirelessReverted: function() { return syncRadioConfiguration('reset'); },
			wirelessApplied: function() { return syncRadioConfiguration('mlo'); },
			release: function() { operation.pending = false; operation.changed(); }
		};
		data.radios.forEach(function(item) { channelLists[item.id] = item; });
		var notice = E('div', { 'class': 'wifi7-notice', role: 'status' });
		var grid = E('div', { 'class': 'wifi7-grid' });
		var settings = E('div', { 'class': 'cbi-section' });
		if (data.ath12k) settings.appendChild(E('p', { 'class': 'cbi-section-descr' }, _('These radios share one wiphy. Country and TX power settings may affect all bands. The driver and regulatory limits determine actual power.')));
		if (data.unknown) settings.appendChild(E('p', { 'class': 'cbi-section-descr' }, _('Radio hardware could not be identified. Settings are read-only. Reload the page to retry.')));
		else if (!L.hasViewPermission()) settings.appendChild(E('p', { 'class': 'cbi-section-descr' }, _('Read-only access: configuration is visible but cannot be changed.')));
		radios.forEach(function(r) {
			var id = r['.name'], band = r.band, prefix = 'wifi7-' + id + '-';
			var c = cells[id] = {};
			c.arrow = E('span', { 'class': 'wifi7-status-arrow', 'aria-hidden': 'true' });
			c.status = E('span', {}, '—');
			var badge = c.state = E('span', { 'class': 'wifi7-status-badge' }, [c.arrow, c.status]);
			var header = E('div', { 'class': 'wifi7-card-header' }, [
				E('div', { 'class': 'wifi7-card-title' }, [
					E('span', { 'class': 'wifi7-band-name' }, names[band] || id),
					E('span', { 'class': 'wifi7-device-tag' }, id)
				]),
				E('div', { 'class': 'wifi7-status-wrap' }, [
					E('span', { 'class': 'wifi7-status-label' }, _('Status')),
					badge
				])
			]);
			var body = E('div', { 'class': 'wifi7-card-body' });
			[[ 'channel', _('Channel / Bandwidth')], ['power', _('TX Power')], ['util', _('Channel Utilization')],
			 ['frequency', _('Operating frequency')], ['noise', _('Noise floor')], ['count', _('Reported associations')], ['region', _('Driver country code')]].forEach(function(item) {
				c[item[0]] = E('span', { 'class': 'wifi7-value' }, '—');
				body.appendChild(E('div', { 'class': 'wifi7-row' }, [ E('span', { 'class': 'wifi7-label' }, item[1]), c[item[0]] ]));
			});
			grid.appendChild(E('div', { 'class': 'wifi7-card' }, [ header, body ]));
			var enabled = E('input', { type: 'checkbox', id: prefix + 'enabled', name: prefix + 'enabled' });
			enabled.checked = r.disabled !== '1';
			var discovery = channelLists[id], channelResult = discovery && discovery.result;
			var limits = discovery?.limits;
			var choices = channelChoices(channelResult, r, limits);
			var channel = channelSelect(prefix + 'channel', choices, r);
			// iwinfo.info reports supported htmodes (network.WifiDevice.getHTModes).
			var capabilities = discovery && discovery.capabilities;
			var reported = Array.isArray(limits?.modes) ? limits.modes : capabilities?.value?.htmodes;
			var modes = Array.isArray(reported) ? reported.filter(function(mode) {
				if (typeof mode !== 'string') return false;
				if (data.ath12k) {
					// iwinfo may return the union of modes for the entire wiphy.
					if (band === '2g') return /^(NOHT|(HT|HE|EHT)(20|40))$/.test(mode);
					if (band === '6g') return /^(HE|EHT)(20|40|80|160)$/.test(mode) || mode === 'EHT320';
					return band === '5g' && /^(NOHT|HT(20|40)|(VHT|HE|EHT)(20|40|80|160))$/.test(mode);
				}
				var width = Number((mode.match(/(\d+)$/) || [])[1]);
				return (band !== '2g' || width <= 40) && (band === '6g' || width !== 320);
			}) : [];
			if (!r.htmode) modes.unshift('');
			var width = select(prefix + 'width', modes, r.htmode);
			var power = E('input', { id: prefix + 'power', name: prefix + 'power', type: 'number', min: '0', max: String(POWER_MAX), step: '1', value: r.txpower || '', placeholder: _('Auto'), 'class': 'cbi-input-text wifi7-narrow-input' });
			var country = E('input', { id: prefix + 'country', name: prefix + 'country', value: r.country || '', maxlength: '2', pattern: '[A-Za-z0-9]{2}', placeholder: _('Auto'), 'class': 'cbi-input-text wifi7-narrow-input' });

			var box = E('div', { 'class': 'cbi-section-node wifi7-settings-card' }, [ E('h4', {}, id + (names[band] ? ' (' + names[band] + ')' : '')),
				field(_('Enabled'), enabled), field(_('Operating Channel'), channel, channelDescription(choices)),
				field(_('Bandwidth / Mode'), width), field(_('TX Power (dBm)'), power, _('0-%d dBm, leave empty for regulatory auto').format(POWER_MAX)), field(_('Country Code'), country, _('Apply the country change before choosing a channel.')) ]);
			var powerNotice = E('p', { 'class': 'cbi-section-descr', hidden: true });
			box.appendChild(powerNotice);
			var radar = null;
			if (band === '5g' && !data.ath12k && !data.unknown) {
				radar = E('input', { type: 'checkbox', id: prefix + 'radar', name: prefix + 'radar' });
				radar.checked = r.background_radar === '1';
				box.appendChild(field(_('Background Radar'), radar, _('Requires driver support; channel availability checks may still be required.')));
			}
			var control = { original: Object.assign({}, r), id: id, enabled: enabled, hasChannels: !!choices.length, channel: channel, width: width, power: power, country: country, radar: radar, powerNotice: powerNotice };
			country.addEventListener('change', function() {
				if (countryChanged(control)) {
					var affected = data.ath12k ? controls : [control];
					affected.forEach(function(c) { restoreSelectValue(c.channel, c.original.channel || 'auto'); });
				}
				lockControls();
			});
			controls.push(control);
			settings.appendChild(box);
		});
		var version = firmwareText(data.version, data.ath12k);
		var fw = E('span', {}, [version || _('Unavailable')]), dfs = E('span', {}, _('Unknown'));
		if (data.ath12k || version.includes('\n')) fw.style.whiteSpace = 'pre-line';
		var temperature = E('span', {}, '—'), bands = E('span', {}, '—');
		var degrees = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
		function infoRow(label, value) {
			return E('div', { 'class': 'wifi7-info-row' }, [ E('span', { 'class': 'wifi7-info-label' }, label), E('span', { 'class': 'wifi7-info-value' }, value) ]);
		}
		var overview = E('div', {}, [notice, grid, E('div', { 'class': 'cbi-section-node wifi7-system-info' }, [
			infoRow(data.unknown ? _('Firmware') : data.ath12k ? _('ath12k Firmware') : _('MT76 Firmware'), fw),
			infoRow(_('5GHz DFS Status'), dfs),
			infoRow(_('Wireless chipset'), data.unknown ? '—' : data.ath12k ? 'Qualcomm QCN9274 × 3' : 'MediaTek MT7996'),
			infoRow(_('Highest radio temperature'), temperature),
			infoRow(_('Observed MLO bands'), bands)
		]) ]);
		var clients = E('div', { 'class': 'cbi-section' });
		var mlo = E('div', { 'class': 'cbi-section', 'data-wifi7-pane': 'mlo' }, E('div', { 'class': 'cbi-section-descr' }, _('Loading MLO configuration…')));
		var mloLoaded = false, mloLoading = false;
		var download = E('button', { 'class': 'cbi-button', click: function() {
			if (!window.confirm(_('Diagnostic output includes SSIDs and MAC addresses. Review before sharing. Continue?'))) return;
			download.disabled = true;
			return telemetry.guard(probe('/usr/libexec/wifi7-diagnostics', [])).then(function(result) {
				if (result.code !== 0 || !result.stdout) throw new Error(_('Diagnostic collection failed'));
				var url = URL.createObjectURL(new Blob([result.stdout], { type: 'text/plain;charset=utf-8' }));
				var anchor = E('a', { href: url, download: 'wifi7-diagnostics.txt' });
				document.body.appendChild(anchor); anchor.click(); anchor.remove();
				window.setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
			}).catch(function() { ui.addNotification(null, E('p', {}, [_('Diagnostic collection failed')]), 'error'); })
				.finally(function() { download.disabled = false; });
		} }, _('Export wireless diagnostics'));
		overview.appendChild(download);
		var panes = [overview, settings, mlo, clients];
		var nav = E('ul', { 'class': 'cbi-tabmenu' });
		[_('Radio Status'), _('Radio Settings'), _('MLO'), _('Connected Clients')].forEach(function(label, i) {
			panes[i].style.display = i ? 'none' : '';
			nav.appendChild(E('li', { 'class': i ? 'cbi-tab-disabled' : 'cbi-tab' }, E('a', { href: '#', click: function(ev) {
				ev.preventDefault();
				if (activeTab === i && (i !== 2 || mloLoaded)) return;
				activeTab = i;
				if (i === 2) {
					if (mloLoaded)
						mloView.resume();
					else if (!mloLoading) {
						mloLoading = true;
						mloView.load(operation).then(function(data) {
							if (!root.isConnected) return null;
							return mloView.render(data, operation);
						}).then(function(node) {
							// An abandoned parent must not change the singleton's new owner.
							if (!root.isConnected || !node) return;
							mloLoaded = true;
							node.classList.add('wifi7-mlo-content');
							mlo.replaceChildren(node);
							if (activeTab === 2) mloView.resume(true);
							else mloView.pause();
						}, function() {
							if (!root.isConnected) return;
							mlo.replaceChildren(E('div', { 'class': 'cbi-section-descr' }, _('MLO configuration is unavailable.')));
						}).finally(function() { mloLoading = false; });
					}
				} else if (mloLoaded) {
					mloView.pause();
				}
				if (i === 3) renderClients();
				if (i === 0 || i === 3) resumeTelemetry();
				else previous = Object.create(null);
				panes.forEach(function(p, n) { p.style.display = n === i ? '' : 'none'; nav.children[n].className = n === i ? 'cbi-tab' : 'cbi-tab-disabled'; });
			} }, label)));
		});
		var save = E('button', { 'class': 'cbi-button cbi-button-apply', click: function() {
			lockControls();
			if (save.disabled || !root.isConnected) return;
			if (operation.refreshApplied) {
				if (!operation.acquire()) return;
				return operation.refreshApplied().catch(warnApplied).finally(function() { operation.release(); });
			}
			if (controls.some(function(c) {
				if (c.missing) return false;
				// Retain an unchanged integer-shaped legacy value without relaxing
				// the 0–30 dBm contract for any new user input.
				var legacyPower = integer(c.original.txpower) && c.power.value === c.original.txpower;
				if (!c.channel.reportValidity()) return true;
				if (!legacyPower) {
					if (!c.power.reportValidity()) return true;
					var power = c.power.valueAsNumber;
					// Number inputs may accept a fractional value within step tolerance.
					if (c.power.value !== '' && (!Number.isInteger(power) || power < 0 || power > POWER_MAX)) {
						c.power.focus();
						ui.addNotification(null, E('p', {}, _('TX power must be a whole number from 0 to %d dBm.').format(POWER_MAX)), 'error');
						return true;
					}
				}
				return !c.country.reportValidity();
			})) return;
			var changes = [];
			controls.forEach(function(c) {
				if (c.missing) return;
				// HTML accepts exponent and decimal spellings for integral numbers.
				// Serialize only an edited override; preserve legacy values and Auto.
				var power = c.power.value;
				if (power !== '' && power !== c.original.txpower) power = String(c.power.valueAsNumber);
				var values = { disabled: c.enabled.checked ? '0' : '1', channel: c.channel.value,
					htmode: c.width.value, txpower: power, country: countryCode(c.country.value) };
				if (c.radar) values.background_radar = c.radar.checked ? '1' : '0';
				Object.keys(values).forEach(function(key) {
					var original = c.original[key] || (key === 'disabled' || key === 'background_radar' ? '0' : key === 'channel' ? 'auto' : '');
					if (key === 'country') original = countryCode(original);
					var pending = c.pending && c.pending.has(key);
					if (values[key] !== original || pending)
						changes.push({ id: c.id, key: key, value: values[key] === original ? (c.original[key] || '') : values[key] });
				});
			});
			if (!changes.length) return;
			if (!window.confirm(_('Apply all staged configuration changes? Wireless connections may be interrupted.'))) return;
			if (!operation.acquire()) return;
			changes.forEach(function(change) {
				// Failed applies may leave server-side deltas; overwrite them on retry.
				var control = controls.find(function(c) { return c.id === change.id; });
				if (!control.pending) control.pending = new Set();
				control.pending.add(change.key);
				if (change.value) uci.set('wireless', change.id, change.key, change.value);
				else uci.unset('wireless', change.id, change.key);
			});
			lockControls();
			return uci.save().catch(async function(err) {
				// A lost set reply can hide a staged override; a failed readback
				// leaves no base at all. Retry edits against the session's actual values.
				uci.unload('wireless');
				try { await uci.load('wireless'); }
				catch (readError) {
					operation.stagingReadbackFailed = true;
					throw readError;
				}
				throw err;
			}).then(async function() {
				// Save may outlive this page. Keep staging, but don't apply it globally.
				if (!root.isConnected) return;
				if (!L.hasViewPermission())
					return ui.addNotification(null, E('p', {}, _('Permission denied')), 'warning');
				await uci.apply();
				// After confirmation, a retry must only reread, never save or apply.
				controls.forEach(function(c) { c.pending = null; });
				operation.refreshApplied = refreshApplied;
				return refreshApplied();
			}).catch(function(err) {
				if (operation.stagingReadbackFailed)
					ui.addNotification(null, E('p', {}, [_('Reload this page and review pending changes before applying.')]), 'warning');
				else if (operation.refreshApplied) warnApplied(err);
				else ui.addNotification(null, E('p', {}, [_('Failed to apply configuration: %s').format(telemetry.errorText(err))]), 'error');
			}).finally(function() { operation.release(); });
		} }, _('Save & Apply'));
		settings.appendChild(E('div', { 'class': 'wifi7-save-bar' }, save));
		function warnApplied(err) {
			ui.addNotification(null, E('p', {}, [_('Configuration applied, but runtime status refresh failed. %s').format(telemetry.errorText(err))]), 'warning');
		}
		function refreshApplied() {
			uci.unload('wireless');
			return uci.load('wireless').then(function() {
				if (!root.isConnected) return;
				if (operation.refreshMloConfiguration) operation.refreshMloConfiguration();
				return syncRadioConfiguration('radio');
			}).then(function() {
				if (!root.isConnected) return;
				ui.addNotification(null, E('p', {}, _('Configuration applied. Runtime status will refresh.')), 'info');
				return update();
			}).then(function() { operation.refreshApplied = null; });
		}
		function syncRadioConfiguration(source) {
			var preserveDrafts = source === 'mlo';
			var fresh = uci.sections('wireless', 'wifi-device');
			var requests = Object.create(null);
			var sharedChange = data.ath12k && controls.some(function(c) {
				var next = fresh.find(function(r) { return r['.name'] === c.id; });
				return next && countryCode(c.original.country) !== countryCode(next.country);
			});
			return Promise.all(controls.map(function(c) {
				var original = fresh.find(function(r) { return r['.name'] === c.id; });
				c.missing = !original;
				if (!original) return;
				var old = c.original, changedCountry = sharedChange || countryCode(old.country) !== countryCode(original.country);
				var channelDraft = preserveDrafts && c.channel.value !== (old.channel || 'auto') ? c.channel.value : null;
				c.original = Object.assign({}, original);
				c.pending = null;
				if (!preserveDrafts || c.enabled.checked === (old.disabled !== '1')) c.enabled.checked = original.disabled !== '1';
				if (!changedCountry) restoreSelectValue(c.channel, channelDraft || original.channel || 'auto');
				if (!preserveDrafts || c.width.value === (old.htmode || '')) restoreSelectValue(c.width, original.htmode || '');
				if (!preserveDrafts || c.power.value === (old.txpower || '')) c.power.value = original.txpower || '';
				if (!preserveDrafts || c.country.value === (old.country || '')) c.country.value = original.country || '';
				if (c.radar && (!preserveDrafts || c.radar.checked === (old.background_radar === '1'))) c.radar.checked = original.background_radar === '1';
				var enabledChanged = (old.disabled === '1') !== (original.disabled === '1');
				if (!changedCountry && !enabledChanged && (source === 'reset' || c.hasChannels)) return;
				var limits = channelLists[c.id]?.limits;
				return settled(telemetry.guard(frequencies(c.id))).then(function(result) {
					return resolveChannels(result, original, limits, requests);
				}).then(function(result) {
					var choices = channelChoices(result, original, limits);
					c.hasChannels = !!choices.length;
					var replacement = channelSelect(c.channel.id, choices, original);
					c.channel.replaceChildren.apply(c.channel, Array.from(replacement.options));
					text(c.channel.nextElementSibling, channelDescription(choices));
					// A country change invalidates choices from the old regulatory list.
					if (channelDraft && !changedCountry) return restoreSelectValue(c.channel, channelDraft);
					c.channel.value = channelDraft && Array.from(c.channel.options).some(function(o) { return o.value === channelDraft; }) ? channelDraft : original.channel || 'auto';
				});
			}));
		}
		function lockControls() {
			var readonly = data.unknown || !L.hasViewPermission();
			var sharedChange = data.ath12k && controls.some(countryChanged);
			var editingLocked = operation.pending || operation.refreshApplied || operation.stagingReadbackFailed || readonly;
			save.disabled = !!(operation.pending || operation.stagingReadbackFailed || readonly || (operation.hasUnfinishedAdd && operation.hasUnfinishedAdd()));
			text(save, operation.refreshApplied ? _('Refresh applied configuration') : _('Save & Apply'));
			controls.forEach(function(c) {
				['enabled', 'channel', 'width', 'power', 'country', 'radar'].forEach(function(key) { if (c[key]) c[key].disabled = editingLocked || c.missing; });
				var legacyPower = integer(c.original.txpower) && Number(c.original.txpower) > POWER_MAX;
				c.powerNotice.hidden = !legacyPower;
				c.powerNotice.textContent = legacyPower ? _('Existing power outside 0–30 dBm is retained unchanged. Use Wireless to manage it, or enter a new value within this range.') : '';
				c.channel.disabled = editingLocked || c.missing || sharedChange || countryChanged(c);
			});
		}

		lockControls();

		function resumeTelemetry() {
			if (!root.isConnected || document.visibilityState === 'hidden' || activeTab === 1) return;
			if (activeTab === 2) return mloLoaded && mloView.resume();
			if (!busy) return update();
			// Share a pending snapshot. Only resample if it lacked this pane's data.
			var tab = activeTab;
			return busy.then(function(sample) {
				if (tab === activeTab && (sample === 2 || (tab === 3 && sample !== 3))) return update();
			});
		}

		function update(initial) {
			if (activeTab === 1 || (!initial && !root.isConnected) || document.visibilityState === 'hidden') return Promise.resolve();
			if (busy) return busy;
			var includeClients = activeTab === 3, mloOnly = activeTab === 2;
			var collector = mloOnly ? '/usr/libexec/wifi7-status-links' : includeClients ? '/usr/libexec/wifi7-status' : '/usr/libexec/wifi7-status-summary';
			var sampled = performance.now();
			var clientsSkipped = !includeClients, clientReadFinished = false;
			busy = Promise.all([
				settled(telemetry.guard(wireless())),
				includeClients ? settled(telemetry.guard(devices().then(function(reply) {
					// The guard bounds the caller, but does not cancel the RPC.
					if (clientReadFinished) return [];
					// Enumeration may finish after the client tab is no longer visible.
					if (!root.isConnected || activeTab !== 3 || document.visibilityState === 'hidden') {
						clientsSkipped = true;
						return [];
					}
					if (!Array.isArray(reply?.devices)) throw new Error('Device enumeration unavailable');
					return Promise.all(Array.from(new Set(reply.devices)).map(function(d) {
						return Promise.all([settled(assoc(d)), settled(info(d))]).then(function(r) { return { name: d, stations: r[0], info: r[1] }; });
					}));
				})).finally(function() { clientReadFinished = true; })) : Promise.resolve({ ok: true, value: [] }),
				mloOnly && !data.ath12k ? null : settled(telemetry.guard(probe(collector, []))),
				mloOnly ? null : Promise.all(radios.map(function(r) {
					var id = r['.name'], cached = initial && channelLists[id]?.capabilities;
					return cached?.ok && cached.value?.frequency && performance.now() - cached.sampled < 5000
						? cached : settled(telemetry.guard(info(id)));
				}))
			]).then(function(result) {
				if (!root || !root.isConnected || document.visibilityState === 'hidden') return;
				wirelessSnapshot = result[0];
				var runtime = result[0], native = result[1], shell = result[2], radioInfo = result[3];
				if (!shell) return;
				var parsed = telemetry.parse(shell.ok && shell.value.code === 0 ? shell.value.stdout : '');
				linkDevices = parsed.devices;
				if (mloOnly || activeTab === 1 || activeTab === 2) return;
				// Do not average utilization over missed polls or a suspended page.
				if (sampled - lastSurvey > 10000) previous = Object.create(null);
				lastSurvey = sampled;
				var ifaceInfo = Object.create(null);
				var ssids = Object.create(null), ifaceRadio = Object.create(null), runtimeRadios = Object.create(null), nativeByName = Object.create(null), stats = Object.create(null), rows = [], nextPrevious = Object.create(null);
				if (runtime.ok && runtime.value && typeof runtime.value === 'object' && !Array.isArray(runtime.value)) {
					Object.keys(runtime.value).forEach(function(id) {
						var radio = runtime.value[id];
						if (!radio || typeof radio.up !== 'boolean') return;
						runtimeRadios[id] = radio;
						(Array.isArray(radio.interfaces) ? radio.interfaces : []).forEach(function(iface) {
							var ifname = iface && (iface.ifname || (iface.iwinfo || {}).ifname);
							if (!ifname) return;
							// Only ordinary, uniquely mapped interfaces may disambiguate a band.
							var mld = iface.mld === true || (iface.mld_links || []).length > 1 || (iface.links || []).length > 1 ||
								(iface.config || {}).mlo === '1' || uci.get('wireless', iface.section, 'mlo') === '1';
							ifaceRadio[ifname] = mld || (ifname in ifaceRadio && ifaceRadio[ifname] !== id) ? null : id;
							if (data.ath12k && radio.up && iface.up !== false && !iface.error && iface.iwinfo)
								ifaceInfo[ifname] = iface.iwinfo;
							ssids[ifname] = (iface.config || {}).ssid || uci.get('wireless', iface.section, 'ssid') || '';
						});
					});
				}
				if (native.ok) native.value.forEach(function(n) { nativeByName[n.name] = n; });
				radios.forEach(function(r) { stats[r['.name']] = { util: null, current: null }; });
				function radioFor(iface, frequency) {
					var b = telemetry.band(frequency);
					if (!b) return null;
					// A shared wiphy may report another band's link under this parent.
					if (uniqueByBand[b] != null) return uniqueByBand[b];
					var mapped = ifaceRadio[iface], radio = mapped != null && radiosById[mapped];
					return radio && radio.band === b && !Object.keys((parsed.devices[iface] || {}).links || {}).length ? mapped : null;
				}
				var ifaces = Array.from(new Set(Object.keys(parsed.devices).concat(Object.keys(parsed.surveys), Object.keys(nativeByName), Object.keys(ifaceRadio))));
				var anyKnown = false, anyFailed = false;
				ifaces.forEach(function(iface) {
					var n = nativeByName[iface], dev = parsed.devices[iface] || {}, ni = n && n.info.ok ? n.info.value : {};
					// iwinfo can repeat the first wiphy interface under another
					// radio. Never graft its width or power onto a different link.
					if (data.ath12k) {
						var owner = radiosById[ifaceRadio[iface]];
						var matches = function(value) {
							return owner && telemetry.band(value?.frequency) === owner.band &&
								(!dev.frequency || value.frequency === dev.frequency) && !Object.keys(dev.links || {}).length;
						};
						if (!matches(ni)) ni = matches(ifaceInfo[iface]) ? ifaceInfo[iface] : {};
					}
					else if (dev.frequency && ni.frequency !== dev.frequency) ni = {};
					var frequency = dev.frequency || ni.frequency;
					function measurement(value, fallback) {
						var r = radioFor(iface, value.frequency);
						if (r && value.frequency && (!fallback || !stats[r].current)) stats[r].current = value;
					}
					// A later iwinfo-only BSS must not overwrite an iw link on the same band.
					measurement(Object.assign({}, ni, { width: radioWidth(ni.htmode) }, dev), data.ath12k && !dev.frequency);
					Object.keys(dev.links || {}).forEach(function(lid) { measurement(dev.links[lid]); });
					(parsed.surveys[iface] || []).forEach(function(s) {
						var r = radioFor(iface, s.frequency);
						if (!r || runtimeRadios[r]?.up === false) return;
						if (s.noise != null) {
							stats[r].noise ||= Object.create(null);
							stats[r].noise[s.frequency] = s.noise;
						}
						if (s.active == null || s.busy == null) return;
						// A reused interface name can move between same-band radios.
						var key = r + '/' + iface + ':' + s.frequency;
						// A new or reset BSS has no delta; keep this tick's valid reading.
						var utilization = telemetry.delta(s, previous[key]);
						if (utilization != null) {
							// Another interface or iwinfo may establish the current frequency later.
							var radioStats = stats[r];
							(radioStats.surveyUtil ||= Object.create(null))[s.frequency] = utilization;
							if (!radioStats.current) radioStats.util = utilization;
						}
						nextPrevious[key] = s;
					});
					if (clientsSkipped) return;
					var merged = {};
					var nativeRows = n && n.stations.ok && n.stations.value?.results;
					var nativeComplete = Array.isArray(nativeRows);
					if (nativeComplete) nativeRows.forEach(function(s) {
						if (!s || typeof s.mac !== 'string' || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(s.mac)) {
							nativeComplete = false;
							return;
						}
						merged[s.mac.toLowerCase()] = { mac: s.mac, signal: s.signal, tx: s.tx, rx: s.rx, connected: s.connected_time, links: {} };
					});
					var known = iface in parsed.stations || (nativeComplete && !Object.keys(dev.links || {}).length);
					anyKnown = anyKnown || known; anyFailed = anyFailed || !known;
					(parsed.stations[iface] || []).forEach(function(s) {
						var old = merged[s.mac] || {};
						if (s.signal == null) s.signal = old.signal;
						merged[s.mac] = Object.assign(old, s);
					});
					Object.keys(merged).forEach(function(mac) {
						var s = merged[mac], linkIds = Object.keys(s.links || {});
						function row(value, lid) {
							var f = lid != null ? ((dev.links || {})[lid] || {}).frequency : linkIds.length ? null : frequency, b = telemetry.band(f);
							var phy = standard(value.tx || value.rx), widest = phy;
						if (lid != null && value.tx && value.rx) {
							var rxPhy = standard(value.rx);
							if (rxPhy.width != null && (phy.width == null || rxPhy.width > phy.width)) widest = rxPhy;
						}
							rows.push({ clientKey: iface + '/' + mac, linkKey: lid == null ? 'station' : String(lid), ssid: ssids[iface] || '',
								label: iface + (lid != null ? ' / MLO ' + lid : '') + ' (' + (names[b] || _('Unknown')) + ')', mac: mac,
								standard: phy.label, summary: widest, signal: value.signal < 0 ? value.signal + ' dBm' : '—',
								tx: rate(value.tx), rx: rate(value.rx), connected: s.connected != null ? s.connected + ' s' : '—' });
						}

						if (linkIds.length) linkIds.forEach(function(lid) { row(s.links[lid], lid); }); else row(s, null);
					});
				});
				radioInfo.forEach(function(result, index) {
					var value = result.ok ? result.value : {};
					var id = radios[index]['.name'];
					// Single-wiphy drivers may repeat another band's data for every radio.
					// Keep frequency-attributed interface/MLO readings ahead of this fallback.
					if (runtimeRadios[id]?.up === false || (data.ath12k && uniqueByBand[radios[index].band] !== id)) return;
					if (!stats[id].current && telemetry.band(value.frequency) === radios[index].band)
						stats[id].current = Object.assign({}, value, { width: radioWidth(value.htmode) });
					if (value.frequency && stats[id].current?.frequency === value.frequency)
						stats[id].info = value;
				});
				previous = nextPrevious;
				parsed.hostapd.forEach(function(h) {
					var r = radioFor(h.socket, h.freq), u = telemetry.utilization(h.chan_util_avg);
					if (!r) return;
					var s = stats[r];
					if (u != null && (!s.current || Number(h.freq) === s.current.frequency)) s.hostapdUtil = u;
					if (h.state !== 'ENABLED' || Number(h.freq) !== s.current?.frequency || s.count === null) return;
					var count = associations(h, s.seen ||= Object.create(null));
					s.count = count == null ? null : (s.count || 0) + count;
				});
				var peak = data.unknown ? null : parsed.temperatures[data.ath12k ? 'ath12k' : 'mt76'];
				text(temperature, Number.isFinite(peak) ? degrees.format(peak / 1000) + ' °C' : '—');
				text(bands, mloBands(parsed.devices));
				radios.forEach(function(r) {
					var id = r['.name'], d = runtimeRadios[id];
					paintRadio(cells[id], d ? d.up : null, stats[id]);
				});
				var state = telemetry.dfs(parsed.hostapd);
				var remaining = parsed.hostapd.filter(function(h) { return telemetry.band(h.freq) === '5g' && h.state === 'DFS'; }).map(function(h) { return /^\d+$/.test(h.cac_time_left_seconds || '') ? Number(h.cac_time_left_seconds) : null; });
				text(dfs, state === 'cac' ? _('DFS CAC in progress') + (remaining.length && remaining.every(function(n) { return n !== null; }) ? ' · ' + _('%d seconds remaining').format(Math.max.apply(null, remaining)) : '') : state === 'active' ? _('Operating') : _('Unknown'));
				text(notice, '');
				if (!clientsSkipped) {
					var noInterfaces = !ifaces.length && native.ok && parsed.devicesAvailable;
					pendingClients = { rows: rows, incomplete: anyFailed, empty: noInterfaces || anyKnown && !anyFailed ? _('No connected clients') : _('Client data unavailable') };
					if (activeTab === 3) renderClients();
				}
			}).catch(function() {
				linkDevices = null;
				if (mloOnly || activeTab === 1 || activeTab === 2 || !root.isConnected || document.visibilityState === 'hidden') return;
				previous = Object.create(null);
				text(notice, _('Telemetry update failed'));
				Object.keys(cells).forEach(function(id) { paintRadio(cells[id], null); });
				text(dfs, _('Unknown'));
				text(temperature, '—');
				text(bands, '—');
				if (!clientsSkipped) {
					pendingClients = { rows: [], empty: _('Client data unavailable') };
					if (activeTab === 3) renderClients();
				}
			}).then(function() { return mloOnly ? 2 : clientsSkipped ? 0 : 3; }).finally(function() { busy = null; });
			return busy;
		}
		var clientSummary = E('div', { 'class': 'cbi-section-descr' });
		function text(node, value) {
			if (node.textContent !== value) node.textContent = value;
		}
		function paintRadio(c, up, stats) {
			text(c.arrow, up === true ? '↑' : up === false ? '↓' : '—');
			text(c.status, up === true ? _('Enabled') : up === false ? _('Disabled') : _('Unknown'));
			var cls = 'wifi7-status-badge' + (up === true ? ' wifi7-badge-up' : up === false ? ' wifi7-badge-disabled' : '');
			if (c.state.className !== cls) c.state.className = cls;
			if (up === false) stats = null;
			var current = stats?.current;
			// Without a known channel, retain the survey-only fallback.
			var util = stats?.hostapdUtil ?? (current ? stats.surveyUtil?.[current.frequency] : stats?.util);
			text(c.util, util == null ? '—' : util + '%');
			text(c.channel, current && current.channel ? current.channel + ' / ' + (current.width || '—') : '—');
			text(c.power, current && current.txpower != null ? current.txpower + ' dBm' : '—');
			var freq = current?.frequency;
			var noise = stats?.noise?.[freq] ?? stats?.info?.noise ?? current?.noise;
			var country = stats?.info?.country || current?.country;
			text(c.frequency, Number.isInteger(freq) ? freq + ' MHz' : '—');
			text(c.noise, freq && Number.isInteger(noise) && noise >= -128 && noise < 0 ? noise + ' dBm' : '—');
			text(c.count, freq && stats.count != null ? String(stats.count) : '—');
			text(c.region, freq && typeof country === 'string' && /^(?:[A-Z]{2}|00)$/.test(country) ? country : '—');
		}
		function renderClients() {
			if (!pendingClients) return;
			var groups = {};
			pendingClients.rows.forEach(function(row) { (groups[row.clientKey] || (groups[row.clientKey] = [])).push(row); });
			var keys = Object.keys(groups);
			if (!clientSummary.parentNode) clients.appendChild(clientSummary);
			text(clientSummary, keys.length ? (pendingClients.incomplete ? _('%d detected (client count incomplete)').format(keys.length)
				: keys.length === 1 ? _('1 client') : _('%d clients').format(keys.length)) : pendingClients.empty);
			Object.keys(clientNodes).forEach(function(key) {
				if (!groups[key]) { clientNodes[key].detail.remove(); delete clientNodes[key]; }
			});
			keys.forEach(function(key) {
				var entries = groups[key], first = entries[0], node = clientNodes[key];
				// Fold to the widest link; the first one may be the slowest band.
				var primary = first.summary, linkKeys = entries.length > 1 ? new Set([first.linkKey]) : null;
				for (var i = 1; i < entries.length; i++) {
					var phy = entries[i].summary;
					if (phy.width != null && (primary.width == null || phy.width > primary.width)) primary = phy;
					linkKeys.add(entries[i].linkKey);
				}
				if (!node) {
					var summary = E('summary', { 'class': 'wifi7-client-summary' });
					var detail = E('details', { 'class': 'cbi-section-node wifi7-client-details', 'data-client': key }, summary);
					node = clientNodes[key] = { detail: detail, summary: summary, links: {} };
					clients.appendChild(detail);
				}
				text(node.summary, first.mac + (first.ssid ? ' · ' + first.ssid : '') + ' · ' + primary.label + ' · ' + first.connected);
				Object.keys(node.links).forEach(function(key) {
					if (linkKeys ? linkKeys.has(key) : key === first.linkKey) return;
					node.links[key].box.remove();
					delete node.links[key];
				});
				entries.forEach(function(row) {
					var link = node.links[row.linkKey];
					if (!link) {
						link = node.links[row.linkKey] = { box: E('div', { 'class': 'wifi7-link-box' }), label: E('div', { 'class': 'wifi7-link-label' }) };
						link.box.appendChild(link.label);
						[['standard', _('Standard / Bandwidth')], ['signal', _('Signal')], ['tx', _('TX Rate')], ['rx', _('RX Rate')]].forEach(function(field) {
							link[field[0]] = E('span', { 'class': 'wifi7-value' });
							link.box.appendChild(E('div', { 'class': 'wifi7-row' }, [E('span', {}, field[1]), link[field[0]]]));
						});
						node.detail.appendChild(link.box);
					}
					['label', 'standard', 'signal', 'tx', 'rx'].forEach(function(key) { text(link[key], row[key]); });
				});
			});
			pendingClients = null;
		}

		var seen = false;
		var refresh = function() {
			if (!root.isConnected) {
				// A tick can fire between render and mount: only a node that was
				// mounted once may be treated as detached.
				if (seen) poll.remove(refresh);
				return Promise.resolve();
			}
			seen = true;
			// The MLO view owns its five-second runtime poll. Settings are static.
			return activeTab === 2 ? Promise.resolve() : update();
		};
		var root = E('div', { 'class': 'cbi-map wifi7-map' }, [ E('style', {}, `
			.wifi7-map{container-type:inline-size}
			.wifi7-map .cbi-tabmenu { margin-bottom:16px; }
			@container(max-width:340px){.wifi7-map > .cbi-tabmenu > li > a{padding-inline:8px}}
			.wifi7-map .wifi7-notice { color:var(--cbi-muted-color,var(--text-muted,inherit)); min-height:18px; margin:0 0 16px; font-variant-numeric:tabular-nums; }
			.wifi7-map .wifi7-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:8px; margin-bottom:16px; }
			.wifi7-map .wifi7-card { min-width:0; min-height:76px; padding:16px; box-sizing:border-box; background:var(--cbi-section-bg,transparent); border:1px solid var(--cbi-border-color,var(--hairline,#e0e0e0)); border-radius:6px; }
			.wifi7-map .wifi7-card-header { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; overflow-wrap:anywhere; margin-bottom:8px; }
			.wifi7-map .wifi7-card-title { display:flex; align-items:baseline; gap:8px; }
			.wifi7-map .wifi7-device-tag,.wifi7-map .wifi7-status-label,.wifi7-map .wifi7-label { color:var(--cbi-muted-color,var(--text-muted,inherit)); }
			.wifi7-map .wifi7-status-wrap { display:flex; align-items:center; gap:8px; }
			.wifi7-map .wifi7-status-badge { display:inline-flex; align-items:center; gap:8px; color:inherit; white-space:nowrap; }
			.wifi7-map .wifi7-status-arrow { color:var(--cbi-text-color,var(--text-color,inherit)); font-weight:600; }
			.wifi7-map .wifi7-badge-up > span { color:var(--success,light-dark(#15803d,#16a34a)); }
			.wifi7-map .wifi7-card-body { display:flex; flex-direction:column; }
			.wifi7-map .wifi7-row { display:flex; justify-content:space-between; align-items:center; gap:16px; padding:8px 0; }
			.wifi7-map .wifi7-value { text-align:right; font-variant-numeric:tabular-nums; }
			.wifi7-map .wifi7-system-info,.wifi7-map .wifi7-settings-card,.wifi7-map .wifi7-client-details { background:var(--cbi-section-bg,transparent); border:1px solid var(--cbi-border-color,var(--hairline,#e0e0e0)); border-radius:6px; }
			.wifi7-map .wifi7-system-info { padding:16px; margin:16px 0; }
			.wifi7-map .wifi7-info-row { display:flex; align-items:center; padding:8px 0; }
			.wifi7-map .wifi7-info-label { width:160px; flex:0 0 160px; color:var(--cbi-muted-color,var(--text-muted,inherit)); }
			.wifi7-map .wifi7-info-value { flex:1; min-width:0; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
			.wifi7-map .wifi7-save-bar .cbi-button { height:32px; padding:0 16px; margin:0; }
			.wifi7-map .wifi7-narrow-input { width:104px !important; height:32px; font-variant-numeric:tabular-nums; }
			.wifi7-map .wifi7-notice:empty { display:none; }
			.wifi7-map > div > .cbi-button { height:32px; padding:0 16px; }
			.wifi7-map .wifi7-settings-card { padding:16px; margin-bottom:16px; border:0; border-radius:0; }
			.wifi7-map .wifi7-settings-card h4 { margin:0 0 8px; }
			.wifi7-map .wifi7-settings-card .cbi-value { display:flex; align-items:center; margin:0; padding:8px 0; }
			.wifi7-map .wifi7-settings-card .cbi-value-title { width:160px; flex:0 0 160px; margin:0; color:var(--cbi-muted-color,var(--text-muted,inherit)); }
			.wifi7-map .wifi7-settings-card .cbi-value-field { flex:1; min-width:0; margin:0; }
			.wifi7-map .wifi7-settings-card .cbi-value-description { color:var(--cbi-muted-color,var(--text-muted,inherit)); margin-top:8px; }
			.wifi7-map .wifi7-settings-card .cbi-input-select { max-width:320px; height:32px; }
			.wifi7-map .wifi7-save-bar { display:flex; justify-content:flex-end; padding-top:8px; }
			.wifi7-map .wifi7-client-details { margin-bottom:8px; padding:8px 16px; }
			.wifi7-map .wifi7-client-summary { cursor:pointer; padding:8px 0; overflow-wrap:anywhere; font-variant-numeric:tabular-nums; }
			.wifi7-map .wifi7-client-summary:focus-visible { outline:2px solid var(--cbi-primary-color,#0069d9); border-radius:4px; }
			.wifi7-map .wifi7-link-box { padding:8px 0; }
			.wifi7-map .wifi7-link-label { color:var(--cbi-muted-color,var(--text-muted,inherit)); margin-bottom:8px; }
			.wifi7-map .wifi7-link-box .wifi7-row { max-width:640px; }
			.wifi7-map .wifi7-mlo-content { margin:0; padding:0; }
			.wifi7-map .wifi7-mlo-content > .cbi-section { margin:0 0 16px; }
			@container(max-width:600px){.wifi7-map .wifi7-settings-card .cbi-value{flex-direction:column;align-items:stretch;gap:8px}.wifi7-map .wifi7-settings-card .cbi-value-title{width:auto;flex:none;text-align:start;padding:0}.wifi7-map .wifi7-settings-card .cbi-value-field{width:100%;min-width:0;padding:0}.wifi7-map .wifi7-settings-card .cbi-input-select{max-width:100%}}
			@media (max-width:640px) {
				.wifi7-map .wifi7-grid { grid-template-columns:1fr; }
				.wifi7-map .wifi7-card,.wifi7-map .wifi7-settings-card { padding:16px; }
				.wifi7-map .wifi7-settings-card .cbi-value,.wifi7-map .wifi7-info-row { flex-direction:column; align-items:flex-start; gap:8px; padding:8px 0; }
				.wifi7-map .wifi7-settings-card .cbi-value-title,.wifi7-map .wifi7-info-label { width:auto; flex:none; }
				.wifi7-map .wifi7-settings-card .cbi-value-field { width:100%; }
				.wifi7-map .wifi7-save-bar .cbi-button { width:100%; }
			}
		`), E('h2', {}, _('WiFi 7')),
			E('div', { 'class': 'cbi-map-descr' }, _('Wi-Fi 7 (802.11be)  & Multi-Link Operation Settings')), nav ].concat(panes));
		var observer = new MutationObserver(function() {
			if (root.isConnected)
				return;
			poll.remove(refresh);
			document.removeEventListener('visibilitychange', resumeTelemetry);
			observer.disconnect();
		});
		// Watch the view container only. A body-wide subtree observer fired on
		// every badge/card write this page performs on its own telemetry.
		observer.observe(document.getElementById('view') || root.parentNode || document.body, { childList: true });
		poll.add(refresh, 5);
		document.addEventListener('visibilitychange', resumeTelemetry);
		update(true);
		return root;
	},
	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
