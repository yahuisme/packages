// SPDX-License-Identifier: GPL-2.0-or-later
'use strict';
'require view';
'require rpc';
'require ui';
'require poll';

var fields = [ 'role', 'policy', 'port', 'radio', 'second', 'ssid', 'key', 'roaming', 'take' ];
var api = {};
[ 'status', 'preview', 'apply', 'confirm', 'rollback', 'disable', 'pair', 'topology' ].forEach(function(method) {
	api[method] = rpc.declare({ object: 'luci.easymesh', method: method, reject: true,
		params: method === 'apply' ? fields.concat('revision') : method === 'preview' ? fields : [] });
});

var errors = {
	busy: _('An operation is running. Try again shortly.'),
	conflict: _('Resolve pending changes, other mesh services or conflicting interfaces first.'),
	changed: _('Configuration changed outside EasyMesh. Review it before restoring. No edited file will be replaced.'),
	credentials: _('Enter a name of 1–32 bytes and a password of 9–63 printable ASCII characters. Omit double quotes and backslashes.'),
	radio: _('Select an enabled radio for each band. A guest network, multiple interfaces or a special configuration prevents takeover.'),
	port: _('Choose an Ethernet port that belongs to br-lan.'),
	bridge: _('The LAN must use br-lan. Check Network → Interfaces.'),
	dhcp: _('Set up the agent as a bridged AP first. Disable its LAN DHCP and IPv6 router advertisements.'),
	stp: _('Enable STP on br-lan before allowing automatic backhaul switching.'),
	take: _('Review the current access point and allow replacement first.'),
	pending: _('Finish or undo the current setup first.'),
	expired: _('The confirmation period ended. Refresh to check recovery.'),
	service: _('A service failed to start or stop. Check recovery status and the system log.'),
	offline: _('Wait for the controller, radio and backhaul checks to pass.'),
	unavailable: _('The controller did not return a result. Check prplMesh and wpad.'),
	missing: _('Required configuration is missing. Check installed packages and refresh.')
};
var policies = { auto: _('Prefer Ethernet'), wired: _('Ethernet only'), wireless: _('Wireless only') };
function text(value) { return document.createTextNode(value == null || value === '' ? '—' : String(value)); }
function hint(value) { return E('p', { 'class': 'cbi-section-descr' }, text(value)); }
function section(title, content) { return E('div', { 'class': 'cbi-section' }, [ E('h3', {}, text(title)) ].concat(content)); }
function button(id, label, style, action) {
	return E('button', { type: 'button', id: 'em-' + id, 'class': 'btn cbi-button ' + style, click: action }, text(label));
}
function row(label, field, help) {
	if (field.type === 'checkbox') return E('div', { 'class': 'em-option' }, [
		E('label', { 'for': field.id }, [ field, text(label) ]), hint(help)
	]);
	var line = E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title', 'for': field.id }, text(label)),
		E('div', { 'class': 'cbi-value-field' }, [ field ]) ]);
	if (help) line.lastChild.appendChild(E('div', { 'class': 'cbi-value-description' }, text(help)));
	return line;
}
function select(id, items) {
	return E('select', { id: 'em-' + id, 'class': 'cbi-input-select' }, items.map(function(item) {
		return E('option', { value: item[0] }, text(item[1]));
	}));
}
function facts(items) {
	return E('div', { 'class': 'em-facts' }, items.map(function(item) {
		return E('div', {}, [ E('small', {}, text(item[0])), E('strong', {}, text(item[1])) ]);
	}));
}
function nameOf(r) { return (r.band === '5g' ? '5 GHz' : '2.4 GHz') + ' · ' + r.id; }
function roleName(p) { return p.role === 'controller' ? _('Controller') : _('Agent'); }
function bandNames(p) { return p.selected.map(nameOf).join(' / '); }
function network(p) {
	return facts([ [ _('Device role'), roleName(p) ], [ _('Wi-Fi name'), p.ssid ], [ _('Radios'), bandNames(p) ],
		[ _('Backhaul'), p.role === 'controller' ? _('Ethernet and wireless') : policies[p.policy] + (p.port ? ' · ' + p.port : '') ] ]);
}
function status() {
	return api.status().then(function(v) { return v && v.ok && Array.isArray(v.radios) && Array.isArray(v.ports) ? v : null; }, function() { return null; });
}

return view.extend({
	load: status,
	handleSave: null, handleSaveApply: null, handleReset: null,
	render: function(initial) {
		var root = E('div', { id: 'em-root', 'class': 'cbi-map' });
		var content = E('div'), notice = E('div', { 'aria-live': 'polite' });
		var model, busy = false, refreshing = false, modal = false, serial = 0, fingerprint = '', stale = false;
		root.appendChild(E('style', {}, text(
			'#em-root{overflow-wrap:anywhere;min-width:0}#em-root [hidden]{display:none!important}' +
			'#modal_overlay .modal.em-dialog{width:min(640px,calc(100vw - 32px));min-width:0;max-width:calc(100vw - 32px);box-sizing:border-box;overflow-wrap:anywhere}' +
			'#em-root .cbi-value-description{margin-top:8px;line-height:1.5}#em-root .em-secret{display:flex;gap:8px;align-items:center}#em-root .em-secret input{min-width:0}#em-root .em-secret button{flex-shrink:0}' +
			'#em-root .em-actions,.em-dialog-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:16px}' +
			'.em-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(176px,100%),1fr));gap:16px 24px;margin:16px 0}' +
			'.em-facts>div{min-width:0;overflow-wrap:anywhere}.em-facts small,.em-facts strong{display:block;line-height:1.6}.em-facts small{opacity:.8}' +
			'#em-root .em-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:currentColor;margin-right:8px}' +
			'#em-root .em-good{background:#22966e}#em-root .em-wait{background:#c4862b}' +
			'#em-root .em-option{margin:8px 0 16px}#em-root .em-option label{display:flex;align-items:center;gap:8px;min-height:44px;cursor:pointer;margin:0;font-weight:500}#em-root .em-option input{margin:0;flex:none}#em-root .em-option p{line-height:1.5;margin:0}' +
			'#em-root .em-device{padding:8px 0;border-bottom:1px solid rgba(128,128,128,.2)}' +
			'#em-root input:not([type=checkbox]),#em-root select{max-width:100%;box-sizing:border-box}' +
			'@media(max-width:640px){#em-root .cbi-value{display:block;padding-block:8px}#em-root :is(button,select,input:not([type=checkbox])),.em-dialog-actions button{min-height:44px}#em-root .cbi-value-title,#em-root .cbi-value-field{display:block;width:100%;min-width:0;max-width:100%;margin:0;padding:4px 0;text-align:left;box-sizing:border-box}#em-root select,#em-root input:not([type=checkbox]){width:100%}.em-facts{grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}}'
		)));
		root.appendChild(E('h2', {}, _('EasyMesh')));
		root.appendChild(notice);
		root.appendChild(content);
		function writable() { return root.isConnected && L.hasViewPermission() && !stale; }
		function message(value) { notice.replaceChildren(E('p', { 'class': 'alert-message warning' }, text(value))); }
		function problem(v) { message(errors[v && v.error] || _('Operation failed. Refresh the page and check the system log.')); }
		function close() { modal = false; ui.hideModal(); }
		function dialog(title, body, id, label, action) {
			modal = true;
			ui.showModal(title, body.concat([ E('div', { 'class': 'em-dialog-actions button-row' }, [
				button('cancel', _('Cancel'), 'cbi-button-neutral', close),
				button(id, label, 'cbi-button-positive', function() { if (!busy && modal) { close(); action(); } })
			]) ]), 'em-dialog');
		}
		function refresh() {
			if (!root.isConnected) { poll.remove(refresh); return; }
			if (busy || refreshing || modal || document.visibilityState === 'hidden') return;
			refreshing = true;
			var stamp = serial;
			return status().then(function(v) {
				if (root.isConnected && stamp === serial && !busy && !modal) draw(v);
			}).finally(function() { refreshing = false; });
		}
		function perform(method, args, success) {
			if (busy || !writable()) return;
			busy = true; serial++;
			notice.replaceChildren();
			root.setAttribute('aria-busy', 'true');
			return api[method].apply(null, args || []).then(function(v) {
				if (!writable()) return;
				if (!v || !v.ok) { problem(v); return; }
				if (success) success(v);
			}).catch(function() { if (root.isConnected) problem(); }).finally(function() {
				busy = false;
				root.removeAttribute('aria-busy');
				if (!modal && root.isConnected) refresh();
			});
		}
		function setup(info) {
			var choices = info.radios.filter(function(r) { return !r.disabled && !r.blocked; }).sort(function(a,b) { return b.band.localeCompare(a.band); });
			var availability = section(_('Radio availability'), info.radios.map(function(r) {
					return E('div', { 'class': 'em-device' }, text(nameOf(r) + ' · ' + (r.disabled ? _('Disabled') : r.blocked ? _('Reserved for an existing network') : _('Available'))));
				}));
			if (!choices.length) {
				message(errors.radio);
				return [ availability ];
			}
			var options = choices.map(function(r) { return [ r.id, nameOf(r) ]; });
			var role = select('role', [ [ 'controller', _('Create a network') ], [ 'agent', _('Join a network') ] ]);
			var policy = select('policy', Object.entries(policies));
			var port = select('port', info.ports.map(function(p) { return [ p, p ]; }));
			var radio = select('radio', options), second = select('second', [ [ '', _('None') ] ].concat(options));
			var ssid = E('input', { id: 'em-ssid', type: 'text', maxlength: '32', autocomplete: 'off', spellcheck: 'false' });
			var key = E('input', { id: 'em-key', type: 'password', maxlength: '63', autocomplete: 'new-password' });
			var roaming = E('input', { id: 'em-roaming', type: 'checkbox' });
			var take = E('input', { id: 'em-take', type: 'checkbox' });
			// A poll can change the available ports while a draft is being edited.
			// Preserve valid choices, but always require fresh consent to replace an AP.
			[ role, policy, port, radio, second, ssid, key, roaming ].forEach(function(field) {
				var old = content.querySelector('#' + field.id);
				if (!old) return;
				if (field.type === 'checkbox') field.checked = old.checked;
				else if (!field.options || Array.from(field.options).some(function(o) { return o.value === old.value; }))
					field.value = old.value;
			});
			var guide = hint(''), advice = hint('');
			var toggle = button('reveal', _('Show'), 'cbi-button-neutral', function() {
				key.type = key.type === 'password' ? 'text' : 'password';
				toggle.textContent = key.type === 'password' ? _('Show') : _('Hide');
			});
			var secret = row(_('Wi-Fi password'), key, _('WPA2-Personal · 9–63 printable ASCII characters. The same credentials are used for backhaul.'));
			secret.lastChild.prepend(E('div', { 'class': 'em-secret' }, [ key, toggle ]));
			var backhaul = row(_('Backhaul policy'), policy), ethernet = row(_('Uplink port'), port);
			var replace = row(_('Replace selected access points'), take, _('Only the listed access points will be replaced. Disabling EasyMesh restores their original settings.'));
			function update(consent) {
				var agent = role.value === 'agent';
				guide.textContent = agent ? _('Use the controller’s Wi-Fi name and password. Keep a local management cable connected.') : _('Set up one controller, then choose Join a network on each additional device.');
				backhaul.hidden = !agent;
				ethernet.hidden = !agent || policy.value === 'wireless';
				var selected = choices.find(function(r) { return r.id === radio.value; });
				Array.from(second.options).forEach(function(o, i) { o.disabled = i > 0 && choices[i-1].band === selected.band; });
				if (second.selectedOptions[0] && second.selectedOptions[0].disabled) second.value = '';
				var affected = choices.filter(function(r) { return r.id === radio.value || r.id === second.value; })
					.map(function(r) { return r.aps.length ? r.aps[0].ssid + ' (' + r.aps[0].id + ')' : ''; }).filter(Boolean);
				replace.hidden = !affected.length; take.checked = consent === true;
				advice.className = affected.length ? 'alert-message warning' : 'cbi-section-descr';
				advice.textContent = affected.length ? _('Will replace %s').format(affected.join(', ')) : _('New access points will be created on the selected radios.');
				var issue = info.blocked ? 'conflict' : !info.bridge ? 'bridge' :
					agent && info.dhcp ? 'dhcp' : !ethernet.hidden && !port.value ? 'port' : agent && policy.value === 'auto' && !info.stp ? 'stp' : '';
				if (issue) message(errors[issue]); else notice.replaceChildren();
				preview.disabled = !!issue || !!affected.length && !take.checked;
			}
			take.addEventListener('change', function() { update(take.checked); });
			var preview = button('preview', _('Review changes'), 'cbi-button-positive', function() {
				var args = [ role.value, policy.value, port.value, radio.value, second.value, ssid.value, key.value, roaming.checked, take.checked ];
				perform('preview', args, function(v) {
					dialog(_('Review changes'), [ network(v.plan), hint(advice.textContent),
						hint(_('Wi-Fi will restart. Reconnect and confirm within 180 seconds or the original settings will be restored.')) ],
						'apply', _('Apply and test'), function() { key.value = ''; perform('apply', args.concat(v.revision)); });
				});
			});
			[ role, policy, radio, second, port ].forEach(function(el) { el.addEventListener('change', update); });
			update();
			return [ section(_('Network setup'), [ row(_('This device'), role), guide, backhaul, ethernet,
				row(_('Primary radio'), radio, _('Wireless backhaul uses this radio. Match its channel on both devices.')),
				row(_('Additional radio'), second) ]),
				section(_('Wireless settings'), [ row(_('Wi-Fi name'), ssid), secret,
				row(_('Roaming assistance'), roaming, _('Enable 802.11k/v and prplMesh steering. Leave off when using another steering service.')),
				advice, replace, E('div', { 'class': 'em-actions' }, [ preview ]) ]),
				availability ];
		}
		function dashboard(info, writableNow) {
			var p = info.plan, s = info.state, owner = p.role === 'controller';
			var banner = E('p', { role: 'status' }, [ E('span', { 'class': 'em-dot ' + (s.ready && !info.blocked ? 'em-good' : 'em-wait') }),
				text(s.ready && !info.blocked ? _('Link checks passed') : _('Waiting for the network')) ]);
			var actions = E('div', { 'class': 'em-actions' });
			var details = [ [ _('Controller'), s.controller ? s.peer : _('Not connected') ],
				[ _('AP configuration'), s.configured && s.ap ? _('Ready') : _('Waiting') ] ];
			if (!owner) {
				details.push([ _('Active uplink'), s.link === 'wired' ? _('Ethernet') : s.link === 'wireless' ? _('Wireless') : _('Unknown') ],
					[ _('Bridge port'), s.bridged ? s.iface : _('Not attached') ]);
				if (p.station && s.link === 'wireless') details.push([ _('Wireless association'), s.associated ? _('Connected') : _('Not connected') ],
					[ _('Signal'), s.signal == null ? null : s.signal + ' dBm' ], [ _('Four-address mode'), s.four ? _('Enabled') : _('Not confirmed') ]);
			}
			var parts = [ banner, network(p), facts(details) ];
			if (info.pending) {
				parts.push(hint(_('Automatic restore in %d seconds. Test client access and the management page before confirming.').format(info.remaining)));
				if (writableNow) {
					var confirm = button('confirm', _('Keep settings'), 'cbi-button-positive', function() { perform('confirm'); });
					confirm.disabled = !s.ready || info.blocked || info.remaining < 1;
					actions.appendChild(confirm);
					actions.appendChild(button('rollback', _('Undo changes'), 'cbi-button-reset', function() { perform('rollback'); }));
				}
			} else if (writableNow) {
				if (owner && s.ready && !info.blocked) actions.appendChild(button('pair', _('Start WPS'), 'cbi-button-action', function() {
					dialog(_('Pair a device'), [ hint(_('Start WPS on the primary radio only when your device is nearby. Other devices within range may join.')) ],
						'pair-now', _('Start WPS'), function() { perform('pair', [], function() { message(_('WPS started. Check the joining device for progress.')); }); });
				}));
				actions.appendChild(button('disable', _('Disable and restore'), 'cbi-button-reset', function() {
					dialog(_('Restore original settings'), [ hint(_('The mesh will stop and Wi-Fi will restart with the original settings.')) ],
						'stop', _('Disable and restore'), function() { perform('disable'); });
				}));
			}
			if (info.blocked) parts.push(hint(errors[info.issue] || errors.changed));
			parts.push(actions);
			var result = [ section(info.pending ? _('Verify your connection') : _('Network overview'), parts) ];
			if (owner && info.active) {
				var nodes = E('div', { 'aria-live': 'polite' });
				var query = button('nodes', _('Refresh devices'), 'cbi-button-action', function() {
					query.disabled = true;
					api.topology().then(function(v) {
						if (!nodes.isConnected) return;
						if (!v.ok) { nodes.replaceChildren(hint(errors.unavailable)); return; }
						nodes.replaceChildren();
						v.nodes.forEach(function(n) {
							nodes.appendChild(E('div', { 'class': 'em-device' }, [ facts([
								[ n.kind === 'GW' ? _('Controller') : n.kind === 'IRE' ? _('Agent') : _('Client'), n.mac ],
								[ _('IP address'), n.ip ], [ _('Parent bridge'), n.parent ], [ _('Status'), n.connected ? _('Connected') : _('Not connected') ] ]) ]));
						});
					}).catch(function() { nodes.replaceChildren(hint(errors.unavailable)); }).finally(function() { query.disabled = false; });
				});
				result.push(section(_('Network devices'), [ hint(_('Request the latest node and client list from the controller.')), query, nodes ]));
			}
			return result;
		}
		function draw(info) {
			var allowed = !!L.hasViewPermission();
			if (!info) {
				stale = true; fingerprint = '';
				message(_('Unable to reach EasyMesh. Reconnect to the router and refresh.'));
				if (!model || !allowed) content.replaceChildren(button('retry', _('Retry'), 'cbi-button-action', refresh));
				return;
			}
			if (stale || model && !model.plan && info.plan) notice.replaceChildren();
			stale = false;
			var hash = JSON.stringify([ allowed, info ]);
			if (fingerprint === hash) return;
			fingerprint = hash;
			model = info;
			var parts = info.plan ? dashboard(info, allowed) : allowed ? setup(info) : [];
			if (!allowed) parts.unshift(hint(_('Read-only access. Contact an administrator to change settings.')));
			content.replaceChildren.apply(content, parts);
		}
		draw(initial);
		poll.add(refresh, 5);
		return root;
	}
});
