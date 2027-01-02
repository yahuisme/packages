/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require baseclass';
'require dom';
'require form';
'require rpc';
'require uci';
'require ui';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	reject: true
});

const callGetSingBoxFeatures = rpc.declare({
	object: 'luci.homeproxy',
	method: 'singbox_get_features',
	reject: true,
	expect: { '': {} }
});

return baseclass.extend({
	shadowsocks_encrypt_length: {
		/* AEAD */
		'aes-128-gcm': 0,
		'aes-192-gcm': 0,
		'aes-256-gcm': 0,
		'chacha20-ietf-poly1305': 0,
		'xchacha20-ietf-poly1305': 0,
		/* AEAD 2022 */
		'2022-blake3-aes-128-gcm': 16,
		'2022-blake3-aes-256-gcm': 32,
		'2022-blake3-chacha20-poly1305': 32
	},

	shadowsocks_encrypt_methods: [
		/* Stream */
		'none',
		/* AEAD */
		'aes-128-gcm',
		'aes-192-gcm',
		'aes-256-gcm',
		'chacha20-ietf-poly1305',
		'xchacha20-ietf-poly1305',
		/* AEAD 2022 */
		'2022-blake3-aes-128-gcm',
		'2022-blake3-aes-256-gcm',
		'2022-blake3-chacha20-poly1305'
	],

	tls_cipher_suites: [
		'TLS_RSA_WITH_AES_128_CBC_SHA',
		'TLS_RSA_WITH_AES_256_CBC_SHA',
		'TLS_RSA_WITH_AES_128_GCM_SHA256',
		'TLS_RSA_WITH_AES_256_GCM_SHA384',
		'TLS_AES_128_GCM_SHA256',
		'TLS_AES_256_GCM_SHA384',
		'TLS_CHACHA20_POLY1305_SHA256',
		'TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA',
		'TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA',
		'TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA',
		'TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA',
		'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256',
		'TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384',
		'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256',
		'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384',
		'TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256',
		'TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256'
	],

	tls_versions: [
		'1.0',
		'1.1',
		'1.2',
		'1.3'
	],

	CBIStaticList: form.DynamicList.extend({
		__name__: 'CBI.StaticList',

		renderWidget: function(/* ... */) {
			let dl = form.DynamicList.prototype.renderWidget.apply(this, arguments);
			dl.querySelector('.add-item ul > li[data-value="-"]')?.remove();
			return dl;
		}
	}),

	buildTransportOptions(s, features, known, updateTimeouts) {
		const option = s.option(form.ListValue, 'transport', _('Transport'),
			_('No TCP transport, plain HTTP is merged into the HTTP transport.'));
		option.value('', _('None'));
		option.value('grpc', _('gRPC'));
		option.value('http', _('HTTP'));
		option.value('httpupgrade', _('HTTPUpgrade'));
		if (features.with_quic) option.value('quic', _('QUIC'));
		else this.retainUnavailableChoice(option, { quic: _('QUIC') }, known);
		option.value('ws', _('WebSocket'));
		option.depends('type', 'trojan');
		option.depends('type', 'vless');
		option.depends('type', 'vmess');
		option.onchange = function(ev, section_id, value) {
			const desc = this.map.findElement('id', 'cbid.homeproxy.%s.transport'.format(section_id)).nextElementSibling;
			if (value === 'http')
				desc.innerHTML = _('TLS is not enforced. If TLS is not configured, plain HTTP 1.1 is used.');
			else if (value === 'quic')
				desc.innerHTML = _('No additional encryption support: It\'s basically duplicate encryption.');
			else
				desc.innerHTML = _('No TCP transport, plain HTTP is merged into the HTTP transport.');
			updateTimeouts.call(this, section_id, value);
		};
		option.modalonly = true;

		const o = s.option(form.Value, 'grpc_servicename', _('gRPC service name'));
		o.depends('transport', 'grpc');
		o.modalonly = true;
	},

	buildHttpOptions(s) {
		let o = s.option(form.DynamicList, 'http_host', _('Host'));
		o.datatype = 'hostname';
		o.depends('transport', 'http');
		o.modalonly = true;

		o = s.option(form.Value, 'httpupgrade_host', _('Host'));
		o.datatype = 'hostname';
		o.depends('transport', 'httpupgrade');
		o.modalonly = true;

		o = s.option(form.Value, 'http_path', _('Path'));
		o.depends('transport', 'http');
		o.depends('transport', 'httpupgrade');
		o.modalonly = true;
	},

	buildWebSocketOptions(s) {
		let o = s.option(form.Value, 'ws_host', _('Host'));
		o.depends('transport', 'ws');
		o.modalonly = true;

		o = s.option(form.Value, 'ws_path', _('Path'));
		o.depends('transport', 'ws');
		o.modalonly = true;

		o = s.option(form.Value, 'websocket_early_data', _('Early data'),
			_('Allowed payload size is in the request.'));
		o.datatype = 'uinteger';
		o.value('2048');
		o.depends('transport', 'ws');
		o.modalonly = true;
	},

	// LuCI stages valid siblings even if parsing or cross-field validation fails.
	// Keep only the pending deltas, never copy the full node inventory.
	guardFormSave(map) {
		const save = map.save;
		let saving = false;
		map.save = async function(cb, silent) {
			if (saving) throw new Error(_('Save already in progress.'));
			const { state } = this.data, config = this.config;
			const pending = ['changes', 'deletes', 'creates'].map(key => state[key]);
			const previous = pending.map(entries => entries[config]);
			for (const entries of pending) {
				if (entries[config])
					entries[config] = Object.fromEntries(Object.entries(entries[config]).map(
						([id, row]) => [id, row === true ? true : { ...row }]));
			}
			let validated = false;
			saving = true;
			try {
				return await save.call(this, async () => {
					if (typeof cb === 'function') await cb();
					validated = true;
				}, silent);
			} finally {
				// Once data.save starts, RPCs may have reached the session.
				if (!validated) pending.forEach((entries, i) => {
					if (previous[i]) entries[config] = previous[i];
					else delete entries[config];
				});
				saving = false;
			}
		};
	},

	// GridSection normally saves the shared UCI cache and resets every parent
	// widget. Give each save its own native cursor and refresh just this grid.
	configureGrid(grid, modalClass, setup) {
		// Native handleRemove deletes before Map.save can validate its siblings.
		grid.handleRemove = function(id) {
			return this.map.save(() => this.map.data.remove(this.map.config, id), true);
		};
		grid.renderMoreOptionsModal = async function(...args) {
			await form.GridSection.prototype.renderMoreOptionsModal.apply(this, args);
			const root = this.getActiveModalMap();
			const modal = root?.closest('.modal');
			if (modal) {
				// Start from the row's unsaved flags without changing the UCI baseline.
				const editor = dom.findClassInstance(root), id = editor.section;
				for (const option of this.children) {
					if (option.editable && option instanceof form.Flag && option.getUIElement(id))
						editor.lookupOption(option.option, id)[0].getUIElement(id).setValue(option.formvalue(id));
				}
				modal.classList.add(modalClass);
				modal.appendChild(E('style', {}, [ '#modal_overlay > .' + modalClass + ' { max-width: 100%; }' ]));
			}
		};
		grid.addModalOptions = function(section, id) {
			const map = section.map, config = map.config;
			const save = map.save;
			const label = section.getOption('label');
			if (label && !uci.get(config, id, 'label')) label.forcewrite = true;
			map.save = async function(...args) {
				// LuCI parses siblings even if one fails validation. A fresh cursor
				// also prevents a failed attempt from contaminating a later retry.
				const data = new uci.constructor();
				const row = uci.get(config, id);
				data.state.values[config] = {};
				if (uci.state.creates[config]?.[id])
					data.state.creates[config] = { [id]: { ...row } };
				else
					data.state.values[config][id] = { ...row };
				this.data = data;
				try {
					const result = await save.apply(this, args);
					const saved = data.get(config, id);
					if (!saved) throw new Error(_('Unable to verify the saved entry. Reload the page before retrying.'));
					// Merge only the saved row, keeping any local parent edits/order.
					if (uci.state.reorder[config]) saved['.index'] = row['.index'];
					uci.state.values[config][id] = saved;
					delete uci.state.creates[config]?.[id];
					return result;
				} finally {
					this.data = uci;
				}
			};
			setup?.(map, id);
		};
		grid.handleModalSave = async function(_modal, ev) {
			const modal = dom.findClassInstance(this.getActiveModalMap());
			if (!modal || modal.readonly) return;
			try {
				await modal.save(null, true);
			} catch (err) {
				// Diversion validation already reports its cross-list errors.
				if (!setup) ui.addNotification(null, E('p', {}, [err.message]), 'error');
				return;
			}
			// Keep the native row renderer, without rebuilding sibling rows or
			// replacing their editable flags. Only the saved row needs reloading.
			const id = modal.section;
			this.onModalSaved?.(id);
			const values = await this.loadChildren(id);
			values.forEach((value, i) => this.children[i].cfgvalue(id, value));
			const current = this.map.root.querySelector('.cbi-tblsection[id="cbi-%s-%s"]'.format(this.map.config, this.sectiontype));
			if (!current?.isConnected || this.getActiveModalMap() !== modal.root) return;
			const old = current.querySelector('tr[data-sid="%s"]'.format(id));
			const table = form.GridSection.prototype.renderContents.call(this, [id], [await this.renderUCISection(id)]);
			const row = table.querySelector('tr[data-sid]');
			if (old) {
				row.className = old.className;
				dom.content(old, null);
				old.replaceWith(row);
			} else {
				current.querySelector('tr.placeholder')?.remove();
				const body = current.querySelector('tbody');
				if (body.rows.length % 2) row.classList.replace('cbi-rowstyle-1', 'cbi-rowstyle-2');
				body.appendChild(row);
				current.querySelector('.cbi-section-create')?.replaceWith(table.querySelector('.cbi-section-create'));
			}
			dom.content(table, null);
			dom.data(table, null);
			return this.handleModalCancel(modal, ev, true);
		};
	},

	// Native GridSection tabs apply only to the modal, preserving table columns.
	configureEditor(section) {
		section.tab('basic', _('Basic'));
		section.tab('transport', _('Transport'));
		section.tab('tls', _('TLS'));
		section.tab('advanced', _('Advanced'));
		for (const option of section.children) {
			const name = option.option;
			const tab = /^(tls|_upload_)/.test(name) ? 'tls' :
				/^(transport$|grpc_|http_|httpupgrade_|ws_|websocket_|packet_encoding$)/.test(name) ? 'transport' :
				/^(multiplex|tcp_|udp_|bind_interface$|reuse_addr$)/.test(name) ? 'advanced' : 'basic';
			option.tab = tab;
			option.retain = true;
			section.tabs[tab].children.push(option);
		}
	},

	buildProtocolOption(section, features) {
		const node = section.sectiontype === 'node';
		const option = section.option(form.ListValue, 'type', _('Type'));
		const disabled = {};
		function choice(type, label, available) {
			if (available) option.value(type, label);
			else disabled[type] = label;
		}
		if (node) option.value('direct', _('Direct'));
		option.value('anytls', _('AnyTLS'));
		option.value('http', _('HTTP'));
		choice('hysteria', _('Hysteria'), features?.with_quic);
		choice('hysteria2', _('Hysteria2'), features?.with_quic);
		if (!node) {
			choice('naive', _('NaïveProxy'), features?.with_quic);
			option.value('mixed', _('Mixed'));
		}
		option.value('shadowsocks', _('Shadowsocks'));
		if (node) option.value('shadowtls', _('ShadowTLS'));
		option.value('socks', _('SOCKS'));
		if (node) option.value('ssh', _('SSH'));
		option.value('trojan', _('Trojan'));
		choice('tuic', _('TUIC'), features?.with_quic);
		if (node) choice('wireguard', _('WireGuard'), features?.with_wireguard && features.with_gvisor);
		option.value('vless', _('VLESS'));
		option.value('vmess', _('VMess'));
		option.rmempty = false;
		this.retainUnavailableChoice(option, disabled, !!features);
	},

	validHysteriaRate(value, optional = false) {
		return (optional && !value) || (/^[0-9]+$/.test(value) && (optional || +value > 0) && +value <= 2147483647);
	},

	buildHysteriaRates(section) {
		const valid = this.validHysteriaRate;
		for (const [name, title, description] of [
			['hysteria_down_mbps', _('Max download speed'), _('Max download speed in Mbps.')],
			['hysteria_up_mbps', _('Max upload speed'), _('Max upload speed in Mbps.')]
		]) {
			const option = section.option(form.Value, name, title, description);
			option.datatype = 'uinteger';
			option.depends('type', 'hysteria');
			option.depends('type', 'hysteria2');
			option.validate = function(id, value) {
				const optional = this.section.formvalue(id, 'type') === 'hysteria2';
				if (!valid(value, optional))
					return _('Expecting: %s').format(!value ? _('non-empty value') : (optional ? '0' : '1') + '–2147483647');
				return true;
			};
			option.modalonly = true;
		}
	},

	buildTuicSessionOptions(s) {
		let o = s.option(form.Flag, 'tuic_enable_zero_rtt', _('Enable 0-RTT handshake'),
			_('Enable 0-RTT QUIC connection handshake on the client side. This is not impacting much on the performance, as the protocol is fully multiplexed.<br/>' +
				'Disabling this is highly recommended, as it is vulnerable to replay attacks.'));
		o.depends('type', 'tuic');
		o.modalonly = true;

		o = s.option(form.Value, 'tuic_heartbeat', _('Heartbeat interval'),
			_('Interval for sending heartbeat packets for keeping the connection alive (in seconds).'));
		o.datatype = 'uinteger';
		o.default = '10';
		o.depends('type', 'tuic');
		o.modalonly = true;
	},

	buildVlessVMessOptions(s) {
		let o = s.option(form.ListValue, 'vless_flow', _('Flow'));
		o.value('', _('None'));
		o.value('xtls-rprx-vision');
		o.depends('type', 'vless');
		o.modalonly = true;

		o = s.option(form.Value, 'vmess_alterid', _('Alter ID'),
			_('Legacy protocol support (VMess MD5 Authentication) is provided for compatibility purposes only, use of alterId > 1 is not recommended.'));
		o.datatype = 'uinteger';
		o.depends('type', 'vmess');
		o.modalonly = true;
	},

	buildBrutalOptions(s) {
		let o = s.option(form.Flag, 'multiplex_brutal', _('Enable TCP Brutal'),
			_('Enable TCP Brutal congestion control algorithm.'));
		o.depends('multiplex', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'multiplex_brutal_down', _('Download bandwidth'),
			_('Download bandwidth in Mbps.'));
		o.datatype = 'uinteger';
		o.depends('multiplex_brutal', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'multiplex_brutal_up', _('Upload bandwidth'),
			_('Upload bandwidth in Mbps.'));
		o.datatype = 'uinteger';
		o.depends('multiplex_brutal', '1');
		o.modalonly = true;
	},

	buildTLSVersionOptions(section) {
		for (const [name, title, description] of [
			['tls_min_version', _('Minimum TLS version'), _('The minimum TLS version that is acceptable.')],
			['tls_max_version', _('Maximum TLS version'), _('The maximum TLS version that is acceptable.')]
		]) {
			const option = section.option(form.ListValue, name, title, description);
			option.value('', _('Default'));
			for (const version of this.tls_versions)
				option.value(version);
			option.depends('tls', '1');
			option.modalonly = true;
		}
		const option = section.option(this.CBIStaticList, 'tls_cipher_suites', _('Cipher suites'),
			_('The cipher suites to use, in order of preference. If empty, the default will be used.'));
		for (const suite of this.tls_cipher_suites)
			option.value(suite);
		option.depends('tls', '1');
		option.optional = true;
		option.modalonly = true;
	},

	renderServiceStatus(title, isRunning, version, currentNode) {
		const statusColor = isRunning == null ? 'inherit' : isRunning ? 'var(--success, light-dark(#15803d, #16a34a))' : 'var(--danger, light-dark(#b91c1c, #dc2626))';
		let renderHTML = ('<span style="display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px;max-width:100%%">' +
			'<span style="min-width:0;overflow-wrap:anywhere">%h (sing-box %h)</span>' +
			'<span style="display:inline-flex;align-items:center;gap:8px;white-space:nowrap;color:%s">' +
			'<span aria-hidden="true" style="width:6px;height:6px;flex:none;border-radius:50%%;background:currentColor"></span><strong>%h</strong></span></span>')
			.format(title, version ? 'v' + version : _('Unknown version'), statusColor,
				isRunning == null ? _('Status unavailable') : isRunning ? _('RUNNING') : _('NOT RUNNING'));

		if (currentNode)
			renderHTML += '<div><em><span style="color:var(--cbi-primary-color, var(--primary, #1e90ff))"><strong>%h</strong></span></em></div>'.format(currentNode);

		return renderHTML;
	},

	getServiceStatus(instance) {
		return callServiceList('homeproxy').then((res) => {
			if (!res || typeof res !== 'object' || Array.isArray(res))
				throw new Error('Invalid service status response');
			if (!Object.keys(res).length) return false;
			const service = res.homeproxy;
			if (!service || typeof service !== 'object' || Array.isArray(service)) return null;
			// procd omits instances for an empty service definition.
			if (!Object.hasOwn(service, 'instances')) return false;
			const instances = service.instances;
			if (!instances || typeof instances !== 'object' || Array.isArray(instances)) return null;
			if (!Object.hasOwn(instances, instance)) return false;
			const running = instances[instance]?.running;
			return typeof running === 'boolean' ? running : null;
		});
	},

	getSubscriptionGroups(uciconfig, snapshot) {
		const raw = uci.get(uciconfig, 'subscription', 'subscription_url');
		const urls = Array.isArray(raw) ? raw : (raw ? [raw] : []);
		if (snapshot?.urls?.length === urls.length && urls.every((url, i) => url === snapshot.urls[i]))
			return snapshot.groups;
		const groups = [], seen = Object.create(null);
		for (const suburl of urls) {
			const hash = this.calcStringMD5(suburl.replace(/#.*$/, ''));
			if (seen[hash])
				continue;
			seen[hash] = true;

			let title = suburl;
			try {
				const url = new URL(suburl);
				title = url.hash ? url.hash.slice(1) : url.hostname;
				if (url.hash) {
					try {
						title = decodeURIComponent(title);
					} catch (e) { }
				}
			} catch (e) { }
			groups.push({ hash, title });
		}
		if (snapshot) Object.assign(snapshot, { urls: urls.slice(), groups });
		return groups;
	},

	reconcileUrltestNodes(uciconfig) {
		const subscriptionGroups = Object.create(null);
		const available = Object.create(null);
		const orphanedNodes = [];
		let firstNode = null;
		let changed = false, removed = 0, removedNodes = 0;

		const subscriptionUrls = uci.get(uciconfig, 'subscription', 'subscription_url');
		for (const configuredUrl of (Array.isArray(subscriptionUrls) ? subscriptionUrls :
			(subscriptionUrls ? [ subscriptionUrls ] : []))) {
			const url = configuredUrl.replace(/#.*$/, '');
			if (url)
				subscriptionGroups[this.calcStringMD5(url)] = true;
		}

		uci.sections(uciconfig, 'node', (section) => {
			if (section.grouphash && !subscriptionGroups[section.grouphash]) {
				orphanedNodes.push(section['.name']);
				return;
			}

			available[section['.name']] = true;
			firstNode ??= section['.name'];
		});
		for (const node of orphanedNodes) {
			uci.remove(uciconfig, node);
			changed = true;
			removedNodes++;
		}

		function reconcileList(section, option) {
			const current = uci.get(uciconfig, section, option);
			const normalized = Array.isArray(current) ? current : (current ? [ current ] : []);
			const seen = Object.create(null);
			const filtered = normalized.filter((node) => {
				if (!node || seen[node] || !available[node]) {
					if (node && !seen[node] && !available[node])
						removed++;
					return false;
				}
				seen[node] = true;
				return true;
			});

			// filter() only removes entries; equal lengths imply the same list.
			if (normalized.length !== filtered.length) {
				uci.set(uciconfig, section, option, filtered.length ? filtered : null);
				changed = true;
			}

			return filtered;
		}

		const mainNodes = reconcileList('config', 'main_urltest_nodes');
		uci.sections(uciconfig, 'domain_route', (section) => {
			reconcileList(section['.name'], 'urltest_nodes');
		});
		const mainNode = uci.get(uciconfig, 'config', 'main_node');
		if (mainNode === 'urltest' && !mainNodes.length) {
			uci.set(uciconfig, 'config', 'main_node', firstNode || 'nil');
			changed = true;
		}
		else if (mainNode && mainNode !== 'nil' && mainNode !== 'urltest' && !available[mainNode]) {
			uci.set(uciconfig, 'config', 'main_node', firstNode || 'nil');
			changed = true;
		}

		return { changed, removed, removedNodes };
	},

	calcStringMD5(e) {
		/* Thanks to https://stackoverflow.com/a/41602636 */
		let h = (a, b) => {
			let c, d, e, f, g;
			c = a & 2147483648;
			d = b & 2147483648;
			e = a & 1073741824;
			f = b & 1073741824;
			g = (a & 1073741823) + (b & 1073741823);
			return e & f ? g ^ 2147483648 ^ c ^ d : e | f ? g & 1073741824 ? g ^ 3221225472 ^ c ^ d : g ^ 1073741824 ^ c ^ d : g ^ c ^ d;
		}, k = (a, b, c, d, e, f, g) => h((a = h(a, h(h(b & c | ~b & d, e), g))) << f | a >>> 32 - f, b),
		l = (a, b, c, d, e, f, g) => h((a = h(a, h(h(b & d | c & ~d, e), g))) << f | a >>> 32 - f, b),
		m = (a, b, c, d, e, f, g) => h((a = h(a, h(h(b ^ c ^ d, e), g))) << f | a >>> 32 - f, b),
		n = (a, b, c, d, e, f, g) => h((a = h(a, h(h(c ^ (b | ~d), e), g))) << f | a >>> 32 - f, b),
		p = a => { let b = '', d = ''; for (let c = 0; c <= 3; c++) d = a >>> 8 * c & 255, d = '0' + d.toString(16), b += d.substr(d.length - 2, 2); return b; };

		let f = [], q, r, s, t, a, b, c, d;
		e = (() => {
			e = e.replace(/\r\n/g, '\n');
			let b = '';
			for (let d = 0; d < e.length; d++) {
				let c = e.codePointAt(d);
				if (c > 0xffff) {
					d++;
					b += String.fromCharCode(c >> 18 | 240, c >> 12 & 63 | 128,
						c >> 6 & 63 | 128, c & 63 | 128);
					continue;
				}
				if (c >= 0xd800 && c <= 0xdfff)
					c = 0xfffd;
				b += c < 128 ? String.fromCharCode(c) : c < 2048 ? String.fromCharCode(c >> 6 | 192) + String.fromCharCode(c & 63 | 128) :
					String.fromCharCode(c >> 12 | 224) + String.fromCharCode(c >> 6 & 63 | 128) + String.fromCharCode(c & 63 | 128);
			}
			return b;
		})();
		f = (() => {
			let c = e.length, a = c + 8, d = 16 * ((a - a % 64) / 64 + 1), b = Array(d - 1), f = 0, g = 0;
			for (; g < c;) a = (g - g % 4) / 4, f = g % 4 * 8, b[a] |= e.charCodeAt(g) << f, g++;
			a = (g - g % 4) / 4, b[a] |= 128 << g % 4 * 8, b[d - 2] = c << 3, b[d - 1] = c >>> 29;
			return b;
		})();

		a = 1732584193, b = 4023233417, c = 2562383102, d = 271733878;
		for (e = 0; e < f.length; e += 16) {
			q = a, r = b, s = c, t = d;
			a = k(a, b, c, d, f[e +  0],  7, 3614090360), d = k(d, a, b, c, f[e +  1], 12, 3905402710),
			c = k(c, d, a, b, f[e +  2], 17,  606105819), b = k(b, c, d, a, f[e +  3], 22, 3250441966),
			a = k(a, b, c, d, f[e +  4],  7, 4118548399), d = k(d, a, b, c, f[e +  5], 12, 1200080426),
			c = k(c, d, a, b, f[e +  6], 17, 2821735955), b = k(b, c, d, a, f[e +  7], 22, 4249261313),
			a = k(a, b, c, d, f[e +  8],  7, 1770035416), d = k(d, a, b, c, f[e +  9], 12, 2336552879),
			c = k(c, d, a, b, f[e + 10], 17, 4294925233), b = k(b, c, d, a, f[e + 11], 22, 2304563134),
			a = k(a, b, c, d, f[e + 12],  7, 1804603682), d = k(d, a, b, c, f[e + 13], 12, 4254626195),
			c = k(c, d, a, b, f[e + 14], 17, 2792965006), b = k(b, c, d, a, f[e + 15], 22, 1236535329),
			a = l(a, b, c, d, f[e +  1],  5, 4129170786), d = l(d, a, b, c, f[e +  6],  9, 3225465664),
			c = l(c, d, a, b, f[e + 11], 14,  643717713), b = l(b, c, d, a, f[e +  0], 20, 3921069994),
			a = l(a, b, c, d, f[e +  5],  5, 3593408605), d = l(d, a, b, c, f[e + 10],  9,   38016083),
			c = l(c, d, a, b, f[e + 15], 14, 3634488961), b = l(b, c, d, a, f[e +  4], 20, 3889429448),
			a = l(a, b, c, d, f[e +  9],  5,  568446438), d = l(d, a, b, c, f[e + 14],  9, 3275163606),
			c = l(c, d, a, b, f[e +  3], 14, 4107603335), b = l(b, c, d, a, f[e +  8], 20, 1163531501),
			a = l(a, b, c, d, f[e + 13],  5, 2850285829), d = l(d, a, b, c, f[e +  2],  9, 4243563512),
			c = l(c, d, a, b, f[e +  7], 14, 1735328473), b = l(b, c, d, a, f[e + 12], 20, 2368359562),
			a = m(a, b, c, d, f[e +  5],  4, 4294588738), d = m(d, a, b, c, f[e +  8], 11, 2272392833),
			c = m(c, d, a, b, f[e + 11], 16, 1839030562), b = m(b, c, d, a, f[e + 14], 23, 4259657740),
			a = m(a, b, c, d, f[e +  1],  4, 2763975236), d = m(d, a, b, c, f[e +  4], 11, 1272893353),
			c = m(c, d, a, b, f[e +  7], 16, 4139469664), b = m(b, c, d, a, f[e + 10], 23, 3200236656),
			a = m(a, b, c, d, f[e + 13],  4,  681279174), d = m(d, a, b, c, f[e +  0], 11, 3936430074),
			c = m(c, d, a, b, f[e +  3], 16, 3572445317), b = m(b, c, d, a, f[e +  6], 23,   76029189),
			a = m(a, b, c, d, f[e +  9],  4, 3654602809), d = m(d, a, b, c, f[e + 12], 11, 3873151461),
			c = m(c, d, a, b, f[e + 15], 16,  530742520), b = m(b, c, d, a, f[e +  2], 23, 3299628645),
			a = n(a, b, c, d, f[e +  0],  6, 4096336452), d = n(d, a, b, c, f[e +  7], 10, 1126891415),
			c = n(c, d, a, b, f[e + 14], 15, 2878612391), b = n(b, c, d, a, f[e +  5], 21, 4237533241),
			a = n(a, b, c, d, f[e + 12],  6, 1700485571), d = n(d, a, b, c, f[e +  3], 10, 2399980690),
			c = n(c, d, a, b, f[e + 10], 15, 4293915773), b = n(b, c, d, a, f[e +  1], 21, 2240044497),
			a = n(a, b, c, d, f[e +  8],  6, 1873313359), d = n(d, a, b, c, f[e + 15], 10, 4264355552),
			c = n(c, d, a, b, f[e +  6], 15, 2734768916), b = n(b, c, d, a, f[e + 13], 21, 1309151649),
			a = n(a, b, c, d, f[e +  4],  6, 4149444226), d = n(d, a, b, c, f[e + 11], 10, 3174756917),
			c = n(c, d, a, b, f[e +  2], 15,  718787259), b = n(b, c, d, a, f[e +  9], 21, 3951481745),
			a = h(a, q), b = h(b, r), c = h(c, s), d = h(d, t);
		}
		return (p(a) + p(b) + p(c) + p(d)).toLowerCase();
	},

	decodeBase64Str(str) {
		if (!str)
			return null;

		/* Thanks to luci-app-ssr-plus */
		str = str.replace(/-/g, '+').replace(/_/g, '/');
		let padding = (4 - str.length % 4) % 4;
		if (padding)
			str = str + Array(padding + 1).join('=');

		return decodeURIComponent(Array.prototype.map.call(atob(str), (c) =>
			'%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)
		).join(''));
	},

	realityFingerprint(node, with_utls) {
		if (node.tls !== '1' || !['anytls', 'vless'].includes(node.type) || node.tls_reality !== '1')
			return node.tls_utls;
		if (with_utls === false)
			throw new TypeError(_('REALITY requires sing-box uTLS support.'));
		if (['none', 'disable', 'disabled'].includes(node.tls_utls))
			throw new TypeError(_('REALITY requires a uTLS fingerprint.'));
		return node.tls_utls || 'chrome';
	},

	async getBuiltinFeatures() {
		const features = await L.resolveDefault(callGetSingBoxFeatures(), null);
		return typeof features?.version === 'string' && features.version.trim() ? features : null;
	},

	protectSettings(map, features) {
		if (features) return;
		map.readonly = true;
		const message = _('Unable to read sing-box capabilities. Reload this page before editing settings.');
		map.save = () => Promise.reject(new Error(message));
		map.description = message;
	},

	retainUnavailableChoice(option, disabledChoices, capabilitiesKnown) {
		option.renderWidget = function(section_id, option_index, cfgvalue) {
			const render = form.ListValue.prototype.renderWidget;
			if (!Object.hasOwn(disabledChoices, cfgvalue))
				return render.call(this, section_id, option_index, cfgvalue);
			// Extend this widget only. Other rows and new sections must not offer this value.
			const { keylist, vallist } = this;
			const label = disabledChoices[cfgvalue];
			this.keylist = keylist.concat(cfgvalue);
			this.vallist = vallist.concat(capabilitiesKnown ? _('%s (unavailable in this core)').format(label) : label);
			try {
				return render.call(this, section_id, option_index, cfgvalue);
			} finally {
				this.keylist = keylist;
				this.vallist = vallist;
			}
		};
	},

	generateRand(type, length) {
		let byteArr;
		if (['base64', 'hex'].includes(type))
			byteArr = crypto.getRandomValues(new Uint8Array(length));
		switch (type) {
			case 'base64':
				/* Thanks to https://stackoverflow.com/questions/9267899 */
				return btoa(String.fromCharCode.apply(null, byteArr));
			case 'hex':
				return Array.from(byteArr, (byte) =>
					(byte & 255).toString(16).padStart(2, '0')
				).join('');
			case 'uuid':
				/* Thanks to https://stackoverflow.com/a/2117523 */
				return ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, (c) =>
					(c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)
				);
			default:
				return null;
		};
	},

	loadDefaultLabel(uciconfig, ucisection) {
		return uci.get(uciconfig, ucisection, 'label') || ucisection;
	},

	loadModalTitle(title, addtitle, uciconfig, ucisection) {
		let label = uci.get(uciconfig, ucisection, 'label');
		return label ? title + ' » ' + label : addtitle;
	},

	renderSectionAdd(section, extra_class) {
		const el = form.GridSection.prototype.renderSectionAdd.call(section, extra_class);
		const name = el.querySelector('.cbi-section-create-name');
		name.placeholder = _('ID (letters, digits, _)');
		name.setAttribute('aria-label', name.placeholder);
		if (section.map.readonly) return el;

		const button = el.querySelector('.cbi-button-add');
		const config = section.uciconfig || section.map.config;
		// A datatype failure skips the custom validator. Keep Add in sync on paste, too.
		name.addEventListener('validation-failure', () => { button.disabled = true; });
		ui.addValidator(name, 'uciname', true, (value) => {
			if (value && ((section.sectiontype === 'node' && ['nil', 'urltest'].includes(value)) || uci.get(config, value)))
				return _('Expecting: %s').format(_('unique UCI identifier'));
			button.disabled = !value;
			return true;
		}, 'input', 'blur', 'keyup');

		return el;
	},

	uploadCertificate(type, filename, ev, _section_id) {
		const callWriteCertificate = rpc.declare({
			object: 'luci.homeproxy',
			method: 'certificate_write',
			params: ['filename'],
			reject: true,
			expect: { '': {} }
		});

		return ui.uploadFile('/tmp/homeproxy_certificate.tmp', ev.target)
		.then(L.bind((_btn, res) => {
			return L.resolveDefault(callWriteCertificate(filename), {}).then((ret) => {
				if (ret.result === true)
					ui.addNotification(null, E('p', _('Your %s was successfully uploaded. Size: %sB.').format(type, res.size)));
				else
					ui.addNotification(null, E('p', _('Failed to upload %s, error: %s.').format(type, ret.error)));
			});
		}, this, ev.target))
		.catch((e) => { ui.addNotification(null, E('p', e.message)) });
	},

	validateBase64Key(length, section_id, value) {
		/* Thanks to luci-proto-wireguard */
		if (section_id && value)
			if (value.length !== length || !value.match(/^(?:[A-Za-z0-9+\/]{4})*(?:[A-Za-z0-9+\/]{2}==|[A-Za-z0-9+\/]{3}=)?$/) || value[length-1] !== '=')
				return _('Expecting: %s').format(_('valid base64 key with %d characters').format(length));

		return true;
	},

	validateCertificatePath(section_id, value) {
		if (section_id && value)
			if (!value.match(/^(\/etc\/homeproxy\/certs\/|\/etc\/acme\/|\/etc\/ssl\/).+$/))
				return _('Expecting: %s').format(_('/etc/homeproxy/certs/..., /etc/acme/..., /etc/ssl/...'));

		return true;
	},

	validatePortRange(section_id, value) {
		if (section_id && value) {
			value = value.match(/^(\d+)?\:(\d+)?$/);
			if (value && (value[1] || value[2])) {
				if (!value[1])
					value[1] = 0;
				else if (!value[2])
					value[2] = 65535;

				const start = Number(value[1]), end = Number(value[2]);
				if (Number.isInteger(start) && Number.isInteger(end) &&
					start >= 0 && end <= 65535 && (start < end || (start === end && start > 0)))
					return true;
			}

			return _('Expecting: %s').format( _('valid port range (port1:port2)'));
		}

		return true;
	},

	validateUniqueValue(uciconfig, ucisection, ucioption, section_id, value) {
		if (section_id) {
			if (!value)
				return _('Expecting: %s').format(_('non-empty value'));
			if (ucioption === 'node' && value === 'urltest')
				return true;
			if (ucisection === 'node' && ucioption === 'label' &&
			    ['direct-out', 'main-out'].includes(value))
				return _('Expecting: %s').format(_('unique value'));

			let duplicate = false;
			uci.sections(uciconfig, ucisection, (res) => {
				if (res['.name'] !== section_id)
					if (res[ucioption] === value)
						duplicate = true
			});
			if (duplicate)
				return _('Expecting: %s').format(_('unique value'));
		}

		return true;
	},

	validateUUID(section_id, value) {
		if (section_id) {
			if (!value)
				return _('Expecting: %s').format(_('non-empty value'));
			else if (value.match('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') === null)
				return _('Expecting: %s').format(_('valid UUID'));
		}

		return true;
	}
});
