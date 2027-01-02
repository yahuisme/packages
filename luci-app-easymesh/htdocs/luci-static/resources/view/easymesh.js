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
	busy: _('Another operation is in progress. Try again shortly.'),
	conflict: _('Check for pending changes, other mesh services or interface conflicts.'),
	changed: _('Settings changed. Review the current settings and try again.'),
	credentials: _('Enter a name of 1–32 bytes and a password of 8–63 printable ASCII characters. Omit double quotes and backslashes.'),
	duplicate: _('Use different names for the two bands, or select “Use the same name and password”.'),
	radio: _('Select an enabled radio for each band. Guest networks, multiple interfaces and custom settings can prevent setup.'),
	port: _('Select the LAN port connected to the main router. It must belong to br-lan.'),
	bridge: _('The LAN must use br-lan. Check Network → Interfaces.'),
	dhcp: _('Disconnect the uplink. Under Network → Interfaces → LAN, set a unique address on the main router’s subnet. Disable DHCPv4, DHCPv6, RA and NDP proxy before reconnecting.'),
	restricted: _('This band has a custom channel list. Choose another band or use Ethernet only.'),
	stp: _('Enable STP on br-lan to use “Prefer Ethernet”.'),
	take: _('Review the selected Wi-Fi networks and allow EasyMesh to manage them.'),
	pending: _('Finish or undo the current setup first.'),
	expired: _('The confirmation period ended. Refresh to check recovery.'),
	service: _('A service failed to start or stop. Check recovery status and the system log.'),
	offline: _('Wait for the controller, access point and backhaul checks to pass.'),
	unavailable: _('The operation is unavailable. Check prplMesh and wpad.'),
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
	var items = [ [ _('Device role'), roleName(p) ],
		[ _('Backhaul'), p.role === 'controller' ? _('Ethernet and wireless') : policies[p.policy] ] ];
	if (p.port) items.push([ _('Uplink port'), p.port ]);
	if (p.follow) items.push([ _('Uplink channel'), _('Auto · %s').format(band(p.selected[0])) ]);
	var names = networkNames(p);
	names[0][0] += ' · ' + _('Primary');
	return E('div', { 'class': 'em-review' }, [ rows(items), E('strong', {}, text(_('Wi-Fi after applying'))), rows(names) ]);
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
		#em-root .em-pair{display:grid;gap:16px 24px;grid-template-columns:minmax(0,1fr)}
		#em-root .em-pair:not(:has(> :not([hidden]))){display:none}
		#em-root .em-pane+.em-pane{border-top:1px solid var(--edge);padding-top:24px;margin-top:24px}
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
		[data-darkmode] #em-root .em-option input:not(:checked)::before{border-color:var(--muted)}
		#em-root .em-option p{padding-inline-start:24px}
		#em-root .em-footer,#em-root .em-actions,.em-dialog-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px;justify-content:flex-end}
		#em-root .em-footer{border-top:1px solid var(--edge);margin-top:16px;padding-top:8px;justify-content:space-between}
		#em-root .em-footer>div{min-width:0;flex:1 1 240px}#em-root #em-next{color:var(--warning,inherit);margin-top:8px}
		#em-root #em-next:first-child,#em-root [hidden]+#em-next{margin:0}
		#em-root .em-actions:not(:empty),.em-dialog-actions{margin-top:16px}
		#em-root .cbi-button:disabled{background:var(--surface-sunken,#8881)!important;color:var(--muted)!important;box-shadow:none;border:1px solid var(--edge)!important;opacity:1;cursor:not-allowed}
		#em-root :is(#em-preview,#em-confirm,#em-prepare,#em-protect):enabled,#modal_overlay .em-dialog .cbi-button-positive{background:var(--brand-hover,#096a9a);border-color:transparent;color:var(--on-brand,#fff);font-weight:600}
		#em-root :is(#em-preview,#em-confirm,#em-prepare,#em-protect):enabled:hover,#modal_overlay .em-dialog .cbi-button-positive:hover{filter:brightness(.92)}
		#em-root #em-preview{margin-inline-start:auto;padding-inline:24px;min-height:44px}
		#em-root summary{cursor:pointer;padding:12px 0;min-height:44px;font-weight:500;box-sizing:border-box;line-height:1.5}
		#em-root details{border-top:1px solid var(--edge)}#em-root details[open] summary{margin-bottom:8px}
		#em-root #em-connection{margin-top:16px}
		#em-root .em-rows>div,.em-review .em-rows>div{display:grid;grid-template-columns:minmax(72px,26%) minmax(0,1fr);align-items:baseline;gap:8px;min-width:0;padding:8px 0}
		#em-root .em-rows span{color:var(--muted)}
		.em-review .em-rows>div{grid-template-columns:minmax(0,2fr) minmax(0,3fr);line-height:1.5;overflow-wrap:anywhere}
		.em-review .em-rows:first-child span{color:var(--text-muted,inherit)}
		.em-review .em-rows strong{text-align:end}
		.em-review>strong{display:block;margin-top:8px;padding-top:16px;border-top:1px solid var(--hairline,#8884)}
		.em-review{margin-bottom:12px}
		#em-root .em-rows strong,.em-review .em-rows strong{unicode-bidi:plaintext;white-space:pre-wrap;font-weight:600}
		#em-root #em-role{grid-template-columns:repeat(2,minmax(0,1fr));gap:24px}
		#em-root #em-role label{justify-content:flex-start;text-align:start;gap:12px;border-radius:8px;margin:0;padding:8px 16px}
		#em-root #em-role strong,#em-root #em-role small{display:block;line-height:1.5}
		#em-root #em-role small,#em-root #em-key-help,#em-root .em-current{color:var(--muted);font-size:inherit;font-weight:400;line-height:1.5}
		[data-darkmode=true] #em-root{--muted:#b6c1ce}
		#em-root #em-role label:has(:checked) strong{color:color-mix(in srgb,var(--accent) 75%,currentColor)}
		#em-root .em-error{display:block;color:var(--danger,#b52b29);line-height:1.5;margin-top:4px}
		#em-root input[aria-invalid=true]{border-color:var(--danger,#b52b29)}
		#em-root .em-pane .alert-message{margin:0}
		#em-root .em-band{display:flex;align-items:baseline;gap:4px 12px;flex-wrap:wrap;justify-content:space-between}
		#em-root .em-current{white-space:pre-wrap;unicode-bidi:plaintext;min-width:0}
		#em-root #em-summary{display:grid;gap:8px 24px;grid-template-columns:minmax(0,1fr)}
		#em-root #em-summary p{grid-column:1/-1}
		#em-root #em-port{min-height:44px}
		#em-root #em-bands{grid-template-columns:repeat(2,minmax(0,1fr))}
		#em-root #em-bands label:only-of-type{grid-column:1/-1;border-radius:8px}
		#em-root #em-bands label:has(:disabled){cursor:default}
		#em-root #em-mode{min-height:44px}
		#em-root #em-key-help{text-wrap:balance}
		#em-root .em-manage,#em-root .em-heading{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
		#em-root .em-heading{margin-bottom:16px}
		#em-root .em-heading h3{margin:0;padding:0;border:0}
		#em-root .em-manage button,#em-root .em-heading button{margin:0;margin-inline-start:auto;min-height:44px}
		#em-root #em-count{font-weight:400;font-variant-numeric:tabular-nums}
		#em-root #em-overview>div:first-child strong:before,#em-root .em-device summary small:before{content:'';display:inline-block;width:8px;height:8px;margin-inline-end:8px;vertical-align:.1em;border-radius:50%;background:currentColor}
		#em-root #em-signal[data-bars]:before{content:'';display:inline-block;width:19px;height:15px;margin-inline-end:8px;background:linear-gradient(to right,currentColor var(--level,100%),var(--edge) 0);clip-path:polygon(0 100%,0 80%,16% 80%,16% 100%,28% 100%,28% 55%,44% 55%,44% 100%,56% 100%,56% 28%,72% 28%,72% 100%,84% 100%,84% 0,100% 0,100% 100%)}
		#em-root #em-signal[data-bars='1']{--level:22%}#em-root #em-signal[data-bars='2']{--level:50%}#em-root #em-signal[data-bars='3']{--level:78%}
		#em-root #em-trial strong+p{margin-top:8px}
		#em-root .em-device summary{display:grid;grid-template-columns:minmax(0,1fr) auto 8px;align-items:center;gap:0 12px;margin:0}
		#em-root .em-device summary::-webkit-details-marker{display:none}
		#em-root .em-device summary span{grid-row:2;grid-column:1;color:var(--muted);font-variant-numeric:tabular-nums}
		#em-root .em-device summary small{grid-area:1/2/3/3;color:var(--muted);font-size:inherit}
		#em-root .em-device summary .em-online{color:var(--success,#238463)}
		#em-root .em-device summary:after{content:'';grid-area:1/3/3/4;width:6px;height:6px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
		#em-root .em-device[open] summary:after{transform:rotate(45deg)}
		#em-root .em-device .em-rows{padding-bottom:8px}
		#em-root .em-device .em-rows strong{font-weight:400}
		#em-root .em-path summary strong,#em-root .em-path summary span,#em-root .em-path .em-rows{margin-inline-start:var(--em-indent)}
		#em-root .em-path summary strong{position:relative}
		#em-root .em-path summary strong:before{content:'';position:absolute;inset-inline-start:-16px;top:0;width:9px;height:.75em;border-inline-start:1px solid;border-bottom:1px solid;border-end-start-radius:3px;opacity:.5}
		#em-root .em-credentials{gap:16px}
		#em-root .em-band:has(>strong:empty){display:none}
		#em-root .em-pane:has(>:not([hidden])>#em-advanced:not([open]))+.em-footer{margin-top:0}
		#em-root .em-facts,.em-dialog .em-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 24px;margin:8px 0 16px}
		#em-root .em-facts>div,.em-dialog .em-facts>div{min-width:0;overflow-wrap:anywhere;line-height:1.5;font-variant-numeric:tabular-nums}
		#em-root .em-facts small,.em-dialog .em-facts small{display:block;color:var(--text-muted,inherit);font-size:.93em}
		#em-root .em-facts strong,.em-dialog .em-facts strong{display:block;font-weight:600}
		#em-root #em-overview{gap:8px;margin:0 0 16px}
		#em-root #em-overview>div{display:flex;flex-direction:column;justify-content:center;min-height:96px;gap:4px;box-sizing:border-box;padding:8px 16px;background:var(--surface,transparent);border:1px solid var(--edge);border-radius:6px}
		#em-root #em-overview strong{font-size:1.125em}
		#em-root #em-overview>div:first-child strong{color:var(--accent)}#em-root #em-overview.em-ready>div:first-child strong{color:var(--success,#238463)}
		#em-root #em-overview.em-blocked>div:first-child strong{color:var(--danger,#b52b29)}
		#em-root #em-trial{padding:16px;margin:16px 0;background:var(--surface-sunken,#8881);border-radius:8px}
		#em-root #em-countdown{display:block;font-variant-numeric:tabular-nums}
		#em-root #em-trial progress{display:block;width:100%;height:8px;margin:8px 0 12px;accent-color:var(--accent);appearance:none;border:0;border-radius:4px;overflow:hidden;background:var(--edge)}
		#em-root #em-trial progress::-webkit-progress-bar{background:transparent}
		#em-root #em-trial progress::-webkit-progress-value{background:var(--accent)}
		#em-root #em-trial progress::-moz-progress-bar{background:var(--accent)}
		#em-root .em-manage #em-disable{background:transparent;color:var(--muted);box-shadow:none;border-color:var(--edge)}#em-root .em-manage #em-disable:hover{color:var(--danger,#ad2323)}
		@container(min-width:736px){#em-root .em-facts{grid-template-columns:repeat(4,minmax(0,1fr))}}
		@container(min-width:656px){#em-root .em-pair,#em-root #em-summary{grid-template-columns:repeat(2,minmax(0,1fr))}
		#em-root .em-device summary{grid-template-columns:minmax(0,1fr) 35% auto 8px}
		#em-root .em-path summary span{margin-inline-start:0}
		#em-root .em-device summary span,#em-root .em-device summary small,#em-root .em-device summary:after{grid-area:auto}
		@supports(grid-template-rows:subgrid){#em-root .em-credentials:has(.em-band>strong:not(:empty)){grid-row:span 3;grid-template-rows:subgrid}}
		#em-root .em-credentials:has(.em-band>strong:empty){grid-column:1/-1;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px}}
		@container(max-width:655px){
		#em-root #em-role{gap:8px}
		#em-root .em-credentials+.em-credentials{border-top:1px solid var(--edge);padding-top:16px}
		#em-root .em-pane+.em-pane{padding-top:16px;margin-top:16px}
		#em-root .em-pane h3{margin-bottom:12px}
		#em-root .em-stack,#em-root .em-pair{row-gap:12px}}
		@container(max-width:540px){#em-root :is(button,select,input[type=text],input[type=password]){min-height:44px}#em-root #em-overview>div{padding:8px}#em-root .em-footer>button,#em-root #em-protect,#em-root #em-prepare{width:100%}#em-root .em-actions button{flex:auto}#em-root .em-links label{gap:4px}#em-root #em-role label{flex-direction:row;gap:8px;padding:8px}#em-root .em-facts{gap:12px}}
		@container(max-width:350px){#em-root #em-overview{grid-template-columns:1fr}#em-root #em-policy label{flex-direction:column}}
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
			if (mounting) return;
			if (busy || refreshing || modal || document.visibilityState === 'hidden') return;
			refreshing = true;
			var stamp = serial;
			return status().then(function(v) {
				if (root.isConnected && stamp === serial && !busy && !modal) draw(v);
			}).finally(function() {
				refreshing = false;
				// An action may have finished while its follow-up read was still blocked.
				if (stamp !== serial) return refresh();
			});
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
					if (lan?.['.type'] !== 'interface' || lan.device !== 'br-lan' || lan.proto !== 'static' ||
					    pool?.['.type'] !== 'dhcp' || pool.interface !== 'lan')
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
					message(_('Could not complete network setup. Check permissions and pending changes in LuCI.'));
					ui.changes.init();
				}
			} finally { busy = false; }
		}
		function preparation(info) {
			if (!info.prepare) return E('div');
			var ip = E('input', { id: 'em-address', type: 'text', inputmode: 'decimal', autocomplete: 'off', maxlength: '15' });
			var prefix = info.prepare.slice(0, info.prepare.lastIndexOf('.') + 1);
			var prepare = button('prepare', _('Prepare additional router'), 'cbi-button-action', function() {
				var address = ip.value;
				dialog(_('Prepare additional router'), [ facts([ [ _('Current management address'), info.prepare ], [ _('New management address'), address ] ]),
					hint(_('Keep only the cable to your computer connected. This disables DHCPv4, DHCPv6, RA and NDP proxy on the LAN. Disabling EasyMesh will not undo these changes.')),
					hint(_('If prompted, select “Apply checked”. Sign in at %s before the countdown ends. If you cannot reconnect, wait for rollback.').format(address)) ],
					'prepare-apply', _('Continue'), function() { prepareAgent(info.prepare, address); });
			});
			function validateAddress() {
				var last = ip.value.slice(prefix.length);
				prepare.disabled = stale || !ip.value.startsWith(prefix) || !/^[1-9][0-9]{0,2}$/.test(last) || +last > 254 || ip.value === info.prepare;
			}
			var old = content.querySelector('#em-address');
			if (old && old.dataset.original === info.prepare) ip.value = old.value;
			ip.dataset.original = info.prepare;
			validateAddress();
			ip.addEventListener('input', validateAddress);
			return E('div', { 'class': 'em-stack' }, [ hint(_('Disconnect the uplink. Connect your computer directly to a LAN port on this router.')),
				row(_('New management address'), ip, _('Choose a free address starting with %s on the main router’s subnet, outside its DHCP pool.').format(prefix)), E('div', {}, [ prepare ]) ]);
		}
		function setup(info) {
			var choices = info.radios.filter(function(r) { return (!r.disabled || r.stock) && !r.blocked; }).sort(function(a,b) { return b.band.localeCompare(a.band); });
			var availability = rows(info.radios.map(function(r) {
				return [ nameOf(r), r.disabled ? _('Disabled') : r.blocked ? _('Incompatible configuration') : _('Available') ];
			}));
			if (!choices.length) {
				return [ section(_('Radio status'), [ hint(errors.radio), availability ]) ];
			}
			var options = choices.map(function(r) { return [ r.id, nameOf(r) ]; });
			var role = E('fieldset', { 'class': 'em-links', id: 'em-role' }, [ E('legend', {}, _('This device')) ]);
			function roleCard(value, label, action) {
				var input = E('input', { id: 'em-' + value, type: 'radio', name: 'em-role', value });
				role.appendChild(E('label', { 'for': input.id }, [ input, E('span', {}, [ E('strong', {}, label), E('small', {}, action) ]) ]));
				return input;
			}
			var controller = roleCard('controller', _('Main router'), _('Create a network'));
			var agentRole = roleCard('agent', _('Additional router'), _('Join a network'));
			(info.prepared ? agentRole : controller).checked = true;
			var backhaul = E('fieldset', { 'class': 'em-links', id: 'em-policy' }, [ E('legend', {}, _('Connection mode')) ]);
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
					agentRole.checked = true;
					links[2].checked = true;
				}
				if (resume) sessionStorage.removeItem('easymesh.stp');
			} catch (e) {}
			var port = select('port', info.ports.map(function(p) { return [ p, p ]; }));
			var radio = select('radio', options), second = select('second', [ [ '', _('None') ] ].concat(options));
			var mode = select('mode', [ [ 'reuse', _('Keep local Wi-Fi names and passwords') ], [ 'unify', _('Use the primary band’s name and password') ],
				[ 'manual', _('Enter a new name and password') ], [ 'split', _('Set names and passwords separately') ] ]);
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
				var title = E('strong'), current = E('small', { 'class': 'em-current' });
				var nameRow = row(_('Wi-Fi name'), ssid), secret = row(_('Wi-Fi password'), key);
				secret.lastChild.prepend(E('div', { 'class': 'em-secret' }, [ key, toggle ]));
				function errorFor(input, line) {
					var error = E('small', { id: input.id + '-error', 'class': 'em-error', 'aria-live': 'polite' });
					input.setAttribute('aria-describedby', error.id + (input === key ? ' em-key-help' : ''));
					line.lastChild.appendChild(error);
					return function(message) {
						if (error.textContent === message && input.hasAttribute('aria-invalid')) return;
						error.textContent = message;
						error.hidden = !message;
						input.setAttribute('aria-invalid', String(!!message));
					};
				}
				var box = E('div', { 'class': 'em-stack em-credentials', role: 'group' }, [ E('div', { 'class': 'em-band' }, [ title, current ]), nameRow, secret ]);
				return { box, ssid, key, nameError: errorFor(ssid, nameRow), keyError: errorFor(key, secret), show: function(visible, radio) {
					var label = radio ? band(radio) : '';
					box.hidden = !visible;
					if (!visible) key.value = ssid.value = '';
					if (!visible || title.textContent !== label) { key.type = 'password'; toggle.textContent = _('Show'); }
					title.textContent = label;
					current.textContent = radio ? currentName(radio) : '';
					box.setAttribute('aria-label', label || _('Wi-Fi settings'));
				} };
			}
			var first = credentials(''), extra = credentials('2');
			// Preserve valid drafts across inventory changes. Require fresh consent.
			var draft = content.querySelector('#em-setup[data-edited]');
			if (draft) {
				for (var field of [ controller, agentRole, ...links, port, mode, roaming ]) {
					var old = draft.querySelector('#' + field.id);
					if (!field.options) field.checked = old.checked;
					else if (Array.from(field.options).some(o => o.value === old.value)) field.value = old.value;
				}
				// Keep split credentials with their radio, even if the primary disappears.
				var mainId = draft.querySelector('#em-radio').value;
				var extraId = draft.querySelector('#em-second').value;
				var remaining = [ mainId, extraId ].filter(function(id) {
					var old = model.radios.find(r => r.id === id);
					return old && choices.some(r => r.id === id && r.band === old.band);
				});
				radio.value = remaining[0] || primary.id;
				second.value = remaining[1] || '';
				function restore(entry, suffix) {
					entry.ssid.value = draft.querySelector('#em-ssid' + suffix).value;
					entry.key.value = draft.querySelector('#em-key' + suffix).value;
				}
				if (remaining.length) {
					restore(first, mode.value === 'split' && remaining[0] === extraId ? '2' : '');
					if (mode.value === 'split' && second.value) restore(extra, '2');
				}
			}
			var enable, issue, next = hint(''), prepare = preparation(info), guide = hint(''), advice = hint(''), summary = E('div', { id: 'em-summary' });
			var support = hint(_('Ethernet and wireless are supported. Choose the connection mode on the additional router.'));
			support.classList.add('em-support');
			next.id = 'em-next';
			next.setAttribute('aria-live', 'polite');
			guide.id = 'em-guide';
			var ethernet = row(_('Uplink port'), port);
			var protect = button('protect', _('Enable loop protection'), 'cbi-button-action', function() {
				dialog(_('Enable loop protection'), [ hint(_('Enable STP on br-lan to reduce the risk of loops. LAN access may briefly drop.')),
					hint(_('If prompted, select “Apply checked”. STP stays enabled when you disable EasyMesh.')) ],
					'protect-apply', _('Continue'), function() { prepareAgent(null, null, info.stpSection); });
			});
			var replace = row(_('Allow EasyMesh to manage these networks (required)'), take, _('Disabling EasyMesh restores the previous Wi-Fi settings.'));
			var bands = E('fieldset', { id: 'em-bands', 'class': 'em-links' }, [ E('legend', {}, _('Wi-Fi bands')) ]);
			var checks = new Map();
			for (let r of choices) {
				if (checks.has(r.band)) continue;
				var check = E('input', { type: 'checkbox', id: 'em-band-' + r.band });
				checks.set(r.band, check);
				bands.appendChild(E('label', { 'for': check.id }, [ check, text(band(r)) ]));
				check.addEventListener('change', function(event) {
					if (event.target.checked) {
						var candidate = choices.find(c => c.band === r.band && c.reusable) || r;
						second.value = candidate.id;
					} else if (second.value) {
						if (selected(radio).band === r.band) {
							radio.value = second.value;
							if (mode.value === 'split') {
								first.ssid.value = extra.ssid.value;
								first.key.value = extra.key.value;
							}
						}
						second.value = '';
					}
					update(event);
				});
			}
			var modeRow = row(_('Name and password'), mode);
			var primaryRow = row(_('Primary band'), radio, _('Use the same primary band as the main router for wireless backhaul.'));
			var extraRow = row(_('Additional band'), second);
			var multiple = choices.length > checks.size;
			var advanced = E('details', { id: 'em-advanced' }, [ E('summary', {}, _('Advanced settings')), E('div', { 'class': 'em-stack' }, [
				E('div', { 'class': 'em-pair' }, [ primaryRow, extraRow ]),
				row(_('Roaming assistance'), roaming, _('Enable 802.11k/v and prplMesh steering. Leave off when using another steering service.')), availability ]) ]);
			advanced.open = !!content.querySelector('#em-advanced[open]');
			var previous = radio.value;
			function currentName(r) { return _('Current: %s').format(r.aps[0]?.ssid || _('Not configured')); }
			function selected(field) { return choices.find(function(r) { return r.id === field.value; }); }
			function update(event) {
				var agent = agentRole.checked, modeLink = policy(), wired = agent && modeLink !== 'wireless';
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
				context.textContent = preparing ? _('Prepare additional router') : needsProtection ? _('Loop protection') : _('Wi-Fi settings');
				guide.hidden = !agent || preparing || info.blocked || !info.bridge || agent && info.dhcp;
				backhaul.hidden = !agent || preparing;
				ethernet.hidden = !wired || info.ports.length < 2 || preparing || needsProtection;
				portSummary.hidden = !wired || preparing || needsProtection || info.ports.length !== 1;
				Array.from(second.options).forEach(function(o, i) { o.disabled = i > 0 && choices[i-1].band === main.band; });
				if (second.selectedOptions[0] && second.selectedOptions[0].disabled) second.value = '';
				var aux = selected(second), radios = aux ? [ main, aux ] : [ main ];
				for (var [ name, field ] of checks) {
					field.checked = main.band === name || aux?.band === name;
					field.disabled = field.checked && !aux;
				}
				mode.options[0].disabled = !radios.every(function(r) { return r.reusable; });
				mode.options[1].disabled = !aux || !main.reusable;
				mode.options[3].disabled = mode.options[3].hidden = !aux;
				mode.options[1].hidden = !aux;
				var manual = aux ? _('Use the same name and password') : _('Enter a new name and password');
				if (mode.options[2].textContent !== manual) mode.options[2].textContent = manual;
				modeRow.hidden = !aux && !main.reusable;
				primaryRow.hidden = !aux && !multiple;
				extraRow.hidden = !multiple || !aux;
				if (mode.selectedOptions[0].disabled) mode.value = mode.value === 'split' || mode.options[0].disabled ? 'manual' : 'reuse';
				var split = mode.value === 'split', reuse = mode.value === 'reuse', unify = mode.value === 'unify';
				first.show(!reuse && !unify, split && main);
				extra.show(split, split && aux);
				inputs.hidden = reuse || unify;
				if (guide.hidden) guide.textContent = '';
				else if (follow && main.restricted) {
					guide.hidden = primaryRow.hidden;
					guide.textContent = _('Open Advanced settings to change the primary band.');
				} else if (backup && !info.stp) guide.hidden = true;
				else if (backup) guide.textContent = _('Connect the LAN ports with one cable. If Ethernet fails, the router will try %s Wi-Fi.').format(band(main));
				else if (wired) guide.textContent = _('Connect the LAN ports of the two routers with one cable.');
				else guide.textContent = _('Disconnect the cable between routers. Use the main router’s %s Wi-Fi.').format(band(main));
				replace.hidden = !radios.some(function(r) { return r.aps.length; });
				summary.hidden = split || replace.hidden;
				summary.replaceChildren();
				if (!summary.hidden) {
					for (var r of radios)
						summary.appendChild(E('div', { 'class': 'em-band' }, [ E('strong', {}, text(band(r))),
							E('small', { 'class': 'em-current' }, text(currentName(r))) ]));
					if (reuse) summary.appendChild(hint(agent ? _('Check that the name and password for each band match the main router’s settings.') : _('No need to re-enter passwords.')));
				}
				take.checked = false;
				enable = radios.some(function(r) { return r.disabled; });
				replace.firstChild.lastChild.textContent = enable ? _('Enable the selected radios and let EasyMesh manage their Wi-Fi settings (required)') : _('Allow EasyMesh to manage these networks (required)');
				advice.hidden = replace.hidden || reuse;
				advice.className = unify ? 'alert-message warning' : 'cbi-section-descr';
				advice.textContent = advice.hidden ? '' : unify ?
					_('Both bands will use the name and password of “%s”.').format(main.aps[0].ssid) : _('The new names and passwords will replace the current ones on the selected bands.');
				issue = info.blocked ? 'conflict' : !info.bridge ? 'bridge' : agent && info.dhcp ? 'dhcp' :
					follow && main.restricted ? 'restricted' : backup && !info.stp ? 'stp' : wired && !port.value ? 'port' : '';
				validate(event);
			}
			function validate(event) {
				if (event && !stale && notice.firstChild) notice.replaceChildren();
				var reason = errors[issue], incomplete = false, nameInvalid = false, keyInvalid = false;
				for (var entry of [ first, extra ]) {
					if (entry.box.hidden) continue;
					var name = entry.ssid.value, key = entry.key.value;
					var badName = name && (!name.trim() || new Blob([ name ]).size > 32 || /[\x00-\x1f\x7f"\\]/.test(name));
					var badKey = key && (!/^[ -~]{8,63}$/.test(key) || /["\\]/.test(key));
					var duplicate = entry === extra && name && name === first.ssid.value;
					entry.nameError(badName ? _('Use 1–32 bytes. The name cannot be blank or contain control characters, double quotes or backslashes.') : duplicate ? errors.duplicate : '');
					entry.keyError(badKey ? _('Use 8–63 printable ASCII characters without double quotes or backslashes.') : '');
					if (badKey) keyInvalid = true;
					if (badName || duplicate) nameInvalid = true;
					if (!name || !key) incomplete = true;
				}
				if (incomplete && !reason && !nameInvalid && !keyInvalid && (event || edits || agentRole.checked || draft))
					reason = _('Enter the Wi-Fi name and password.');
				keyHelp.hidden = keyInvalid;
				preview.disabled = stale || incomplete || nameInvalid || keyInvalid || !!reason || !replace.hidden && !take.checked;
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
				var link = policy(), uplink = agentRole.checked && link !== 'wireless' ? port.value : '';
				var args = [ agentRole.checked ? agentRole.value : controller.value, link, uplink, radio.value, second.value, reuse ? '' : first.ssid.value,
					reuse ? '' : first.key.value, roaming.checked, take.checked, reuse, unify, split,
					split ? extra.ssid.value : '', split ? extra.key.value : '', enable ];
				perform('preview', args, function(v) {
					// Consent covers only the access points shown before the preview request.
					if (stamp !== edits || inventory(v.plan.selected) !== reviewed) {
						take.checked = false;
						validate();
						return message(errors.changed);
					}
					dialog(_('Review changes'), [ network(v.plan), hint(_('Wi-Fi will restart. Reconnect and confirm within 180 seconds. Otherwise, EasyMesh will attempt to restore the previous settings.')) ],
						'apply', _('Apply and test'), function() {
							if (stamp !== edits) return message(errors.changed);
							first.key.value = extra.key.value = '';
							take.checked = false;
							validate();
							perform('apply', args.concat(v.revision));
						});
				});
			});
			take.addEventListener('change', validate);
			[ controller, agentRole, ...links, radio, second, port, mode, roaming ].forEach(function(el) { el.addEventListener('change', update); });
			var portSummary = rows([ [ _('Uplink port'), info.ports[0] ] ]);
			var protection = E('div', { 'class': 'em-stack' }, [
				hint(_('Enable loop protection for wireless backup. Keep your computer connected by cable.')),
				E('div', {}, [ protect ]) ]);
			var inputGrid = E('div', { 'class': 'em-pair' }, [ first.box, extra.box ]);
			var keyHelp = E('small', { id: 'em-key-help' }, _('WPA2-Personal password: 8–63 printable ASCII characters.'));
			var inputs = E('div', { 'class': 'em-stack' }, [ inputGrid, keyHelp ]);
			var settings = E('div', { 'class': 'em-stack' }, [
				E('div', { 'class': 'em-pair' }, [ bands, modeRow ]), summary,
				advice, inputs, advanced ]);
			var footer = E('div', { 'class': 'em-footer' }, [ E('div', {}, [ replace, next ]), preview ]);
			inputGrid.addEventListener('input', validate);
			var context = E('h3');
			var setupBox = E('div', { 'class': 'cbi-section' }, [
				E('div', { 'class': 'em-pane' }, [ E('h3', {}, _('Network setup')),
					E('div', { 'class': 'em-stack' }, [ role, support,
						E('div', { 'class': 'em-pair' }, [ backhaul, ethernet, portSummary ]), guide ]) ]),
				E('div', { 'class': 'em-pane' }, [ context, prepare, protection, settings ]), footer ]);
			update();
			setupBox.id = 'em-setup';
			function edited() { edits++; setupBox.dataset.edited = '1'; }
			if (draft) edited();
			setupBox.addEventListener('input', edited);
			setupBox.addEventListener('change', edited, true);
			return [ setupBox ];
		}
		function signal(el, state) {
			var dbm = state.associated ? state.signal : null;
			el.textContent = dbm == null ? '—' : dbm + ' dBm';
			// Bars are an approximate RSSI guide, not a link quality test.
			if (dbm == null || dbm >= 0) delete el.dataset.bars;
			else el.dataset.bars = dbm >= -55 ? 4 : dbm >= -67 ? 3 : dbm >= -75 ? 2 : 1;
		}
		function dashboard(info, writableNow, retainedDevices) {
			var transaction = [ info.transaction || '' ];
			var p = info.plan, s = info.state, owner = p.role === 'controller';
			var ready = s.ready && !info.blocked, wireless = s.link === 'wireless';
			var live = s.link === 'wired' ? _('Ethernet') : wireless ? _('Wireless') : _('Unknown');
			var expired = info.pending && info.remaining < 1;
			var stateLabel = info.blocked ? _('Check settings') : ready ? _('Link checks passed') : _('Setting up the connection');
			if (expired) stateLabel = info.blocked ? _('Check recovery') : _('Recovery pending');
			var cards = facts([ [ _('Status'), stateLabel ],
				[ _('Device role'), roleName(p) ],
				owner ? [ _('Backhaul'), _('Ethernet and wireless') ] : [ _('Active uplink'), live ],
				owner ? [ _('Access point'), s.configured && s.ap ? _('Ready') : _('Waiting') ] :
				wireless ? [ _('Signal'), null ] :
				[ _('Uplink port'), s.link === 'wired' ? p.port : null ] ]);
			cards.id = 'em-overview';
			if (wireless && !owner) {
				cards.lastChild.lastChild.id = 'em-signal';
				signal(cards.lastChild.lastChild, s);
			}
			cards.classList.toggle('em-ready', ready && !expired);
			cards.classList.toggle('em-blocked', !!info.blocked);
			cards.firstChild.setAttribute('role', 'status');
			var actions = E('div', { 'class': 'em-actions' });
			var details = [ [ _('Controller'), s.controller ? s.peer : _('Not connected') ], [ _('Primary band'), band(p.selected[0]) ] ];
			if (!owner) {
				details.push([ _('Connection mode'), policies[p.policy] ], [ _('Access point'), s.configured && s.ap ? _('Ready') : _('Waiting') ],
					[ _('Bridge port'), s.bridged ? s.iface : _('Not attached') ]);
				if (s.bridged && s.passing === false) details.push([ _('Bridge forwarding'), _('Waiting') ]);
				if (p.station && s.link === 'wireless') details.push([ _('Wireless association'), s.associated ? _('Connected') : _('Not connected') ],
					[ _('Link frequency'), s.frequency ? s.frequency + ' MHz' : null ], [ _('Four-address mode'), s.four ? _('Enabled') : _('Not confirmed') ]);
			}
			var connection = E('details', { id: 'em-connection' }, [ E('summary', {}, _('Connection details')), facts(details) ]);
			connection.open = !!content.querySelector('#em-connection[open]');
			var parts = [ cards ], waiting;
			if (info.blocked) waiting = info.issue === 'changed' ?
				_('Configuration changed outside EasyMesh. Review the changes before restoring.') : errors[info.issue] || errors.changed;
			else if (!ready) {
				if (!owner && s.link === 'wired' && s.bridged && s.passing === false)
					waiting = _('If the connection stalls, check that only one cable links the routers.');
				else if (wireless && !owner && !s.associated) waiting = _('Check that both routers use the same Wi-Fi name and password on the primary band.');
				else if (wireless && !owner && (!s.four || !s.passing)) waiting = _('Wi-Fi connected. Waiting for the wireless bridge to be ready.');
				else if (!s.controller && !owner) waiting = _('Waiting for the main router.');
				else if (!s.ap || !s.configured) waiting = _('Waiting for Wi-Fi to start.');
				else if (!owner) waiting = _('Check the uplink to the main router.');
				else waiting = _('Setting up the connection');
			}
			if (info.pending) {
				var countdown = E('strong', { id: 'em-countdown' }, text(timeLeft(info)));
				var trial = E('div', { id: 'em-trial' }, [ countdown ]);
				if (expired) {
					trial.appendChild(hint(info.blocked ? waiting : _('Refresh the status to check whether the previous settings were restored.')));
					actions.appendChild(button('refresh', _('Refresh status'), 'cbi-button-action', refresh));
				} else {
					trial.appendChild(E('progress', { max: 180, value: String(info.remaining), 'aria-labelledby': countdown.id }));
					if (waiting) trial.appendChild(hint(waiting));
					else if (writableNow) trial.appendChild(hint(_('Connect to Wi-Fi and check that you can open the main router’s management page.')));
					if (writableNow) {
						var confirm = button('confirm', _('Keep settings'), 'cbi-button-positive', function() { perform('confirm', transaction); });
						confirm.disabled = !ready;
						actions.appendChild(confirm);
					}
				}
				if (writableNow)
					actions.appendChild(button('rollback', _('Undo changes'), 'cbi-button-neutral', function() { perform('rollback', transaction); }));
				if (actions.childNodes.length) trial.appendChild(actions);
				parts.push(trial);
			} else {
				if (waiting) parts.push(hint(waiting));
				else if (owner && writableNow) parts.push(hint(_('On the router you want to add, open EasyMesh and select “Additional router”.')));
				if (owner && ready && writableNow) actions.appendChild(button('pair', _('Start WPS'), 'cbi-button-action', function() {
					dialog(_('Pair a device'), [ hint(_('WPS opens a pairing window on the primary band. Nearby devices may also join.')) ],
						'pair-now', _('Start WPS'), function() { perform('pair', transaction, function() { message(_('WPS started. Check the device for pairing progress.')); }); });
				}));
			}
			parts.push(rows(networkNames(p)), connection);
			if (!info.pending && actions.childNodes.length) parts.push(actions);
			var result = [ section(info.pending ? _('Verify your connection') : _('Network overview'), parts) ];
			if (retainedDevices) result.push(retainedDevices);
			else if (owner && info.active) {
				var nodes = E('div', { 'class': 'em-devices', 'aria-live': 'polite' });
				var count = E('span', { id: 'em-count', 'aria-live': 'polite' });
				var query = button('nodes', _('Refresh'), 'cbi-button-action', function() {
					query.disabled = true;
					api.topology().then(function(v) {
						if (!nodes.isConnected) return;
						if (!v.ok || !v.nodes?.length) throw new Error();
						var children = new Map(), shown = new Set(), list = document.createDocumentFragment();
						for (var n of v.nodes) {
							if (!n.connected || n.kind === 'GW' || !n.parent) continue;
							var key = n.parent.toLowerCase();
							if (!children.has(key)) children.set(key, []);
							children.get(key).push(n);
						}
						function add(n, depth) {
							if (shown.has(n)) return;
							shown.add(n);
							var kind = n.kind === 'GW' ? _('Controller') : n.kind === 'IRE' ? _('Agent') : _('Client');
							var item = E('details', { 'class': depth ? 'em-device em-path' : 'em-device' }, [
								E('summary', {}, [ E('strong', {}, text(kind)), E('span', {}, text(n.ip)),
									E('small', { 'class': n.connected ? 'em-online' : '' }, text(n.connected ? _('Connected') : _('Not connected'))) ]),
								rows([ [ _('MAC address'), n.mac ], [ _('Parent bridge'), n.parent ] ])
							]);
							if (depth) item.style.setProperty('--em-indent', Math.min(depth, 3) * 16 + 'px');
							list.appendChild(item);
							if (n.connected && n.kind !== 'Client')
								for (var child of children.get(n.mac.toLowerCase()) || []) add(child, depth + 1);
						}
						for (var n of v.nodes) if (n.kind === 'GW') add(n, 0);
						// Show nodes with no verified path to the gateway at the top level.
						children.clear();
						for (var n of v.nodes) add(n, 0);
						nodes.replaceChildren(list);
						count.textContent = ' (' + v.nodes.length + ')';
					}).catch(function() {
						count.textContent = '';
						nodes.replaceChildren(hint(errors.unavailable));
					}).finally(function() { query.disabled = false; });
				});
				nodes.appendChild(hint(_('Select “Refresh” to list routers and clients.')));
				var devices = section(_('Network devices'), [ nodes ]);
				devices.id = 'em-network-devices';
				var heading = devices.firstChild;
				heading.appendChild(count);
				devices.prepend(E('div', { 'class': 'em-heading' }, [ heading, query ]));
				result.push(devices);
			}
			if (!info.pending && writableNow) {
				var disable = button('disable', _('Disable and restore'), 'cbi-button-reset', function() {
					dialog(_('Restore previous settings'), [ hint(_('EasyMesh will stop and Wi-Fi will restart. Only Wi-Fi and prplMesh settings will be restored. The management address, DHCP and STP will not change.')) ],
						'stop', _('Disable and restore'), function() { perform('disable', transaction); });
				});
				result.push(E('div', { 'class': 'cbi-section em-manage' }, [
					E('strong', {}, text(_('Manage EasyMesh'))), disable ]));
			}
			return result;
		}
		function timeLeft(info) {
			return info.remaining > 0 ? _('%d seconds left to confirm').format(info.remaining) : _('Confirmation period ended');
		}
		function draw(info) {
			var allowed = !!L.hasViewPermission();
			if (!info) {
				stale = true; fingerprint = '';
				message(_('EasyMesh is unreachable. Reconnect to the router and refresh.'));
				notice.appendChild(button('retry', _('Retry'), 'cbi-button-action', refresh));
				if (!model || model.plan || !allowed) content.replaceChildren();
				else content.querySelectorAll('#em-preview, #em-prepare, #em-protect').forEach(function(b) { b.disabled = true; });
				return;
			}
			if (stale || model && !model.plan && info.plan) notice.replaceChildren();
			stale = false;
			// A fluctuating RSSI or countdown should not replace controls or move focus.
			var hash = JSON.stringify([ allowed, info.plan ? { ...info, remaining: info.remaining > 0,
				state: { ...info.state, signal: null } } : info ]);
			if (fingerprint === hash) {
				if (info.pending && info.plan && info.remaining > 0 && model.remaining !== info.remaining) {
					content.querySelector('#em-countdown').textContent = timeLeft(info);
					content.querySelector('#em-trial progress').value = info.remaining;
				}
				if (info.plan && info.state.signal !== model.state.signal) {
					var value = content.querySelector('#em-signal');
					if (value) signal(value, info.state);
				}
				model = info;
				return;
			}
			fingerprint = hash;
			// Keep the manual topology query and expanded rows for this controller.
			var devices = info.active && model?.active && info.plan?.role === 'controller' &&
				model.plan?.role === 'controller' && info.transaction === model.transaction &&
				content.querySelector('#em-network-devices');
			var parts = info.plan ? dashboard(info, allowed, devices) : allowed ? setup(info) : [];
			model = info;
			if (!allowed) parts.unshift(hint(_('Read-only access. Contact an administrator to change settings.')));
			if (devices) {
				// Leave the existing list attached so keyboard focus stays in it.
				while (devices.previousSibling) devices.previousSibling.remove();
				while (devices.nextSibling) devices.nextSibling.remove();
				var position = parts.indexOf(devices);
				devices.before.apply(devices, parts.slice(0, position));
				devices.after.apply(devices, parts.slice(position + 1));
			} else content.replaceChildren.apply(content, parts);
		}
		draw(initial);
		// An initialized, empty LuCI poll queue ticks synchronously on add().
		var loaded = performance.now(), mounting = false;
		requestAnimationFrame(function() {
			if (!root.isConnected) return;
			mounting = !!initial && performance.now() - loaded < 5000;
			poll.add(refresh, 5);
			mounting = false;
		});
		return root;
	}
});
