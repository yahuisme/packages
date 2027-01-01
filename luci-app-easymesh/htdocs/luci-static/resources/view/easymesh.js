// SPDX-License-Identifier: GPL-2.0-or-later
'use strict';
'require view';
'require rpc';
'require ui';
'require uci';
'require poll';

var fields = [ 'role', 'policy', 'port', 'radio', 'second', 'ssid', 'key', 'roaming', 'take', 'reuse', 'unify', 'split', 'ssid2', 'key2', 'enable' ];
var readSection = rpc.declare({ object: 'uci', method: 'get', params: [ 'config', 'section' ], reject: true });
var pendingChanges = rpc.declare({ object: 'uci', method: 'changes', reject: true });
var api = {};
[ 'status', 'preview', 'apply', 'confirm', 'rollback', 'disable', 'pair', 'topology' ].forEach(function(method) {
	api[method] = rpc.declare({ object: 'luci.easymesh', method: method, reject: true,
		params: method === 'apply' ? fields.concat('revision') : method === 'preview' ? fields :
			[ 'status', 'topology' ].includes(method) ? [] : [ 'transaction' ] });
});

var errors = {
	busy: _('An operation is running. Try again shortly.'),
	conflict: _('Resolve pending changes, other mesh services or conflicting interfaces first.'),
	changed: _('Configuration changed outside EasyMesh. Review it before restoring. No edited file will be replaced.'),
	credentials: _('Enter a name of 1–32 bytes and a password of 8–63 printable ASCII characters. Omit double quotes and backslashes.'),
	duplicate: _('Use different names for separate networks, or choose one name and password for both bands.'),
	radio: _('Select an enabled radio for each band. A guest network, multiple interfaces or a special configuration prevents takeover.'),
	port: _('Choose an Ethernet port that belongs to br-lan.'),
	bridge: _('The LAN must use br-lan. Check Network → Interfaces.'),
	dhcp: _('Disconnect the uplink. In Network → Interfaces → LAN, set a unique address and disable DHCPv4, DHCPv6, RA and NDP proxy before connecting.'),
	restricted: _('This band has a custom channel list. Choose another band or use Ethernet only.'),
	stp: _('Enable STP on br-lan before allowing automatic backhaul switching.'),
	take: _('Review the current access point and allow replacement first.'),
	pending: _('Finish or undo the current setup first.'),
	expired: _('The confirmation period ended. Refresh to check recovery.'),
	service: _('A service failed to start or stop. Check recovery status and the system log.'),
	offline: _('Wait for the controller, radio and backhaul checks to pass.'),
	unavailable: _('The controller did not return a result. Check prplMesh and wpad.'),
	missing: _('Required configuration is missing. Check installed packages and refresh.')
};
var policies = { wired: _('Ethernet only'), wireless: _('Wireless only'), auto: _('Prefer Ethernet') };
function text(value) { return document.createTextNode(value == null || value === '' ? '—' : String(value)); }
function hint(value) { return E('p', { 'class': 'cbi-section-descr' }, text(value)); }
function section(title, content) { return E('div', { 'class': 'cbi-section' }, [ E('h3', { 'class': 'cbi-section-title' }, text(title)) ].concat(content)); }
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
function rows(items) {
	return E('div', { 'class': 'em-rows' }, items.map(function(item) {
		return E('div', {}, [ E('span', {}, text(item[0])), E('strong', {}, text(item[1])) ]);
	}));
}
function band(r) { return r.band === '5g' ? '5 GHz' : '2.4 GHz'; }
function nameOf(r) { return band(r) + ' · ' + r.id; }
function roleName(p) { return p.role === 'controller' ? _('Controller') : _('Agent'); }
function networkNames(p) {
	return p.selected.map(function(r, i) { return [ band(r), p.networks ? p.networks[i] : p.ssid ]; });
}
function network(p) {
	return facts([ [ _('Device role'), roleName(p) ], ...networkNames(p),
		...(p.follow ? [ [ _('Uplink channel'), _('Automatic · %s').format(band(p.selected[0])) ] ] : []),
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
		root.appendChild(E('style', {}, text(`
		#em-root{container-type:inline-size;min-width:0;overflow-wrap:anywhere;--edge:var(--hairline,#8884);--muted:var(--text-muted,inherit);--accent:var(--brand,#096a9a)}
		#em-root [hidden]{display:none!important}
		#modal_overlay .modal.em-dialog{width:min(608px,calc(100vw - 32px));min-width:0;max-width:calc(100vw - 32px);box-sizing:border-box;overflow-wrap:anywhere}
		#em-root .cbi-section-descr,#em-root .cbi-value-description{margin:0;line-height:1.6;color:var(--muted);text-wrap:pretty}
		#em-root .em-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0}
		#em-root .em-pane{min-width:0;padding:0 24px 0 0}
		#em-root .em-pane+.em-pane{border-left:1px solid var(--edge);padding:0 0 0 24px}
		#em-root .em-pane h3{padding:0;margin:0 0 16px;border:0;display:flex;align-items:center;gap:8px}
		@supports(mask-image:url(about:blank)){
		[data-darkmode] #em-root .em-pane h3:before{content:'';width:20px;height:20px;mask:var(--icon-router) center/contain no-repeat;background:var(--accent)}
		#em-root .em-pane+.em-pane h3:before{mask-image:var(--icon-adjustments)}
		}
		#em-root .cbi-value{display:block;padding:0;margin:0;min-width:0}
		#em-root .cbi-value-title,#em-root .cbi-value-field,#em-root .em-links legend{display:block;width:100%;max-width:none;min-width:0;margin:0;padding:0;float:none;text-align:start;box-sizing:border-box;font-size:inherit;line-height:1.5;color:inherit;border:0}
		#em-root .cbi-value-title,#em-root .em-links legend{font-weight:500;margin-bottom:8px}
		#em-root .cbi-value-description{margin-top:8px}
		#em-root select,#em-root input:is([type=text],[type=password]){width:100%;max-width:100%;min-width:0;box-sizing:border-box;margin:0}
		#em-root .em-secret{display:flex;gap:8px;align-items:center}#em-root .em-secret button{flex:none}
		#em-root .em-stack{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;align-content:start}
		#em-root .em-links{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin:0;padding:0;min-width:0;border:0}
		#em-root .em-links label{display:flex;align-items:center;justify-content:center;gap:8px;min-height:44px;cursor:pointer;border:1px solid var(--edge);margin:0;padding:8px 4px;box-sizing:border-box;text-align:center;line-height:1.3;white-space:normal}
		#em-root .em-links label:first-of-type{border-radius:8px 0 0 8px}#em-root .em-links label:last-child{border-radius:0 8px 8px 0}
		#em-root .em-links label+label{margin-left:-1px}#em-root .em-links input{flex:none;margin:0;accent-color:var(--accent)}
		#em-root .em-links label:hover{background:var(--hover-faint,#8881)}
		#em-root .em-links label:has(:checked){border-color:var(--accent);background:var(--brand-subtle,#128dbc12);z-index:1;font-weight:600}
		#em-root .em-links label:focus-within{outline:2px solid var(--focus-ring,var(--accent));outline-offset:2px;z-index:2}
		#em-root .em-option label{display:flex;align-items:center;justify-content:flex-start;gap:8px;min-height:44px;cursor:pointer;margin:0;line-height:1.4;font-weight:500}
		#em-root .em-option input[type=checkbox]{margin:0;flex:none;width:16px;height:16px;accent-color:var(--accent)}
		#em-root .em-option p{padding-inline-start:24px}
		#em-root .em-footer,#em-root .em-actions,.em-dialog-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px;justify-content:flex-end}
		#em-root .em-footer{border-top:1px solid var(--edge);margin-top:24px;padding-top:16px;justify-content:space-between}
		#em-root .em-footer>div{min-width:0;flex:1 1 240px}#em-root #em-next{color:var(--warning,inherit);margin-top:8px}
		#em-root #em-next:first-child,#em-root [hidden]+#em-next{margin:0}
		#em-root .em-actions:not(:empty),.em-dialog-actions{margin-top:16px}
		#em-root .cbi-button:disabled{background:var(--surface-sunken,#8881)!important;color:var(--muted)!important;box-shadow:none;border:1px solid var(--edge)!important;opacity:1;cursor:not-allowed}
		#em-root :is(#em-preview,#em-confirm,#em-prepare,#em-protect):enabled,#modal_overlay .em-dialog .cbi-button-positive{background:var(--brand-hover,#096a9a);border-color:transparent;color:var(--on-brand,#fff);font-weight:600}
		#em-root :is(#em-preview,#em-confirm,#em-prepare,#em-protect):enabled:hover,#modal_overlay .em-dialog .cbi-button-positive:hover{filter:brightness(.92)}
		#em-root #em-preview{margin-inline-start:auto;padding-inline:24px;min-height:40px}
		#em-root summary{cursor:pointer;padding:12px 0;min-height:44px;font-weight:500;box-sizing:border-box;line-height:1.5}
		#em-root details{border-top:1px solid var(--edge)}#em-root details[open] summary{margin-bottom:8px}
		#em-root #em-connection{margin-top:16px}#em-root .em-device{padding:8px 0;border-top:1px solid var(--edge)}
		#em-root .em-rows>div{display:grid;grid-template-columns:minmax(72px,26%) minmax(0,1fr);align-items:baseline;gap:8px;min-width:0;padding:8px 0}
		#em-root .em-rows span{color:var(--muted)}
		#em-root .em-rows strong{unicode-bidi:plaintext;white-space:pre-wrap;font-weight:600}
		#em-root .em-support{padding:12px 16px;background:var(--surface-sunken,#8881);border-radius:8px}
		#em-root .em-support strong{display:block;margin-bottom:4px;font-weight:600}
		#em-root #em-summary p{margin-top:8px}
		#em-root .em-credentials>strong:empty{display:none}
		#em-root .em-facts,.em-dialog .em-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 24px;margin:8px 0 16px}
		#em-root .em-facts>div,.em-dialog .em-facts>div{min-width:0;overflow-wrap:anywhere;line-height:1.5;font-variant-numeric:tabular-nums}
		#em-root .em-facts small,.em-dialog .em-facts small{display:block;color:var(--text-muted,inherit);font-size:.93em}
		#em-root .em-facts strong,.em-dialog .em-facts strong{display:block;font-weight:600}
		#em-root #em-overview{gap:8px;margin:0 0 16px}
		#em-root #em-overview>div{display:flex;flex-direction:column;justify-content:center;min-height:96px;gap:4px;box-sizing:border-box;padding:8px 16px;background:var(--surface,transparent);border:1px solid var(--edge);border-radius:6px}
		#em-root #em-overview strong{font-size:1.125em}
		#em-root #em-overview>div:first-child strong{color:var(--warning,#966812)}#em-root #em-overview.em-ready>div:first-child strong{color:var(--success,#238463)}
		#em-root #em-countdown{display:block;margin-block:16px 4px;font-variant-numeric:tabular-nums}
		#em-root .em-actions #em-disable{background:transparent;color:var(--muted);box-shadow:none;border-color:var(--edge)}#em-root .em-actions #em-disable:hover{color:var(--danger,#ad2323)}
		@container(min-width:736px){#em-root .em-facts{grid-template-columns:repeat(4,minmax(0,1fr))}}
		@container(max-width:799px){#em-root .em-columns{grid-template-columns:minmax(0,1fr)}#em-root .em-pane{padding:0}#em-root .em-pane+.em-pane{padding:16px 0 0;border:0;border-top:1px solid var(--edge);margin-top:16px}}
		@container(max-width:540px){#em-root :is(button,select,input[type=text],input[type=password]){min-height:44px}#em-root #em-overview>div{padding:8px}#em-root .em-footer{margin-top:16px}#em-root .em-footer>button,#em-root #em-protect,#em-root #em-prepare{width:100%}#em-root .em-actions button{flex:auto}#em-root .em-links label{flex-direction:column;gap:4px}#em-root .em-facts{gap:12px}}
		@container(max-width:350px){#em-root #em-overview{grid-template-columns:1fr}#em-root .em-links label{font-size:.95em}}
		@media(max-width:640px){.em-dialog-actions button{min-height:44px}}`)));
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
		// Leave network changes in the administrator’s native LuCI session.
		// Never apply other staged changes or bypass connectivity checks.
		async function prepareAgent(original, address, bridge) {
			if (busy || !writable()) return;
			busy = true; serial++;
			try {
				var now = await status(), pending = await pendingChanges();
				if (!now || now.active || now.pending || now.blocked || !now.bridge ||
					!pending.changes || Object.keys(pending.changes).length) return message(errors.conflict);
				var section = bridge || 'lan', updates, expected;
				if (bridge) {
					if (now.dhcp || now.stp || now.stpSection !== bridge) return message(errors.conflict);
					var dev = (await readSection('network', bridge)).values;
					if (dev?.['.type'] !== 'device' || dev.name !== 'br-lan' || dev.type !== 'bridge' ||
						dev.stp && dev.stp !== '0' || dev.vlan_filtering && dev.vlan_filtering !== '0') return message(errors.conflict);
					updates = { network: { stp: '1' } };
					expected = [ [ 'set', bridge, 'stp', '1' ] ];
				} else {
					if (!now.dhcp || now.prepare !== original) return message(errors.conflict);
					var current = await Promise.all([ readSection('network', 'lan'), readSection('dhcp', 'lan') ]);
					var lan = current[0].values, pool = current[1].values;
					if (!lan || lan.device !== 'br-lan' || lan.proto !== 'static' || !pool || pool.interface !== 'lan')
						return message(errors.conflict);
					var list = Array.isArray(lan.ipaddr), suffix = lan.netmask ? '' : '/24';
					if (lan.netmask && lan.netmask !== '255.255.255.0' || list && lan.ipaddr.length !== 1 ||
						(list ? lan.ipaddr[0] : lan.ipaddr) !== original + suffix) return message(errors.conflict);
					var next = address + suffix;
					updates = { dhcp: { ignore: '1', dhcpv4: 'disabled', dhcpv6: 'disabled', ra: 'disabled', ndp: 'disabled' },
						network: { ipaddr: list ? [ next ] : next } };
					// rpcd replaces a list with a remove followed by list-add.
					expected = list ? [ [ 'remove', 'lan', 'ipaddr' ], [ 'list-add', 'lan', 'ipaddr', next ] ] :
						[ [ 'set', 'lan', 'ipaddr', next ] ];
				}
				for (var pkg of Object.keys(updates)) {
					if (!writable()) return;
					await uci.callSet(pkg, section, updates[pkg]);
				}
				var saved = await Promise.all(Object.keys(updates).map(async function(name) {
					var data = (await readSection(name, section)).values;
					if (bridge && (data?.name !== 'br-lan' || data.type !== 'bridge')) return false;
					return data && Object.keys(updates[name]).every(function(k) { return JSON.stringify(data[k]) === JSON.stringify(updates[name][k]); });
				}));
				var changes = (await pendingChanges()).changes;
				if (!writable()) return;
				ui.changes.renderChangeIndicator(changes);
				if (!saved.every(Boolean) || Object.keys(changes).length !== Object.keys(updates).length ||
					JSON.stringify(changes.network) !== JSON.stringify(expected)) return message(errors.conflict);
				if (!bridge && (!changes.dhcp?.length || !changes.dhcp.every(function(c) {
					return c.length === 4 && c[0] === 'set' && c[1] === 'lan' && updates.dhcp[c[2]] === c[3];
				}))) return message(errors.conflict);
				if (bridge) {
					try { sessionStorage.setItem('easymesh.stp', String(Date.now())); } catch (e) {}
				}
				ui.changes.apply(true);
			} catch (e) {
				if (root.isConnected) {
					message(_('Could not prepare the agent. Check network permissions and review any pending changes before retrying.'));
					ui.changes.init();
				}
			} finally { busy = false; }
		}
		function preparation(info) {
			if (!info.prepare) return E('div');
			var ip = E('input', { id: 'em-address', type: 'text', inputmode: 'decimal', autocomplete: 'off', maxlength: '15' });
			var prefix = info.prepare.slice(0, info.prepare.lastIndexOf('.') + 1);
			var prepare = button('prepare', _('Prepare agent'), 'cbi-button-action', function() {
				var address = ip.value;
				dialog(_('Prepare agent'), [ facts([ [ _('Current address'), info.prepare ], [ _('New address'), address ] ]),
					hint(_('Keep only the management cable connected. This turns off LAN address assignment and IPv6 announcements on this router. EasyMesh will not undo these changes.')),
					hint(_('Choose the checked apply option and sign in at %s before the countdown ends. If unreachable, wait for rollback.').format(address)) ],
					'prepare-apply', _('Continue'), function() { prepareAgent(info.prepare, address); });
			});
			function validateAddress() {
				var last = ip.value.slice(prefix.length);
				prepare.disabled = !ip.value.startsWith(prefix) || !/^[1-9][0-9]{0,2}$/.test(last) || +last > 254 || ip.value === info.prepare;
			}
			var old = content.querySelector('#em-address');
			if (old && old.dataset.original === info.prepare) ip.value = old.value;
			ip.dataset.original = info.prepare;
			validateAddress();
			ip.addEventListener('input', validateAddress);
			return E('div', { 'class': 'em-stack' }, [ hint(_('Disconnect the routers. Connect your computer to a LAN port on this router.')),
				row(_('New address'), ip, _('Use an unused address starting with %s outside the main router’s automatic address range.').format(prefix)), E('div', {}, [ prepare ]) ]);
		}
		function setup(info) {
			var choices = info.radios.filter(function(r) { return (!r.disabled || r.stock) && !r.blocked; }).sort(function(a,b) { return b.band.localeCompare(a.band); });
			var availability = rows(info.radios.map(function(r) {
				return [ nameOf(r), r.disabled ? _('Disabled') : r.blocked ? _('Reserved for an existing network') : _('Available') ];
			}));
			if (!choices.length) {
				return [ section(_('Radio availability'), [ hint(errors.radio), availability ]) ];
			}
			var options = choices.map(function(r) { return [ r.id, nameOf(r) ]; });
			var role = select('role', [ [ 'controller', _('Main router · Create a network') ], [ 'agent', _('Additional router · Join a network') ] ]);
			if (info.prepared) role.value = 'agent';
			var backhaul = E('fieldset', { 'class': 'em-links', id: 'em-policy' }, [ E('legend', {}, _('Backhaul policy')) ]);
			var links = Object.keys(policies).map(function(value) {
				var input = E('input', { type: 'radio', name: 'em-link', id: 'em-' + value, value: value });
				backhaul.appendChild(E('label', { 'for': input.id }, [ input, text(policies[value]) ]));
				return input;
			});
			function policy() { return links.find(input => input.checked).value; }
			links[0].checked = true;
			try {
				var resume = Number(sessionStorage.getItem('easymesh.stp'));
				if (resume && info.stp && !info.dhcp && Date.now() - resume < 180000) {
					role.value = 'agent';
					links[2].checked = true;
				}
				if (resume) sessionStorage.removeItem('easymesh.stp');
			} catch (e) {}
			var port = select('port', info.ports.map(function(p) { return [ p, p ]; }));
			var radio = select('radio', options), second = select('second', [ [ '', _('None') ] ].concat(options));
			var mode = select('mode', [ [ 'reuse', _('Keep existing Wi-Fi') ], [ 'unify', _('Use the primary Wi-Fi on both bands') ],
				[ 'manual', _('Enter one name and password') ], [ 'split', _('Enter each band separately') ] ]);
			var roaming = E('input', { id: 'em-roaming', type: 'checkbox' });
			var take = E('input', { id: 'em-take', type: 'checkbox' });
			var local = choices.filter(function(r) { return r.reusable; });
			var primary = local[0] || choices[0];
			radio.value = primary.id;
			var other = (local.length ? local : choices.filter(function(r) { return !r.aps.length || r.stock; }))
				.find(function(r) { return r.band !== primary.band; });
			if (other) second.value = other.id;
			if (info.ports.length > 1) {
				port.prepend(E('option', { value: '', disabled: true }, _('Choose an uplink port')));
				port.value = '';
				port.setAttribute('aria-required', 'true');
			}
			mode.value = local.length ? 'reuse' : 'manual';
			function credentials(suffix) {
				var ssid = E('input', { id: 'em-ssid' + suffix, type: 'text', maxlength: '32', autocomplete: 'off', spellcheck: 'false' });
				var key = E('input', { id: 'em-key' + suffix, type: 'password', maxlength: '63', autocomplete: 'new-password' });
				var toggle = button('reveal' + suffix, _('Show'), 'cbi-button-neutral', function() {
					key.type = key.type === 'password' ? 'text' : 'password';
					toggle.textContent = key.type === 'password' ? _('Show') : _('Hide');
				});
				var title = E('strong'), secret = row(_('Wi-Fi password'), key, _('WPA2-Personal · 8–63 printable ASCII characters.'));
				secret.lastChild.prepend(E('div', { 'class': 'em-secret' }, [ key, toggle ]));
				var box = E('div', { 'class': 'em-stack em-credentials' }, [ title, row(_('Wi-Fi name'), ssid), secret ]);
				return { box, ssid, key, show: function(visible, label) {
					box.hidden = !visible;
					if (!visible) key.value = ssid.value = '';
					if (!visible || title.textContent !== label) { key.type = 'password'; toggle.textContent = _('Show'); }
					title.textContent = label;
				} };
			}
			var first = credentials(''), extra = credentials('2');
			// Preserve valid drafts across inventory changes. Require fresh consent.
			var draft = content.querySelector('#em-setup[data-edited]');
			[ role, ...links, port, radio, second, mode, first.ssid, first.key, extra.ssid, extra.key, roaming ].forEach(function(field) {
				if (!draft) return;
				var old = content.querySelector('#' + field.id);
				if (!old) return;
				if (field.type === 'checkbox' || field.type === 'radio') field.checked = old.checked;
				else if (!field.options || Array.from(field.options).some(function(o) { return o.value === old.value; }))
					field.value = old.value;
			});
			var enable, issue, next = hint(''), prepare = preparation(info), guide = hint(''), advice = hint(''), summary = E('div', { id: 'em-summary' });
			var support = E('div', { 'class': 'em-support' }, [ E('strong', {}, _('Ethernet and wireless')), hint(_('Create the network here, then choose the connection on the additional router.')) ]);
			next.id = 'em-next';
			next.setAttribute('aria-live', 'polite');
			guide.id = 'em-guide';
			var ethernet = row(_('Uplink port'), port);
			var protect = button('protect', _('Enable loop protection'), 'cbi-button-action', function() {
				dialog(_('Enable loop protection'), [ hint(_('Enable STP on br-lan so the router can block network loops. The LAN may briefly disconnect.')),
					hint(_('Use checked apply. This setting stays on after EasyMesh is disabled.')) ],
					'protect-apply', _('Continue'), function() { prepareAgent(null, null, info.stpSection); });
			});
			var replace = row(_('Allow EasyMesh to manage these networks (required)'), take, _('Disabling EasyMesh restores the original Wi-Fi settings.'));
			var advanced = E('details', { id: 'em-advanced' }, [ E('summary', {}, _('Bands and roaming')), E('div', { 'class': 'em-stack' }, [
				row(_('Primary radio'), radio, _('Use the same primary band as the main router for wireless backhaul.')),
				row(_('Additional radio'), second),
				row(_('Roaming assistance'), roaming, _('Enable 802.11k/v and prplMesh steering. Leave off when using another steering service.')), availability ]) ]);
			advanced.open = !!content.querySelector('#em-advanced[open]');
			var previous = radio.value;
			function selected(field) { return choices.find(function(r) { return r.id === field.value; }); }
			function update(event) {
				var agent = role.value === 'agent', modeLink = policy(), wired = agent && modeLink !== 'wireless';
				var backup = agent && modeLink === 'auto', follow = agent && modeLink !== 'wired';
				var preparing = agent && !!info.prepare;
				prepare.hidden = !preparing;
				var main = selected(radio);
				// Switching the primary band keeps each network on its original band.
				if (event?.target === radio && main.band === selected(second)?.band) {
					second.value = previous;
					if (mode.value === 'split') {
						[ first.ssid.value, extra.ssid.value ] = [ extra.ssid.value, first.ssid.value ];
						[ first.key.value, extra.key.value ] = [ extra.key.value, first.key.value ];
					}
				}
				previous = radio.value;
				var needsProtection = backup && !main.restricted && !info.stp && !!info.stpSection && !info.dhcp && !info.blocked && info.bridge;
				protection.hidden = !needsProtection;
				settings.hidden = footer.hidden = preparing || needsProtection;
				support.hidden = agent || info.blocked || !info.bridge;
				context.textContent = preparing ? _('Prepare agent') : needsProtection ? _('Loop protection') : _('Wi-Fi settings');
				guide.hidden = !agent || preparing || info.blocked || !info.bridge || agent && info.dhcp;
				backhaul.hidden = !agent || preparing;
				ethernet.hidden = !wired || info.ports.length < 2 || preparing || needsProtection;
				portSummary.hidden = !wired || preparing || needsProtection || info.ports.length !== 1;
				Array.from(second.options).forEach(function(o, i) { o.disabled = i > 0 && choices[i-1].band === main.band; });
				if (second.selectedOptions[0] && second.selectedOptions[0].disabled) second.value = '';
				var aux = selected(second), radios = aux ? [ main, aux ] : [ main ];
				mode.options[0].disabled = !radios.every(function(r) { return r.reusable; });
				mode.options[1].disabled = !aux || !main.reusable;
				mode.options[3].disabled = !aux;
				if (mode.selectedOptions[0].disabled) mode.value = mode.options[0].disabled ? 'manual' : 'reuse';
				var split = mode.value === 'split', reuse = mode.value === 'reuse', unify = mode.value === 'unify';
				first.show(!reuse && !unify, split ? band(main) : '');
				extra.show(split, split ? band(aux) : '');
				if (guide.hidden) guide.textContent = '';
				else if (follow && main.restricted) guide.textContent = _('Open Bands and roaming to change the primary band.');
				else if (backup && !info.stp) guide.hidden = true;
				else if (backup) guide.textContent = _('Connect LAN to LAN. If Ethernet drops, try Wi-Fi on %s. The channel follows the main router.').format(band(main));
				else if (wired) guide.textContent = _('Connect the LAN ports of the two routers with one cable.');
				else guide.textContent = _('Disconnect the cable between routers. Use the main router’s %s Wi-Fi. The channel follows automatically.').format(band(main));
				var items = radios.map(function(r) { return [ band(r), r.aps.length ? r.aps[0].ssid : _('New Wi-Fi') ]; });
				summary.replaceChildren(rows(items));
				if (reuse) summary.appendChild(hint(agent ? _('Check that the Wi-Fi names and passwords match the main router.') : _('No need to re-enter passwords.')));
				replace.hidden = !radios.some(function(r) { return r.aps.length; });
				if (!event || event.target !== take) take.checked = false;
				enable = radios.some(function(r) { return r.disabled; });
				replace.firstChild.lastChild.textContent = enable ? _('Enable and secure the selected Wi-Fi networks (required)') : _('Allow EasyMesh to manage these networks (required)');
				advice.hidden = replace.hidden || reuse;
				advice.className = 'alert-message warning';
				advice.textContent = advice.hidden ? '' : unify ?
					_('Both bands will use the name and password of %s.').format(main.aps[0].ssid) : _('The settings you enter will replace the selected Wi-Fi networks.');
				issue = info.blocked ? 'conflict' : !info.bridge ? 'bridge' : agent && info.dhcp ? 'dhcp' :
					follow && main.restricted ? 'restricted' : backup && !info.stp ? 'stp' : wired && !port.value ? 'port' : '';
				if (event) notice.replaceChildren();
				validate();
			}
			function validate() {
				var reason = errors[issue];
				for (var entry of [ first, extra ]) {
					if (reason || entry.box.hidden) continue;
					var name = entry.ssid.value, key = entry.key.value;
					if (!name.trim() || !key) reason = _('Enter the Wi-Fi name and password.');
					else if (new Blob([ name ]).size > 32 || /[\x00-\x1f\x7f"\\]/.test(name) ||
						!/^[ -~]{8,63}$/.test(key) || /["\\]/.test(key)) reason = errors.credentials;
				}
				if (!reason && !extra.box.hidden && first.ssid.value === extra.ssid.value) reason = errors.duplicate;
				preview.disabled = !!reason || !replace.hidden && !take.checked;
				if (next.textContent !== (reason || '')) next.textContent = reason || '';
				next.hidden = !reason;
			}
			function inventory(radios) {
				return JSON.stringify(radios.map(function(r) {
					return [ r.id, r.band, r.disabled, r.stock, r.reusable, r.restricted, r.aps.map(ap => [ ap.id, ap.ssid ]) ];
				}));
			}
			var edits = 0;
			var preview = button('preview', _('Review changes'), 'cbi-button-positive', function() {
				var stamp = edits, reviewed = inventory([ selected(radio), selected(second) ].filter(Boolean));
				var unify = mode.value === 'unify', reuse = mode.value === 'reuse' || unify, split = mode.value === 'split';
				var link = policy(), uplink = role.value === 'agent' && link !== 'wireless' ? port.value : '';
				var args = [ role.value, link, uplink, radio.value, second.value, reuse ? '' : first.ssid.value,
					reuse ? '' : first.key.value, roaming.checked, take.checked, reuse, unify, split,
					split ? extra.ssid.value : '', split ? extra.key.value : '', enable ];
				perform('preview', args, function(v) {
					// Consent covers only the access points shown before the preview request.
					if (stamp !== edits || inventory(v.plan.selected) !== reviewed) {
						take.checked = false;
						validate();
						return message(errors.changed);
					}
					dialog(_('Review changes'), [ network(v.plan), hint(_('Wi-Fi will restart. Reconnect and confirm within 180 seconds or the original settings will be restored.')) ],
						'apply', _('Apply and test'), function() {
							if (stamp !== edits) return message(errors.changed);
							first.key.value = extra.key.value = '';
							take.checked = false;
							validate();
							perform('apply', args.concat(v.revision));
						});
				});
			});
			[ role, ...links, radio, second, port, mode, take, roaming ].forEach(function(el) { el.addEventListener('change', update); });
			var portSummary = rows([ [ _('Uplink port'), info.ports[0] ] ]);
			var protection = E('div', { 'class': 'em-stack' }, [
				hint(_('Enable loop protection before using Wi-Fi as a backup. Keep your computer connected by cable.')),
				E('div', {}, [ protect ]) ]);
			var settings = E('div', { 'class': 'em-stack' }, [ row(_('Network names and passwords'), mode),
				summary, advice, first.box, extra.box, advanced ]);
			var footer = E('div', { 'class': 'em-footer' }, [ E('div', {}, [ replace, next ]), preview ]);
			first.box.addEventListener('input', validate);
			extra.box.addEventListener('input', validate);
			var context = E('h3');
			var columns = E('div', { 'class': 'em-columns' }, [
				E('div', { 'class': 'em-pane' }, [ E('h3', {}, _('Network setup')),
					E('div', { 'class': 'em-stack' }, [ row(_('This device'), role), support, backhaul, ethernet, portSummary, guide ]) ]),
				E('div', { 'class': 'em-pane' }, [ context, prepare, protection, settings ])
			]);
			var setupBox = E('div', { 'class': 'cbi-section' }, [ columns, footer ]);
			update();
			setupBox.id = 'em-setup';
			function edited() { edits++; setupBox.dataset.edited = '1'; }
			if (draft) edited();
			setupBox.addEventListener('input', edited);
			setupBox.addEventListener('change', edited, true);
			return [ setupBox ];
		}
		function signal(state) {
			return state.associated && state.signal != null ? state.signal + ' dBm' : '—';
		}
		function dashboard(info, writableNow) {
			var transaction = [ info.transaction || '' ];
			var p = info.plan, s = info.state, owner = p.role === 'controller';
			var ready = s.ready && !info.blocked, wireless = s.link === 'wireless';
			var live = s.link === 'wired' ? _('Ethernet') : wireless ? _('Wireless') : _('Unknown');
			var cards = facts([ [ _('Status'), ready ? _('Link checks passed') : _('Waiting for the network') ],
				[ _('Device role'), roleName(p) ],
				owner ? [ _('Backhaul'), _('Ethernet and wireless') ] : [ _('Active uplink'), live ],
				owner ? [ _('AP configuration'), s.configured && s.ap ? _('Ready') : _('Waiting') ] :
				wireless ? [ _('Signal'), signal(s) ] :
				[ _('Uplink port'), s.link === 'wired' ? p.port : null ] ]);
			cards.id = 'em-overview';
			if (wireless && !owner) cards.lastChild.lastChild.id = 'em-signal';
			cards.classList.toggle('em-ready', !!ready);
			cards.firstChild.setAttribute('role', 'status');
			var actions = E('div', { 'class': 'em-actions' });
			var details = [ [ _('Controller'), s.controller ? s.peer : _('Not connected') ], [ _('Primary radio'), band(p.selected[0]) ] ];
			if (!owner) {
				details.push([ _('Backhaul policy'), policies[p.policy] ], [ _('AP configuration'), s.configured && s.ap ? _('Ready') : _('Waiting') ],
					[ _('Bridge port'), s.bridged ? s.iface : _('Not attached') ]);
				if (p.station && s.link === 'wireless') details.push([ _('Wireless association'), s.associated ? _('Connected') : _('Not connected') ],
					[ _('Frequency'), s.frequency ? s.frequency + ' MHz' : null ], [ _('Four-address mode'), s.four ? _('Enabled') : _('Not confirmed') ]);
			}
			var connection = E('details', { id: 'em-connection' }, [ E('summary', {}, _('Connection details')), facts(details) ]);
			connection.open = !!content.querySelector('#em-connection[open]');
			var parts = [ cards, rows(networkNames(p)) ];
			if (!owner && s.bridged && s.passing === false && !info.blocked)
				parts.push(hint(_('Waiting for the bridge port to start forwarding. If this persists, check for an extra cable.')));
			if (!info.pending && s.ready && !info.blocked && owner)
				parts.push(hint(_('To add a router, open EasyMesh on it and select Additional router.')));
			if (info.pending) {
				var countdown = E('strong', {}, text(timeLeft(info)));
				countdown.id = 'em-countdown';
				parts.push(countdown, hint(_('Test Wi-Fi on your phone and open the management page before keeping settings.')));
				if (writableNow) {
					var confirm = button('confirm', _('Keep settings'), 'cbi-button-positive', function() { perform('confirm', transaction); });
					confirm.disabled = !s.ready || info.blocked || info.remaining < 1;
					actions.appendChild(confirm);
					actions.appendChild(button('rollback', _('Undo changes'), 'cbi-button-neutral', function() { perform('rollback', transaction); }));
				}
			} else if (writableNow) {
				if (owner && s.ready && !info.blocked) actions.appendChild(button('pair', _('Start WPS'), 'cbi-button-action', function() {
					dialog(_('Pair a device'), [ hint(_('Start WPS on the primary radio only when your device is nearby. Other devices within range may join.')) ],
						'pair-now', _('Start WPS'), function() { perform('pair', transaction, function() { message(_('WPS started. Check the joining device for progress.')); }); });
				}));
				actions.appendChild(button('disable', _('Disable and restore'), 'cbi-button-reset', function() {
					dialog(_('Restore original settings'), [ hint(_('The mesh will stop and Wi-Fi will restart with the original settings.')) ],
						'stop', _('Disable and restore'), function() { perform('disable', transaction); });
				}));
			}
			if (info.blocked) parts.push(hint(errors[info.issue] || errors.changed));
			parts.push(connection, actions);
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
		function timeLeft(info) {
			return _('Automatic restore in %d seconds').format(info.remaining);
		}
		function draw(info) {
			var allowed = !!L.hasViewPermission();
			if (!info) {
				stale = true; fingerprint = '';
				message(_('Unable to reach EasyMesh. Reconnect to the router and refresh.'));
				if (!model || model.plan || !allowed) content.replaceChildren(button('retry', _('Retry'), 'cbi-button-action', refresh));
				return;
			}
			if (stale || model && !model.plan && info.plan) notice.replaceChildren();
			stale = false;
			// A fluctuating RSSI or countdown should not replace controls or move focus.
			var hash = JSON.stringify([ allowed, info.plan ? { ...info, remaining: info.remaining > 0,
				state: { ...info.state, signal: null } } : info ]);
			if (fingerprint === hash) {
				if (info.pending && info.plan && model.remaining !== info.remaining)
					content.querySelector('#em-countdown').textContent = timeLeft(info);
				if (info.plan && info.state.signal !== model.state.signal) {
					var value = content.querySelector('#em-signal');
					if (value) value.textContent = signal(info.state);
				}
				model = info;
				return;
			}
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