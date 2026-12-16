/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require network';
'require homeproxy.lifecycle as lifecycle';
'require homeproxy.resources as resources';
'require rpc';
'require uci';
'require ui';
'require validation';
'require view';

'require homeproxy as hp';
'require tools.firewall as fwtool';
'require tools.widgets as widgets';

const callReadDomainList = rpc.declare({
	object: 'luci.homeproxy',
	method: 'domainlist_read',
	reject: true,
	params: ['id'],
	expect: { '': {} }
});

function parseDomainList(value) {
	let suffixes = [], keywords = [], normalized = [], seen = Object.create(null);
	for (let item of (value || '').replace(/\r\n?/g, '\n').split('\n')) {
		item = item.trim().toLowerCase();
		if (!item)
			continue;
		item = item.replace(/^\.+|\.+$/g, '');
		if (!item)
			return { error: _('Expecting: %s').format(_('valid hostname')) };
		if (!stubValidator.apply('hostname', item))
			return { error: _('Expecting: %s').format(_('valid hostname')) };
		if (seen[item])
			continue;

		seen[item] = true;
		normalized.push(item);
		(item.includes('.') ? suffixes : keywords).push(item);
	}

	return {
		content: normalized.length ? normalized.join('\n') + '\n' : '',
		suffixes,
		keywords
	};
}

function domainSuffixes(value) {
	const suffixes = [value];
	for (let dot = value.indexOf('.'); dot !== -1; dot = value.indexOf('.', dot + 1))
		suffixes.push(value.slice(dot + 1));
	return suffixes;
}

function findDomainListConflict(groups) {
	if (groups.length < 2) return null;
	const exact = new Map(), descendants = new Map(), previous = [], keywordGroups = [];
	let order = 0;
	// The first hit and the first hit from another ID suffice to exclude the
	// current group while preserving the original first-conflict order.
	function index(map, key, entry) {
		const hits = map.get(key);
		if (!hits) map.set(key, [entry]);
		else if (hits.length === 1 && hits[0].group.id !== entry.group.id) hits.push(entry);
	}
	for (const group of groups) {
		for (const [type, values] of [['suffix', group.suffixes], ['keyword', group.keywords]]) {
			for (const value of values) {
				let right;
				const consider = (entry) => {
					if (entry && (!right || entry.order < right.order)) right = entry;
				};
				if (type === 'suffix') {
					consider(descendants.get(value)?.find(entry => entry.group.id !== group.id));
					for (const suffix of domainSuffixes(value))
						consider(exact.get(suffix)?.find(entry => entry.group.id !== group.id));
				}
				for (const prior of type === 'suffix' ? keywordGroups : previous) {
					if (prior.group.id === group.id) continue;
					if (type === 'keyword')
						consider(prior.suffixes.find(entry => entry.value.includes(value)));
					consider(prior.keywords.find(entry => type === 'suffix' ? value.includes(entry.value) :
						entry.value.includes(value) || value.includes(entry.value)));
				}
				if (right) return { left: { group, type, value }, right };
			}
		}
		const suffixes = group.suffixes.map(value => ({ group, type: 'suffix', value, order: order++ }));
		const keywords = group.keywords.map(value => ({ group, type: 'keyword', value, order: order++ }));
		for (const entry of suffixes) {
			index(exact, entry.value, entry);
			for (const suffix of domainSuffixes(entry.value)) index(descendants, suffix, entry);
		}
		const entries = { group, suffixes, keywords };
		if (suffixes.length || keywords.length) previous.push(entries);
		if (keywords.length) keywordGroups.push(entries);
	}
	return null;
}

const callCurrentNode = rpc.declare({
	object: 'luci.homeproxy',
	method: 'current_node_get',
	params: ['urltest_only'],
	reject: true,
	expect: { '': {} }
});

const callTailscaleStatus = rpc.declare({
	object: 'luci.homeproxy',
	method: 'tailscale_status',
	reject: true,
	expect: { '': {} }
});

function tailscaleStatusDisplay(status) {
	if (status?.state === 'Running')
		return { text: _('Connected'), className: 'label success' };
	if (status?.state === 'disabled')
		return { text: _('Save and apply to enable Tailscale.') };
	if (status?.auth_url) {
		try {
			const url = new URL(status.auth_url);
			if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password)
				return { href: url.href, text: _('Log in to Tailscale') };
		} catch (e) {}
	}
	if (status?.state === 'NeedsMachineAuth')
		return { text: _('Approve this device in the Tailscale admin console.') };
	if (status?.state === 'NeedsLogin' || status?.state === 'NoState')
		return { text: _('Waiting for the login link. Check the control server connection if it does not appear.') };
	return { text: _('Tailscale status is unavailable. Save and apply, then check that the client is running.') };
}

function renderStatus(isRunning, version, currentNode) {
	let statusColor = isRunning == null ? 'inherit' : isRunning ? 'var(--success, light-dark(#15803d, #16a34a))' : 'var(--danger, light-dark(#b91c1c, #dc2626))';
	let renderHTML = ('<span style="display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px;max-width:100%%">' +
		'<span style="min-width:0;overflow-wrap:anywhere">%h (sing-box v%h)</span>' +
		'<span style="display:inline-flex;align-items:center;gap:8px;white-space:nowrap;color:%s">' +
		'<span aria-hidden="true" style="width:6px;height:6px;flex:none;border-radius:50%%;background:currentColor"></span><strong>%h</strong></span></span>')
		.format(_('HomeProxy'), version, statusColor, isRunning == null ? _('Status unavailable') : isRunning ? _('RUNNING') : _('NOT RUNNING'));
	let nodeColor = 'var(--cbi-primary-color, var(--primary, #1e90ff))';

	if (currentNode)
		renderHTML += '<div><em><span style="color:%s"><strong>%s</strong></span></em></div>'.format(nodeColor, '%h'.format(currentNode));

	return renderHTML;
}

let stubValidator = {
	factory: validation,
	apply(type, value, args) {
		if (value != null)
			this.value = value;

		return validation.types[type].apply(this, args);
	},
	assert(condition) {
		return !!condition;
	}
};

function validateDnsServer(section_id, value) {
	if (!section_id || value === 'wan')
		return true;
	const error = _('Expecting: %s').format(_('valid DNS server address'));
	// Check the original input: URL() drops empty ports and collapses dot segments.
	const url = value?.match(/^(udp|tcp|tls|quic|https|h3):\/\/(\[[\da-f:.]+\]|[\w.-]+)(?::(\d+))?([/?][^#\s]*)?$/i);
	if (url) {
		const [, scheme, host, port, path] = url;
		if (port && !(+port >= 1 && +port <= 65535))
			return error;
		if (path && path !== '/' && !/^(https|h3)$/i.test(scheme))
			return error;
		if (stubValidator.apply('hostname', host))
			return true;
		value = host;
	}
	if (value && validation.parseIPv4(value))
		return true;
	if (!value || !validation.parseIPv6(value.replace(/^\[(.+)\]$/, '$1')))
		return error;
	return this.section.formvalue(section_id, 'main_node') === 'nil' ||
		this.section.formvalue(section_id, 'ipv6_support') === '1' ||
		_('Enable IPv6 support to use an IPv6 DNS address.');
}

return view.extend({
	load() {
		return Promise.all([
			uci.load('homeproxy').then(() => 'homeproxy'), // LuCI returns only newly loaded packages.
			hp.getBuiltinFeatures(),
			network.getHostHints()
		]);
	},

	render(data) {
		let m, s, o, ss, so;

		let features = data[1] || {};
		// Newer LuCI firewall widgets take the Hosts instance, older ones its address map.
		const hints = data[2];
		const hosts = typeof hints?.getIPHints === 'function' ? hints : hints?.hosts;

		/* Cache all configured proxy nodes, they will be called multiple times */
		const subscription_groups = Object.fromEntries(
			hp.getSubscriptionGroups(data[0]).map((group) => [ group.hash, group.title ])
		);
		let proxy_nodes = {};
		uci.sections(data[0], 'node', (res) => {
			let nodeaddr = res.address || '',
			    nodeport = res.port || '',
			    endpoint = nodeaddr && nodeport ? ((stubValidator.apply('ip6addr', nodeaddr) ?
				String.format('[%s]', nodeaddr) : nodeaddr) + ':' + nodeport) : res['.name'];

			const group = subscription_groups[res.grouphash];
			proxy_nodes[res['.name']] = (group ? '<' + group + '> ' : '') +
				String.format('[%s] %s', res.type, res.label || endpoint);
		});

		m = new form.Map('homeproxy', _('HomeProxy'),
			_('OpenWrt / ImmortalWrt proxy platform based on sing-box.'));

		const pendingDomainLists = new WeakMap();
		let saving = false, diversionSaveUncertain = false;

		function loadDomainList(id) {
			const builtin = id === 'direct' || id === 'proxy';
			const value = uci.get('homeproxy', builtin ? 'diversion' : id,
				builtin ? id + '_list' : 'domain_list');
			if (value != null)
				return Promise.resolve(value);

			return callReadDomainList(id).then((res) => {
				if (res.error)
					throw new Error(res.error);
				return res.content || '';
			});
		}

		async function validateDomainLists(draft, sectionId, options) {
			const routingMode = uci.get('homeproxy', 'config', 'routing_mode') || 'bypass_mainland_china';
			let groups = [ { id: 'direct', label: _('Direct List') } ];
			if (routingMode === 'bypass_mainland_china')
				groups.push({ id: 'proxy', label: _('Proxy List') });
			uci.sections('homeproxy', 'domain_route', (section) => {
				const id = section['.name'];
				const setting = (key) => id === sectionId && options?.has(key) ? options.get(key) : section[key];
				if (setting('enabled') === '0')
					return;
				groups.push({
					id,
					label: setting('label') || id
				});
			});

			await Promise.all(groups.map(async (group) => {
				const parsed = draft.get(group.id) ?? parseDomainList(await loadDomainList(group.id));
				if (parsed.error)
					throw new TypeError(_('%s contains an invalid domain.').format(group.label));
				Object.assign(group, parsed);
			}));

			const conflict = findDomainListConflict(groups);
			if (conflict)
				throw new TypeError(
					_('Domain %s in %s conflicts with %s in %s.').format(
						conflict.left.value, conflict.left.group.label,
						conflict.right.value, conflict.right.group.label
					)
				);
		}

		function configureDomainListSave(map, sectionId) {
			const saveMap = map.save;
			const options = sectionId ? new Map() : null;
			if (options) {
				// LuCI parses regular fields before invoking the Save callback.
				// Hold this dialog's writes locally until cross-list validation passes.
				const stage = (config, id, key, value) => {
					if (config !== map.config || id !== sectionId)
						throw new TypeError('Unexpected diversion editor field');
					options.set(key, value ?? null);
				};
				map.data = {
					load: uci.load.bind(uci), get: uci.get.bind(uci), sections: uci.sections.bind(uci),
					set: stage, unset: (config, id, key) => stage(config, id, key, null),
					save: uci.save.bind(uci)
				};
			}
			map.save = async function(cb, silent) {
				const uncertain = _('Unable to verify diversion changes. Reload the page before retrying.');
				if (diversionSaveUncertain)
					throw new Error(uncertain);
				if (saving)
					throw new Error(_('Save already in progress.'));
				const draft = new Map();
				let submitted = false;
				saving = true;
				pendingDomainLists.set(this, draft);
				try {
					return await saveMap.call(this, async () => {
						if (typeof cb === 'function') await cb();
						await validateDomainLists(draft, sectionId, options);
						if (options) {
							submitted = true;
							for (const [key, value] of options)
								uci.set('homeproxy', sectionId, key, value);
						}

						/* Keep list text in the same native UCI session as its owner.
						 * Save stages it; rpcd Apply/rollback/Revert owns persistence. */
						for (const [id, { content }] of draft) {
							const builtin = id === 'direct' || id === 'proxy';
							const section = builtin ? 'diversion' : id;
							const option = builtin ? id + '_list' : 'domain_list';
							// LuCI treats '' as unset. A blank line preserves explicit emptiness
							// and prevents the retained legacy file from becoming active again.
							uci.set('homeproxy', section, option, content || '\n');
						}
					}, silent);
				} catch (error) {
					if (submitted) {
						// A lost Save response cannot prove which session changes arrived.
						diversionSaveUncertain = true;
						map.readonly = m.readonly = true;
						error = new Error(uncertain);
					}
					if (silent)
						ui.addNotification(null, E('p', {}, error.message), 'error');
					throw error;
				} finally {
					options?.clear();
					pendingDomainLists.delete(this);
					saving = false;
				}
			};
		}
		configureDomainListSave(m);
		hp.protectSettings(m, data[1]);

		s = m.section(form.TypedSection);
		s.render = function () {
			const status = E('p', {
				id: 'service_status',
				role: 'status',
				'aria-live': 'polite',
				'aria-atomic': 'true'
			}, _('Collecting data...'));
			let lastStatus;
			lifecycle.poll(status, 'client-status', () => Promise.all([
				L.resolveDefault(hp.getServiceStatus('sing-box-c'), null),
				L.resolveDefault(callCurrentNode(true), null)
			]), (res) => {
					let isRunning = res[0],
					    current = res[1],
					    current_label = null;

					if (current?.mode === 'urltest') {
						let active = current.active || {};
						let nodeName = current.error === 'clash_api_unavailable' ? _('Status unavailable') :
							current.error === 'missing_current_proxy' ? _('Waiting for node selection') :
							current.selected === true && active.label ? active.label :
							(active.id && active.id !== 'urltest') ? (proxy_nodes[active.id] || active.label || active.id) :
							active.label && active.label !== 'URLTest' ? _('Unavailable node: %s').format(active.label) : _('Status unavailable');

						current_label = _('URLTest: %s').format(nodeName);
					} else if ((current == null || current.error === 'runtime_unavailable') && isRunning !== false) {
						current_label = _('Current node status unavailable');
					}
					const nextStatus = renderStatus(isRunning, features.version, current_label);
					if (nextStatus !== lastStatus) {
						dom.content(status, nextStatus);
						lastStatus = nextStatus;
					}
			});

			return E('div', { class: 'cbi-section', id: 'status_bar' }, [
				status
			]);
		}

		s = m.section(form.NamedSection, 'config', 'homeproxy');

		s.tab('routing', _('Routing Settings'));
		s.tab('dashboard', _('Dashboard'));
		s.tab('control', _('Access Control'));
		s.tab('diversion', _('Diversion Control'));
		s.tab('tailscale', _('Tailscale'));

		o = s.taboption('routing', form.ListValue, 'main_node', _('Main node'));
		o.value('nil', _('Disable'));
		o.value('urltest', _('URLTest'));
		for (let i in proxy_nodes)
			o.value(i, E('span', {}, [proxy_nodes[i]]));
		o.default = 'nil';
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		o.rmempty = false;
		o.retain = true;

		o = s.taboption('routing', hp.CBIStaticList, 'main_urltest_nodes', _('URLTest nodes'),
			features.with_clash_api === false ? _('URLTest still selects nodes automatically, but the active node and manual latency tests require Clash API support.') : _('List of nodes to test.'));
		o.renderWidget = function() {
			const widget = hp.CBIStaticList.prototype.renderWidget.apply(this, arguments);
			widget.style.maxWidth = '100%';
			widget.style.minWidth = '0';
			return widget;
		};
		for (let i in proxy_nodes)
			o.value(i, E('span', {}, [proxy_nodes[i]]));
		o.depends({ routing_mode: 'bypass_mainland_china', main_node: 'urltest' });
		o.depends({ routing_mode: 'global', main_node: 'urltest' });
		o.rmempty = false;
		o.retain = true;

		o = s.taboption('routing', form.Value, 'main_urltest_interval', _('Test interval'),
			_('The test interval in seconds.'));
		o.datatype = 'and(uinteger,min(1))';
		o.placeholder = '120';
		o.depends({ routing_mode: 'bypass_mainland_china', main_node: 'urltest' });
		o.depends({ routing_mode: 'global', main_node: 'urltest' });
		o.retain = true;

		o = s.taboption('routing', form.Value, 'main_urltest_tolerance', _('Test tolerance'),
			_('The test tolerance in milliseconds.'));
		o.datatype = 'and(uinteger,range(0,65535))';
		o.placeholder = '60';
		o.depends({ routing_mode: 'bypass_mainland_china', main_node: 'urltest' });
		o.depends({ routing_mode: 'global', main_node: 'urltest' });
		o.retain = true;

		o = s.taboption('routing', form.Flag, 'main_urltest_interrupt_exist_connections', _('Interrupt existing connections'),
			_('Interrupt existing connections when the selected outbound has changed.'));
		o.default = o.disabled;
		o.rmempty = false;
		o.depends({ routing_mode: 'bypass_mainland_china', main_node: 'urltest' });
		o.depends({ routing_mode: 'global', main_node: 'urltest' });
		o.retain = true;

		o = s.taboption('routing', form.Value, 'dns_server', _('DNS server'),
			_('Support UDP, TCP, DoH, DoQ, DoT. TCP protocol will be used if not specified.'));
		o.value('wan', _('WAN DNS (read from interface)'));
		o.value('https://dns.cloudflare.com/dns-query', _('Cloudflare Public DNS (DoH)'));
		o.value('https://dns.google/dns-query', _('Google Public DNS (DoH)'));
		o.value('https://dns.quad9.net/dns-query', _('Quad9 Public DNS (DoH)'));
		o.value('https://dns.adguard-dns.com/dns-query', _('AdGuard Public DNS (DoH)'));
		o.value('https://dns.sb/dns-query', _('DNS.SB Public DNS (DoH)'));
		o.value('https://dns.opendns.com/dns-query', _('Cisco Public DNS (DoH)'));
		o.default = 'https://dns.quad9.net/dns-query';
		o.rmempty = false;
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		o.retain = true;
		o.validate = validateDnsServer;

		o = s.taboption('routing', form.Value, 'china_dns_server', _('China DNS server'),
			_('The dns server for resolving China domains. Support UDP, TCP, DoH, DoQ, DoT.'));
		o.value('wan', _('WAN DNS (read from interface)'));
		o.value('https://doh-pure.onedns.net/dns-query', _('ThreatBook Public DNS (DoH)'));
		o.value('https://doh.pub/dns-query', _('Tencent Public DNS (DoH)'));
		o.value('https://dns.alidns.com/dns-query', _('AliDNS Public DNS (DoH)'));
		o.depends('routing_mode', 'bypass_mainland_china');
		o.default = 'https://dns.alidns.com/dns-query';
		o.rmempty = false;
		o.retain = true;
		o.validate = validateDnsServer;

		// Reject before LuCI stages sibling fields (notably the IPv6 switch).
		const parseMap = m.parse;
		m.parse = function() {
			for (const name of ['dns_server', 'china_dns_server']) {
				const field = this.lookupOption(name, 'config')?.[0];
				if (field?.isActive('config') && !field.isValid('config'))
					return field.parse('config');
			}
			return parseMap.call(this);
		};

		o = s.taboption('routing', form.ListValue, 'routing_mode', _('Routing mode'));
		o.value('bypass_mainland_china', _('Bypass mainland China'));
		o.value('global', _('Global'));
		o.default = 'bypass_mainland_china';
		o.rmempty = false;

		o = s.taboption('routing', form.Value, 'routing_port', _('Routing ports'),
			_('Specify target ports to be proxied. Multiple ports must be separated by commas.'));
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		o.value('', _('All ports'));
		o.value('common', _('Common ports only (bypass P2P traffic)'));
		o.validate = function(section_id, value) {
			if (section_id && value && value !== 'common') {

				let ports = [];
				for (let i of value.split(',')) {
					if (!stubValidator.apply('port', i) && !stubValidator.apply('portrange', i))
						return _('Expecting: %s').format(_('valid port value'));
					if (ports.includes(i))
						return _('Port %s already exists!').format(i);
					ports = ports.concat(i);
				}
			}

			return true;
		}

		o = s.taboption('routing', form.ListValue, 'tcpip_stack', _('TCP/IP stack'),
			_('TCP/IP stack.'));
		o.value('mixed', _('Mixed'));
		if (features.with_gvisor)
			o.value('gvisor', 'gVisor');
		else
			hp.retainUnavailableChoice(o, { gvisor: 'gVisor' }, !!data[1]);
		o.value('system', _('System'));
		o.default = 'mixed';
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		o.rmempty = false;
		o.retain = true;
		o.onchange = function(ev, section_id, value) {
			let desc = ev.target.nextElementSibling;
			if (value === 'mixed')
				desc.innerHTML = _('Automatically select the stack supported by the core.');
			else if (value === 'gvisor')
				desc.innerHTML = _('Based on Google/gVisor.');
			else if (value === 'system')
				desc.innerHTML = _('Less compatibility and sometimes better performance.');
		}

		o = s.taboption('routing', form.Flag, 'ipv6_support', _('IPv6 support'));
		o.default = o.enabled;
		o.rmempty = false;
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');

		o = s.taboption('dashboard', form.Flag, 'dashboard_enabled', _('Enable dashboard'),
			_('Download the dashboard below. Enabling it does not download files.'));
		o.default = '0';
		o.rmempty = false;
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');

		o = s.taboption('dashboard', form.Value, 'dashboard_port', _('Listen port'),
			_('A random available port is assigned on first installation.'));
		o.default = '9095';
		o.datatype = 'port';
		o.rmempty = false;
		o.retain = true;
		o.depends({ routing_mode: 'bypass_mainland_china', dashboard_enabled: '1' });
		o.depends({ routing_mode: 'global', dashboard_enabled: '1' });

		o = s.taboption('dashboard', form.Value, 'dashboard_secret', _('API secret'));
		o.password = true;
		o.rmempty = true;
		o.retain = true;
		o.depends({ routing_mode: 'bypass_mainland_china', dashboard_enabled: '1' });
		o.depends({ routing_mode: 'global', dashboard_enabled: '1' });

		o = s.taboption('dashboard', form.DummyValue, '_dashboard_resources');
		o.renderWidget = function() { return resources.render(this, ['dashboard']); };

		/* ACL settings start */

		o = s.taboption('control', form.SectionValue, '_control', form.NamedSection, 'control', 'homeproxy');
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		ss = o.subsection;

		// Firewall choice builders require taboption; keep their native widgets in this untabbed section.
		const controlSection = ss;
		const controlOptions = { taboption: (_tab, ...args) => controlSection.option(...args) };

		/* Interface control start */
		so = ss.option(form.DummyValue, '_interface_heading');
		so.render = () => E('h4', {}, _('Interface Control'));

		so = ss.option(widgets.DeviceSelect, 'listen_interfaces', _('Listen interfaces'),
			_('Only process traffic from specific interfaces. Leave empty for all.'));
		so.multiple = true;
		so.noaliases = true;

		so = ss.option(widgets.DeviceSelect, 'bind_interface', _('Bind interface'),
			_('Bind outbound traffic to specific interface. Leave empty to auto detect.'));
		so.multiple = false;
		so.noaliases = true;
		/* Interface control end */

		/* LAN IP policy start */
		so = ss.option(form.DummyValue, '_lan_ip_policy_heading');
		so.render = () => E('h4', {}, _('LAN IP Policy'));

		so = ss.option(form.Flag, 'lan_whitelist_mode', _('List mode'),
			_('Only devices in the lists below are processed. All other devices use direct routing.'));
		so.default = '0';
		so.rmempty = false;
		so.depends('homeproxy.config.routing_mode', 'bypass_mainland_china');
		so.retain = true;

		so = fwtool.addIPOption(controlOptions, null, 'lan_direct_ipv4_ips', _('Global Direct IPv4 addresses'),
			_('IPv4 addresses in this option are forced to use global direct routing.'), 'ipv4', hosts, true);
		so.depends({
			'lan_whitelist_mode': '0',
			'homeproxy.config.routing_mode': 'bypass_mainland_china'
		});
		so.depends('homeproxy.config.routing_mode', 'global');
		so.retain = true;

		so = fwtool.addMACOption(controlOptions, null, 'lan_direct_mac_addrs', _('Global Direct MAC addresses'),
			_('MAC addresses in this option are forced to use global direct routing.'), hosts);
		so.depends({
			'lan_whitelist_mode': '0',
			'homeproxy.config.routing_mode': 'bypass_mainland_china'
		});
		so.depends('homeproxy.config.routing_mode', 'global');
		so.retain = true;

		so = fwtool.addIPOption(controlOptions, null, 'lan_auto_proxy_ipv4_ips', _('Rule Proxy IPv4 addresses'),
			_('IPv4 addresses in this option automatically use rule-based proxy routing.'), 'ipv4', hosts, true);
		so.depends({
			'lan_whitelist_mode': '1',
			'homeproxy.config.routing_mode': 'bypass_mainland_china'
		});
		so.retain = true;

		so = fwtool.addMACOption(controlOptions, null, 'lan_auto_proxy_mac_addrs', _('Rule Proxy MAC addresses'),
			_('MAC addresses in this option automatically use rule-based proxy routing.'), hosts);
		so.depends({
			'lan_whitelist_mode': '1',
			'homeproxy.config.routing_mode': 'bypass_mainland_china'
		});
		so.retain = true;

		so = fwtool.addIPOption(controlOptions, null, 'lan_proxy_ipv4_ips', _('Global Proxy IPv4 addresses'),
			_('IPv4 addresses in this option are forced to use global proxy routing.'), 'ipv4', hosts, true);
		so.depends('homeproxy.config.routing_mode', 'bypass_mainland_china');
		so.retain = true;

		so = fwtool.addMACOption(controlOptions, null, 'lan_proxy_mac_addrs', _('Global Proxy MAC addresses'),
			_('MAC addresses in this option are forced to use global proxy routing.'), hosts);
		so.depends('homeproxy.config.routing_mode', 'bypass_mainland_china');
		so.retain = true;
		/* LAN IP policy end */

		/* WAN IP policy start */
		so = ss.option(form.DummyValue, '_wan_ip_policy_heading');
		so.render = () => E('h4', {}, _('WAN IP Policy'));

		so = ss.option(form.DynamicList, 'wan_proxy_ipv4_ips', _('Global Proxy IPv4 addresses'),
			_('IPv4 addresses in this option are forced to use global proxy routing.'));
		so.datatype = 'or(ip4addr, cidr4)';
		so.depends('homeproxy.config.routing_mode', 'bypass_mainland_china');
		so.retain = true;

		so = ss.option(form.DynamicList, 'wan_proxy_ipv6_ips', _('Global Proxy IPv6 addresses'),
			_('IPv6 addresses in this option are forced to use global proxy routing.'));
		so.datatype = 'or(ip6addr, cidr6)';
		so.depends({
			'homeproxy.config.routing_mode': 'bypass_mainland_china',
			'homeproxy.config.ipv6_support': '1'
		});
		so.retain = true;

		so = ss.option(form.DynamicList, 'wan_direct_ipv4_ips', _('Global Direct IPv4 addresses'),
			_('IPv4 addresses in this option are forced to use global direct routing.'));
		so.datatype = 'or(ip4addr, cidr4)';

		so = ss.option(form.DynamicList, 'wan_direct_ipv6_ips', _('Global Direct IPv6 addresses'),
			_('IPv6 addresses in this option are forced to use global direct routing.'));
		so.datatype = 'or(ip6addr, cidr6)';
		so.depends('homeproxy.config.ipv6_support', '1');
		so.retain = true;
		/* WAN IP policy end */

		/* ACL settings end */

		/* Diversion settings start */

		o = s.taboption('diversion', form.SectionValue, '_diversion', form.NamedSection, 'diversion', 'homeproxy');
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		ss = o.subsection;

		function configureDomainList(option, id) {
			// Cloneable modal options share the methods, never the cached text.
			const parsedOptions = new WeakMap();
			function parse(option, value) {
				let cached = parsedOptions.get(option);
				if (!cached || cached.value !== value) {
					cached = { value, parsed: parseDomainList(value) };
					parsedOptions.set(option, cached);
				}
				return cached.parsed;
			}
			option.rows = 12;
			option.monospace = true;
			option.rmempty = true;
			if (id != null) option.retain = true;
			option.load = function(sectionId) {
				return loadDomainList(id ?? sectionId);
			};
			option.write = function(sectionId, value) {
				const parsed = parse(this, value);
				if (parsed.error) throw new TypeError(parsed.error);
				pendingDomainLists.get(this.map).set(id ?? sectionId, parsed);
			};
			option.remove = function(sectionId) {
				this.write(sectionId, '');
			};
			option.validate = function(_section_id, value) {
				return parse(this, value).error || true;
			};
		}

		const domainMatchDescription = _('Entries containing a dot use domain suffix matching; other entries use keyword matching.');
		ss.tab('lists', _('Domain List'));
		so = ss.taboption('lists', form.TextValue, '_direct_list', _('Direct List'),
			_('Domains in this list always use direct routing.') + '<br/>' + domainMatchDescription);
		configureDomainList(so, 'direct');

		so = ss.taboption('lists', form.TextValue, '_proxy_list', _('Proxy List'),
			_('Domains in this list always use the main node.') + '<br/>' + domainMatchDescription);
		so.depends('homeproxy.config.routing_mode', 'bypass_mainland_china');
		configureDomainList(so, 'proxy');

		ss.tab('diversion_list', _('Diversion List'));
		so = ss.taboption('diversion_list', form.SectionValue, '_domain_routes',
			form.GridSection, 'domain_route', null);
		let domainRoutes = so.subsection;
		domainRoutes.anonymous = true;
		domainRoutes.addremove = true;
		domainRoutes.addbtntitle = _('Add diversion group');
		domainRoutes.nodescriptions = true;
		domainRoutes.renderMoreOptionsModal = function() {
			return form.GridSection.prototype.renderMoreOptionsModal.apply(this, arguments).then(() => {
				const modal = this.getActiveModalMap()?.closest('.modal');
				if (modal) {
					modal.classList.add('hp-diversion-modal');
					modal.appendChild(E('style', {}, [ '#modal_overlay > .hp-diversion-modal { max-width: 100%; }' ]));
				}
			});
		};
		domainRoutes.addModalOptions = function(section, sectionId) {
			configureDomainListSave(section.map, sectionId);
		};
		let domainRouteSerial = 0;
		function newDomainRouteId() {
			let id;
			do {
				id = 'route_' + Date.now().toString(36) + (domainRouteSerial++).toString(36);
			} while (uci.get('homeproxy', id) != null);
			return id;
		}

		/* Keep diversion group IDs stable across UCI reloads so their files remain addressable. */
		domainRoutes.handleAdd = function(/* ev */) {
			const config_name = this.uciconfig ?? this.map.config;
			const section_id = this.map.data.add(config_name, this.sectiontype, newDomainRouteId());
			const mapNode = this.getPreviousModalMap();
			const prevMap = mapNode ? dom.findClassInstance(mapNode) : this.map;

			prevMap.addedSection = section_id;
			return this.renderMoreOptionsModal(section_id);
		};

		let dro = domainRoutes.option(form.Flag, 'enabled', _('Enable'));
		dro.default = dro.enabled;
		dro.rmempty = false;
		dro.editable = true;

		dro = domainRoutes.option(form.Value, 'label', _('Name'));
		dro.rmempty = false;

		dro = domainRoutes.option(form.ListValue, 'node', _('Node'));
		dro.value('urltest', _('URLTest'));
		for (let i in proxy_nodes)
			dro.value(i, E('span', {}, [proxy_nodes[i]]));
		dro.value('tailscale', _('[Tailscale] Tailscale'));
		uci.sections('homeproxy', 'domain_route', (section) => {
			if (section.node && !['tailscale', 'urltest'].includes(section.node) && !proxy_nodes[section.node])
				dro.value(section.node, _('Unavailable node: %s').format(section.node));
		});
		dro.rmempty = false;
		dro.textvalue = function(section_id) {
			const value = this.cfgvalue(section_id);
			if (value === 'urltest')
				return _('URLTest');
			if (value === 'tailscale' && uci.get('homeproxy', 'tailscale', 'enabled') === '1')
				return _('[Tailscale] Tailscale');
			return value !== 'tailscale' && proxy_nodes[value] ? E('span', {}, [proxy_nodes[value]]) :
				_('Node unavailable; using the main node.');
		};

		dro = domainRoutes.option(hp.CBIStaticList, 'urltest_nodes', _('URLTest nodes'),
			_('List of nodes to test.'));
		for (const id in proxy_nodes)
			dro.value(id, E('span', {}, [proxy_nodes[id]]));
		dro.depends('node', 'urltest');
		dro.rmempty = false;
		dro.retain = true;
		dro.modalonly = true;
		dro.validate = function(section_id) {
			// DynamicList also validates its empty add-item control; validate the list.
			const value = this.formvalue(section_id);
			const nodes = Array.isArray(value) ? value : (value ? [value] : []);
			return nodes.length > 0 && nodes.every((id) => Object.prototype.hasOwnProperty.call(proxy_nodes, id)) ||
				_('Select at least one available URLTest node.');
		};

		dro = domainRoutes.option(form.Flag, 'urltest_interrupt_exist_connections', _('Interrupt existing connections'),
			_('Interrupt existing connections when the selected outbound has changed.'));
		dro.default = dro.disabled;
		dro.depends('node', 'urltest');
		dro.rmempty = false;
		dro.retain = true;
		dro.modalonly = true;

		dro = domainRoutes.option(form.TextValue, '_domain_list', _('Domain List'), domainMatchDescription);
		dro.modalonly = true;
		configureDomainList(dro);


		/* Diversion settings end */

		/* Tailscale settings start */

		o = s.taboption('tailscale', form.SectionValue, '_tailscale', form.NamedSection, 'tailscale', 'homeproxy');
		o.depends('routing_mode', 'bypass_mainland_china');
		o.depends('routing_mode', 'global');
		ss = o.subsection;

		so = ss.option(form.Flag, 'enabled', _('Enable Tailscale'),
			_('Enable the sing-box Tailscale endpoint. A main node must also be enabled.'));
		so.default = so.disabled;
		so.rmempty = false;

		so = ss.option(form.Value, 'auth_key', _('Authentication key'),
			_('Used only when creating the node. Leave empty to sign in using the login button below.'));
		so.password = true;
		so.rmempty = true;
		so.retain = true;
		so.depends('enabled', '1');

		so = ss.option(form.DummyValue, '_tailscale_status', _('Login status'));
		so.depends('enabled', '1');
		so.renderWidget = function(section_id) {
			const container = E('div', {}, _('Collecting data...'));
			let previous;
			lifecycle.poll(container, 'tailscale-status',
				() => L.resolveDefault(callTailscaleStatus(), {}),
				(status) => {
					const display = tailscaleStatusDisplay(status);
					if (previous && display.text === previous.text && display.href === previous.href &&
					    display.className === previous.className) return;
					const { href, text, className } = display;
					dom.content(container, href ? E('a', { class: 'cbi-button cbi-button-action', href,
						target: '_blank', rel: 'noopener noreferrer' }, text) : E('span', { class: className }, text));
					previous = display;
				}, 5, true,
				() => uci.get('homeproxy', 'tailscale', 'enabled') === '1' && this.isActive(section_id));
			return container;
		};

		so = ss.option(form.Value, 'control_url', _('Control server'),
			_('Coordination server URL. Leave empty to use the official Tailscale service.'));
		so.placeholder = 'https://controlplane.tailscale.com';
		so.rmempty = true;
		so.retain = true;
		so.depends('enabled', '1');
		so.validate = function(_section_id, value) {
			if (!value)
				return true;
			try {
				const url = new URL(value);
				return (url.hostname && ['http:', 'https:'].includes(url.protocol)) ||
					_('Expecting: %s').format(_('valid URL'));
			} catch (e) {
				return _('Expecting: %s').format(_('valid URL'));
			}
		};

		so = ss.option(form.Value, 'hostname', _('Hostname'),
			_('Device name shown in the Tailscale network. The system hostname is used when empty.'));
		so.datatype = 'hostname';
		so.rmempty = true;
		so.retain = true;
		so.depends('enabled', '1');

		so = ss.option(form.Flag, 'accept_routes', _('Accept routes'),
			_('Accept subnet routes advertised by other Tailscale nodes.'));
		so.default = so.disabled;
		so.rmempty = false;
		so.retain = true;
		so.depends('enabled', '1');

		so = ss.option(form.Value, 'exit_node', _('Exit node'),
			_('Exit node name or IP address. Public domains can use Tailscale diversion only when an exit node is available.'));
		so.rmempty = true;
		so.retain = true;
		so.depends('enabled', '1');
		so.validate = function(section_id, value) {
			if (!value)
				return true;
			if (this.section.formvalue(section_id, 'advertise_exit_node') === '1')
				return _('An exit node cannot be used and advertised at the same time.');
			return stubValidator.apply('hostname', value) ||
				stubValidator.apply('ip4addr', value) ||
				stubValidator.apply('ip6addr', value) ||
				_('Expecting: %s').format(_('valid hostname or IP address'));
		};

		so = ss.option(form.Flag, 'exit_node_allow_lan_access', _('Allow LAN access with exit node'),
			_('Keep locally accessible subnets outside the selected exit node.'));
		so.default = so.disabled;
		so.rmempty = false;
		so.retain = true;
		so.depends('enabled', '1');

		so = ss.option(form.DynamicList, 'advertise_routes', _('Advertised routes'),
			_('LAN subnets advertised as reachable through this router. Routes must also be approved by the coordination server.'));
		so.rmempty = true;
		so.retain = true;
		so.depends('enabled', '1');
		so.validate = function(_section_id, value) {
			/* Validate here: LuCI's CIDR datatype replaces value with the prefix length. */
			if (value && !stubValidator.apply('cidr', value))
				return _('Expecting: %s').format(_('valid network in CIDR notation'));
			if (value === '0.0.0.0/0' || value === '::/0')
				return _('Use "Advertise as exit node" instead of a default route.');
			return true;
		};

		so = ss.option(form.Flag, 'advertise_exit_node', _('Advertise as exit node'),
			_('Advertise this router as an exit node. Approval is still required on the coordination server.'));
		so.default = so.disabled;
		so.rmempty = false;
		so.retain = true;
		so.depends('enabled', '1');
		so.validate = function(section_id, value) {
			if (value === '1' && this.section.formvalue(section_id, 'exit_node'))
				return _('An exit node cannot be used and advertised at the same time.');
			return true;
		};

		so = ss.option(form.Value, 'listen_port', _('Listen port'),
			_('UDP port for WireGuard and peer-to-peer traffic. A port is selected automatically when empty.'));
		so.datatype = 'port';
		so.rmempty = true;
		so.retain = true;
		so.depends('enabled', '1');
		/* Tailscale settings end */

		return m.render().then(root => E('div', {}, [
			E('style', {}, [
				'#cbi-homeproxy-config{container-type:inline-size;container-name:hp-form}' +
				'@container hp-form (max-width:600px){' +
				'#cbi-homeproxy-config .cbi-value:not(.hidden){display:block}' +
				'#cbi-homeproxy-config .cbi-value>.cbi-value-title{display:block;float:none;flex:none;width:auto;margin:0 0 8px;padding:0;text-align:left}' +
				'#cbi-homeproxy-config .cbi-value>.cbi-value-field{display:block;flex:none;width:auto;margin:0;padding:0}}' +
				'#cbi-homeproxy-config-main_urltest_interrupt_exist_connections:not(.hidden)~#cbi-homeproxy-config-dns_server{padding-top:16px}' +
				'#cbi-homeproxy [data-tab="routing"] .cbi-value-description{margin-top:8px;line-height:1.5}'
			]), root
		]));
	}
});
