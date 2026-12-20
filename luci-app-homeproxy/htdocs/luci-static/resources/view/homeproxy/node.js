/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require fs';
'require homeproxy.lifecycle as lifecycle';
'require homeproxy.subscriptions as subscriptions';
'require rpc';
'require uci';
'require ui';
'require view';

'require homeproxy as hp';

// Keep the native ubus status so an unchanged configuration is a no-op.
const callSubscriptionApply = rpc.declare({
	object: 'uci',
	method: 'apply',
	params: ['timeout', 'rollback'],
	reject: false
});

const callNodeLatencyTest = rpc.declare({
	object: 'luci.homeproxy',
	method: 'node_latency_test',
	params: ['nodes'],
	expect: { '': { results: [] } },
	reject: true
});

function waitSubscriptionTask(map) {
	return new Promise((resolve) => {
		let timer;
		const finish = (attached) => {
			if (timer != null) window.clearTimeout(timer);
			document.removeEventListener('visibilitychange', wake);
			observer.disconnect();
			resolve(attached);
		};
		const wake = () => {
			if (timer != null) window.clearTimeout(timer);
			timer = null;
			if (!map.root?.isConnected) return finish(false);
			if (document.visibilityState === 'hidden') return;
			timer = window.setTimeout(() => {
				timer = null;
				if (document.visibilityState !== 'hidden') finish(!!map.root?.isConnected);
			}, 1000);
		};
		const host = document.getElementById('view') || document.body;
		const observer = new MutationObserver(() => {
			if (!map.root?.isConnected) finish(false);
		});
		observer.observe(host, { childList: true, subtree: !!host.id });
		document.addEventListener('visibilitychange', wake);
		wake();
	});
}

function allowInsecureConfirm(ev, _section_id, value) {
	if (value === '1' && !confirm(_('Are you sure to allow insecure?')))
		ev.target.firstElementChild.checked = null;
}

function normalizeHysteriaHoppingPort(mport) {
	if (!mport)
		return null;

	const ports = mport.split(',')
		.map((p) => p.trim())
		.filter((p) => p.length)
		.map((p) => (/^\d+$/.test(p) ? `${p}:${p}` : p.replace('-', ':')));
	return ports.length ? ports : null;
}

function splitHysteriaALPN(value) {
	const alpn = value.split(',').map(part => part.trim()).filter(Boolean);
	return alpn.length ? alpn : null;
}

function getShareLinkDescription(features) {
	return features.with_quic
		? _('Supports AnyTLS, HTTP(S), Hysteria, Hysteria2, Shadowsocks, SOCKS4/4A/5, Trojan, TUIC, VLESS and VMess share links.')
		: _('Supports AnyTLS, HTTP(S), Shadowsocks, SOCKS4/4A/5, Trojan, VLESS and VMess share links.');
}

function validateCronField(field, minimum, maximum) {
	return field.split(',').every((item) => {
		const parts = item.split('/');
		if (parts.length > 2 || !parts[0])
			return false;

		if (parts.length === 2) {
			const step = Number(parts[1]);
			if (!/^\d+$/.test(parts[1]) || step < 1 || step > maximum - minimum + 1)
				return false;
		}

		if (parts[0] === '*')
			return true;

		const range = parts[0].split('-');
		if (range.length > 2 || range.some((value) => !/^\d+$/.test(value)))
			return false;

		const start = Number(range[0]);
		const end = Number(range[range.length - 1]);
		return start >= minimum && end <= maximum && start <= end;
	});
}

function normalizeCronExpression(value) {
	return String(value || '').trim().replace(/\s+/g, ' ');
}

function validateCronExpression(_section_id, value) {
	const fields = normalizeCronExpression(value).split(' ');
	const limits = [ [ 0, 59 ], [ 0, 23 ], [ 1, 31 ], [ 1, 12 ], [ 0, 6 ] ];

	if (fields.length === limits.length && fields.every((field, index) =>
		validateCronField(field, limits[index][0], limits[index][1])))
		return true;

	return _('Minutes (0-59), hours (0-23), days (1-31), months (1-12), weekdays (0-6).');
}

function parseECHConfig(value) {
	if (!value || ['0', 'false', 'none'].includes(value))
		return {};
	const query = value.match(/^(?:([^+]+)\+)?((?:https|udp):\/\/.+)$/);
	if (query) {
		const server = new URL(query[2]);
		if (!server.hostname || server.username || server.password || server.hash ||
		    (query[1] && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*[A-Za-z0-9]$/.test(query[1])))
			throw new TypeError(_('Invalid ECH DNS query settings.'));
		return { tls_ech: '1', tls_ech_query_server_name: query[1], tls_ech_query_server: query[2] };
	}
	if (!/^[A-Za-z0-9+\/]+={0,2}$/.test(value) || !atob(value).length)
		throw new TypeError(_('Invalid ECH configuration.'));
	return { tls_ech: '1', tls_ech_config: ['-----BEGIN ECH CONFIGS-----', value, '-----END ECH CONFIGS-----'] };
}

function explicitSharePort(uri, fallback) {
	const authority = String(uri[1] || '').split(/[/?#]/, 1)[0];
	const match = authority.match(/:(\d+)$/);
	return match ? match[1] : fallback;
}

// Match the VMess subscription importer's alias precedence and secure default.
function parseVmessInsecure(...values) {
	for (let value of values) {
		if (typeof value === 'string')
			value = value.trim().toLowerCase();
		if ([true, 1, '1', 'true', 'yes'].includes(value))
			return '1';
		if ([false, 0, '0', 'false', 'no'].includes(value))
			return '0';
	}
	return '0';
}

function parseShareLink(uri, features) {
	let config, url, params;

	const separator = uri.indexOf('://');
	if (separator < 0)
		return null;
	uri = [uri.slice(0, separator), uri.slice(separator + 3)];
	if (uri[0])
		uri[0] = uri[0].toLowerCase();
	if (uri[0] && uri[1]) {
		switch (uri[0]) {
		case 'anytls':
			/* https://github.com/anytls/anytls-go/blob/v0.0.8/docs/uri_scheme.md */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;
			let anytls_fp = params.get('fp');
			if (['none', 'disable', 'disabled'].includes(anytls_fp))
				anytls_fp = null;
			else if (!anytls_fp)
				anytls_fp = 'chrome';

			/* Check if password exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'anytls',
				address: url.hostname,
				port: url.port || '80',
				password: url.username ? decodeURIComponent(url.username) : null,
				tls: '1',
				tls_sni: params.get('sni'),
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_utls: features.with_utls ? anytls_fp : null
			};

			break;
		case 'http':
		case 'https':
			url = new URL('http://' + uri[1]);

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'http',
				address: url.hostname,
				port: explicitSharePort(uri, uri[0] === 'https' ? '443' : '80'),
				username: url.username ? decodeURIComponent(url.username) : null,
				password: url.password ? decodeURIComponent(url.password) : null,
				tls: (uri[0] === 'https') ? '1' : '0'
			};

			break;
		case 'hysteria':
			/* https://github.com/HyNetwork/hysteria/wiki/URI-Scheme */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* WeChat-Video / FakeTCP are unsupported by sing-box currently */
			if (!features.with_quic || (params.get('protocol') && params.get('protocol') !== 'udp'))
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'hysteria',
				address: url.hostname,
				port: url.port || '80',
				hysteria_hopping_port: normalizeHysteriaHoppingPort(params.get('mport')),
				hysteria_auth_type: params.get('auth') ? 'string' : null,
				hysteria_auth_payload: params.get('auth'),
				hysteria_obfs_password: params.get('obfsParam'),
				hysteria_down_mbps: params.get('downmbps'),
				hysteria_up_mbps: params.get('upmbps'),
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('peer'),
				tls_alpn: splitHysteriaALPN(params.get('alpn') || '')
			};

			break;
		case 'hysteria2':
		case 'hy2':
			/* https://v2.hysteria.network/docs/developers/URI-Scheme/ */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			if (!features.with_quic)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'hysteria2',
				address: url.hostname,
				port: explicitSharePort(uri, '443'),
				password: url.username ? (
					decodeURIComponent(url.username + (url.password ? (':' + url.password) : ''))
				) : null,
				hysteria_hopping_port: normalizeHysteriaHoppingPort(params.get('mport')),
				hysteria_obfs_type: params.get('obfs'),
				hysteria_obfs_password: params.get('obfs-password'),
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni')
			};

			break;
		case 'socks':
		case 'socks4':
		case 'socks4a':
		case 'socks5':
		case 'socks5h':
			url = new URL('http://' + uri[1]);

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'socks',
				address: url.hostname,
				port: url.port || '80',
				username: url.username ? decodeURIComponent(url.username) : null,
				password: url.password ? decodeURIComponent(url.password) : null,
				socks_version: (uri[0] === 'socks4a') ? '4a' : (uri[0] === 'socks4') ? '4' : '5'
			};

			break;
		case 'ss':
			try {
				/* SIP002 format https://shadowsocks.org/doc/sip002.html */
				url = new URL('http://' + uri[1]);

				let userinfo;
				if (url.username && url.password) {
					/* User info encoded with URIComponent */
					userinfo = [url.username, decodeURIComponent(url.password)];
				} else if (url.username) {
					/* User info encoded with base64 */
					userinfo = hp.decodeBase64Str(decodeURIComponent(url.username)).split(':');
					if (userinfo.length > 1)
						userinfo = [userinfo[0], userinfo.slice(1).join(':')]
				}

				if (!hp.shadowsocks_encrypt_methods.includes(userinfo[0]) ||
				    (userinfo[0] !== 'none' && !userinfo[1]))
					return null;

				let plugin, plugin_opts;
				if (url.search && url.searchParams.get('plugin')) {
					let plugin_info = url.searchParams.get('plugin').split(';');
					plugin = plugin_info[0] === 'simple-obfs' ? 'obfs-local' : plugin_info[0];
					plugin_opts = (plugin_info.length > 1) ? plugin_info.slice(1).join(';') : null;
				}

				config = {
					label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
					type: 'shadowsocks',
					address: url.hostname,
					port: url.port || '80',
					shadowsocks_encrypt_method: userinfo[0],
					password: userinfo[1],
					shadowsocks_plugin: plugin,
					shadowsocks_plugin_opts: plugin_opts
				};
			} catch(e) {
				return null;
			}

			break;
		case 'trojan':
			/* https://p4gefau1t.github.io/trojan-go/developer/url/ */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if password exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'trojan',
				address: url.hostname,
				port: url.port || '80',
				password: decodeURIComponent(url.username),
				transport: params.get('type') !== 'tcp' ? params.get('type') : null,
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? params.get('alpn').split(',') : null,
				tls_utls: features.with_utls ? params.get('fp') : null,
				...parseECHConfig(params.get('ech'))
			};
			switch (params.get('type')) {
			case 'grpc':
				config.grpc_servicename = params.get('serviceName');
				break;
			case 'http':
				config.http_host = params.get('host') ? params.get('host').split(',') : null;
				config.http_path = params.get('path') || null;
				break;
			case 'httpupgrade':
				config.httpupgrade_host = params.get('host') ? params.get('host') : null;
				config.http_path = params.get('path') || null;
				break;
			case 'ws':
				config.ws_host = params.get('host') ? params.get('host') : null;
				config.ws_path = params.get('path') || null;
				break;
			}

			break;
		case 'tuic':
			/* https://github.com/daeuniverse/dae/discussions/182 */
			if (!features.with_quic)
				return null;
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if uuid exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'tuic',
				address: url.hostname,
				port: url.port || '80',
				uuid: url.username,
				password: url.password ? decodeURIComponent(url.password) : null,
				tuic_congestion_control: params.get('congestion_control'),
				tuic_udp_relay_mode: params.get('udp_relay_mode'),
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? params.get('alpn').split(',') : null
			};

			break;
		case 'vless':
			/* https://github.com/XTLS/Xray-core/discussions/716 */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Unsupported protocol */
			if (params.get('type') === 'kcp')
				return null;
			else if (params.get('type') === 'quic' && ((params.get('quicSecurity') && params.get('quicSecurity') !== 'none') || !features.with_quic))
				return null;
			/* Check if uuid exists; omitted transport means TCP. */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'vless',
				address: url.hostname,
				port: url.port || '80',
				uuid: url.username,
				transport: params.get('type') !== 'tcp' ? params.get('type') : null,
				tls: ['tls', 'xtls', 'reality'].includes(params.get('security')) ? '1' : '0',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? params.get('alpn').split(',') : null,
				tls_reality: (params.get('security') === 'reality') ? '1' : '0',
				tls_reality_public_key: params.get('pbk') ? decodeURIComponent(params.get('pbk')) : null,
				tls_reality_short_id: params.get('sid'),
				tls_utls: features.with_utls ? params.get('fp') : null,
				vless_flow: ['tls', 'reality'].includes(params.get('security')) ? params.get('flow') : null,
				...parseECHConfig(params.get('ech'))
			};
			switch (params.get('type')) {
			case 'grpc':
				config.grpc_servicename = params.get('serviceName');
				break;
			case 'http':
			case 'tcp':
				if (config.transport === 'http' || params.get('headerType') === 'http') {
					config.transport = 'http';
					config.http_host = params.get('host') ? params.get('host').split(',') : null;
					config.http_path = params.get('path') || null;
				}
				break;
			case 'httpupgrade':
				config.httpupgrade_host = params.get('host') ? params.get('host') : null;
				config.http_path = params.get('path') || null;
				break;
			case 'ws':
				config.ws_host = params.get('host') ? params.get('host') : null;
				config.ws_path = params.get('path') || null;
				break;
			}

			break;
		case 'vmess':
			/* "Lovely" shadowrocket format */
			if (uri.includes('&'))
				return null;

			/* https://github.com/2dust/v2rayN/wiki/Description-of-VMess-share-link */
			uri = JSON.parse(hp.decodeBase64Str(uri[1]));

			if (uri.v != '2')
				return null;
			/* Unsupported protocols */
			else if (uri.net === 'kcp')
				return null;
			else if (uri.net === 'quic' && ((uri.type && uri.type !== 'none') || uri.path || !features.with_quic))
				return null;
			/* https://www.v2fly.org/config/protocols/vmess.html#vmess-md5-%E8%AE%A4%E8%AF%81%E4%BF%A1%E6%81%AF-%E6%B7%98%E6%B1%B0%E6%9C%BA%E5%88%B6
			 * else if (uri.aid && parseInt(uri.aid) !== 0)
			 * 	return null;
			 */

			if ((typeof uri.port !== 'number' && typeof uri.port !== 'string') ||
			    !/^\d+$/.test(String(uri.port)) || Number(uri.port) < 1 || Number(uri.port) > 65535)
				return null;

			config = {
				label: uri.ps,
				type: 'vmess',
				address: uri.add,
				port: String(uri.port),
				uuid: uri.id,
				vmess_alterid: uri.aid == null ? null : String(uri.aid),
				vmess_encrypt: uri.scy || 'auto',
				transport: (uri.net !== 'tcp') ? uri.net : null,
				tls: uri.tls === 'tls' ? '1' : '0',
				tls_insecure: uri.tls === 'tls' ? parseVmessInsecure(uri.allowInsecure, uri.insecure) : '0',
				tls_sni: uri.sni || uri.host,
				tls_alpn: uri.alpn ? uri.alpn.split(',') : null,
				tls_utls: features.with_utls ? uri.fp : null,
				...parseECHConfig(uri.ech)
			};
			switch (uri.net) {
			case 'grpc':
				config.grpc_servicename = uri.path;
				break;
			case 'h2':
			case 'tcp':
				if (uri.net === 'h2' || uri.type === 'http') {
					config.transport = 'http';
					config.http_host = uri.host ? uri.host.split(',') : null;
					config.http_path = uri.path;
				}
				break;
			case 'httpupgrade':
				config.httpupgrade_host = uri.host;
				config.http_path = uri.path;
				break;
			case 'ws':
				config.ws_host = uri.host;
				config.ws_path = uri.path;
				break;
			}

			break;
		}
	}

	if (config) {
		// Only consume a leading numeric early-data hint, not the rest of the query.
		const early = config.ws_path && /^([^?]*)\?ed=([0-9]+)(&.*)?$/.exec(config.ws_path);
		if (early) {
			config.ws_path = early[1] + (early[3] ? '?' + early[3].slice(1) : '');
			config.websocket_early_data_header = 'Sec-WebSocket-Protocol';
			config.websocket_early_data = early[2];
		}
		config.tls_utls = hp.realityFingerprint(config, !!features.with_utls);
		if (['vless', 'vmess', 'trojan'].includes(config.type) && config.transport &&
		    !['tcp', 'http', 'ws', 'grpc', 'httpupgrade', 'quic'].includes(config.transport))
			throw new TypeError(_('Unsupported transport: %s.').format(config.transport));
		if (!config.address || !config.port || (Number(config.port) === 0 && !config.hysteria_hopping_port))
			return null;
		else if (!config.label)
			config.label = config.address + ':' + config.port;

		config.address = config.address.replace(/\[|\]/g, '');
	}

	return config;
}

const NODE_LATENCY_ROW_STATES = Object.freeze({
	UNTESTED: 'untested',
	TESTING: 'testing',
	SUCCESS: 'success',
	TIMEOUT: 'timeout',
	ERROR: 'error'
});

const NODE_LATENCY_ROW_STATE_VALUES = Object.freeze(Object.values(NODE_LATENCY_ROW_STATES));

function resolveNodeLatencyResult(result) {
	let state = result?.state;
	let latency_ms = (result?.latency_ms != null) ? result.latency_ms : null;
	let error = result?.error || null;

	if (error?.code?.endsWith('_timeout'))
		state = NODE_LATENCY_ROW_STATES.TIMEOUT;
	else if (error)
		state = NODE_LATENCY_ROW_STATES.ERROR;
	else if (latency_ms != null)
		state = NODE_LATENCY_ROW_STATES.SUCCESS;

	return { state, latency_ms, error };
}

function getNodeLatencyErrorText(error_code) {
	switch (error_code) {
	case 'backend_execution_failed':
	case 'runtime_launch_failed':
	case 'runtime_prepare_failed':
		return _('Backend execution failed');
	case 'delay_failed':
		return _('Probe failed');
	case 'invalid_outbound':
	case 'invalid_node':
		return _('Invalid node');
	case 'invalid_response':
		return _('Invalid response');
	case 'rpc_failed':
		return _('RPC failed');
	default:
		return _('Error');
	}
}

function getNodeLatencyStatusText(row_state) {
	if (!row_state)
		return _('Not tested');

	switch (row_state.state) {
	case NODE_LATENCY_ROW_STATES.TESTING:
		return _('Testing');
	case NODE_LATENCY_ROW_STATES.SUCCESS:
		return (row_state.latency_ms != null) ? _('%s ms').format(row_state.latency_ms) : _('Success');
	case NODE_LATENCY_ROW_STATES.TIMEOUT:
		return _('Timeout');
	case NODE_LATENCY_ROW_STATES.ERROR:
		return getNodeLatencyErrorText(row_state.error?.code);
	case NODE_LATENCY_ROW_STATES.UNTESTED:
	default:
		return _('Not tested');
	}
}

function getNodeLatencyStatusStyle(row_state) {
	if (!row_state)
		return 'color:var(--cbi-muted-color, var(--text-muted, gray))';

	switch (row_state.state) {
	case NODE_LATENCY_ROW_STATES.TESTING:
		return 'color:var(--cbi-primary-color, var(--primary, #0a84ff))';
	case NODE_LATENCY_ROW_STATES.SUCCESS:
		return 'color:var(--success, light-dark(#15803d, #16a34a))';
	case NODE_LATENCY_ROW_STATES.TIMEOUT:
		return 'color:var(--warning, light-dark(#c2410c, #ff8c00))';
	case NODE_LATENCY_ROW_STATES.ERROR:
		return 'color:var(--danger, light-dark(#b91c1c, #dc2626))';
	case NODE_LATENCY_ROW_STATES.UNTESTED:
	default:
		return 'color:var(--cbi-muted-color, var(--text-muted, gray))';
	}
}

function renderNodeLatencyStatusNode(row_state) {
	return E('strong', { 'style': getNodeLatencyStatusStyle(row_state) }, [ getNodeLatencyStatusText(row_state) ]);
}

function getNodeLatencyActionTitle(row_state) {
	return (row_state?.state === NODE_LATENCY_ROW_STATES.TESTING) ? _('Testing') : _('Test');
}

function createNodeLatencyRowStateModel() {
	let rows = Object.create(null);

	const buildRowState = (state, result) => {
		let resolved_result = resolveNodeLatencyResult(result);

		return {
			state: state,
			latency_ms: resolved_result.latency_ms,
			measured_at: (result && result.measured_at) ? result.measured_at : null,
			error: resolved_result.error
		};
	};

	const normalizeState = (state) => {
		if (NODE_LATENCY_ROW_STATE_VALUES.includes(state))
			return state;

		return NODE_LATENCY_ROW_STATES.ERROR;
	};

	const ensure = (section_id) => {
		if (!section_id)
			return buildRowState(NODE_LATENCY_ROW_STATES.UNTESTED, null);

		if (!rows[section_id])
			rows[section_id] = buildRowState(NODE_LATENCY_ROW_STATES.UNTESTED, null);

		return rows[section_id];
	};

	return {
		get: (section_id) => ensure(section_id),

		set: (section_id, state, result) => {
			if (!section_id)
				return null;

			rows[section_id] = buildRowState(normalizeState(state), result);
			return rows[section_id];
		},

		setFromProbeResult: (section_id, result) => {
			if (!section_id)
				return null;

			let resolved_result = resolveNodeLatencyResult(result);
			let state = resolved_result.state ? normalizeState(resolved_result.state) : NODE_LATENCY_ROW_STATES.ERROR;
			rows[section_id] = buildRowState(state, result);
			return rows[section_id];
		}
	};
}

function renderNodeSettings(section, data, features, node_latency_row_state) {
	let s = section, o;
	/* Keep native tables scrollable without widening the surrounding page. */
	s.renderContents = function() {
		const el = form.GridSection.prototype.renderContents.apply(this, arguments);
		el.classList.add('hp-node-list');
		return el;
	};
	s.renderMoreOptionsModal = function() {
		return form.GridSection.prototype.renderMoreOptionsModal.apply(this, arguments).then(() => {
			const modal = this.getActiveModalMap()?.closest('.modal');
			if (modal)
				modal.classList.add('hp-node-modal');
		});
	};
	s.rowcolors = true;
	s.sortable = true;
	s.nodescriptions = true;
	s.max_cols = 7;
	s.modaltitle = L.bind(hp.loadModalTitle, this, _('Node'), _('Add a node'), data[0]);
	s.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
	s.node_latency_row_state = node_latency_row_state;
	s.getNodeLatencyRowState = function(section_id) {
		return node_latency_row_state.get(section_id);
	}
	s.setNodeLatencyRowState = function(section_id, state, result) {
		return node_latency_row_state.set(section_id, state, result);
	}
	s.setNodeLatencyRowStateFromProbeResult = function(section_id, result) {
		return node_latency_row_state.setFromProbeResult(section_id, result);
	}
	s.refreshNodeLatencyRow = function(section_id) {
		let row_state = this.getNodeLatencyRowState(section_id);
		let latency_id = 'cbi-%s-%s-_latency'.format(data[0], section_id);
		let test_id = 'cbi-%s-%s-_test_latency'.format(data[0], section_id);

		let status_widget = this.map.findElement('id', latency_id);
		if (status_widget)
			dom.content(status_widget, renderNodeLatencyStatusNode(row_state));

		let test_widget = this.map.findElement('id', test_id);
		let test_button = test_widget ? test_widget.querySelector('button') : null;
		if (test_button) {
			test_button.textContent = getNodeLatencyActionTitle(row_state);
			test_button.disabled = this.map.readonly || features.with_clash_api === false || row_state.state === NODE_LATENCY_ROW_STATES.TESTING;
		}
	}

	s.handleNodeLatencyTests = async function(section_ids, onProgress) {
		if (this.map.readonly || features.with_clash_api === false || !this.map.root?.isConnected)
			return;
		// A row test may already be in flight when a bulk run starts.
		section_ids = Array.from(new Set(section_ids || [])).filter((sid) =>
			sid && this.getNodeLatencyRowState(sid).state !== NODE_LATENCY_ROW_STATES.TESTING);
		for (let sid of section_ids) {
			this.setNodeLatencyRowState(sid, NODE_LATENCY_ROW_STATES.TESTING, null);
			this.refreshNodeLatencyRow(sid);
		}

		onProgress?.(0, section_ids.length);
		for (let offset = 0; offset < section_ids.length; offset += 16) {
			if (!this.map.root.isConnected) break;
			const batch = section_ids.slice(offset, offset + 16);
			await callNodeLatencyTest(batch).then((response) => {
				let results = Object.create(null);
				for (let result of response?.results || [])
					if (result?.node)
						results[result.node] = result;

				for (let sid of batch) {
					if (results[sid])
						this.setNodeLatencyRowStateFromProbeResult(sid, results[sid]);
					else
						this.setNodeLatencyRowState(sid, NODE_LATENCY_ROW_STATES.ERROR, {
							error: {
								code: 'invalid_response',
								message: 'missing node latency result'
							}
						});
				}
			}).catch((err) => {
				for (let sid of batch)
					this.setNodeLatencyRowState(sid, NODE_LATENCY_ROW_STATES.ERROR, {
						error: {
							code: 'rpc_failed',
							message: String(err)
						}
					});
			}).then(() => {
				if (!this.map.root.isConnected) return;
				for (let sid of batch)
					this.refreshNodeLatencyRow(sid);
			});
			onProgress?.(Math.min(offset + 16, section_ids.length), section_ids.length);
		}
	}
	s.handleNodeLatencyTest = function(section_id) {
		return this.handleNodeLatencyTests([section_id]);
	}

	o = s.option(form.Button, '_apply', _('Apply'));
	o.editable = true;
	o.modalonly = false;
	o.inputstyle = 'apply';
	o.inputtitle = function(section_id) {
		const applied = uci.get(data[0], 'config', 'main_node') === section_id;
		this.readonly = !!this.map.readonly || applied;
		return applied ? _('Applied') : _('Apply');
	}
	o.onclick = function(ev, section_id) {
		if (this.map.readonly) return;
		return this.map.save(() => uci.set(data[0], 'config', 'main_node', section_id), true).then(() => {
			ui.changes.apply(true);
		});
	}
	o = s.option(form.DummyValue, '_latency', _('Latency'));
	o.rawhtml = true;
	o.modalonly = false;
	o.textvalue = function(section_id) {
		return E('span', { 'id': 'cbi-%s-%s-_latency'.format(data[0], section_id) }, [
			renderNodeLatencyStatusNode(this.section.getNodeLatencyRowState(section_id))
		]);
	}

	o = s.option(form.Button, '_test_latency', _('Test'));
	o.editable = true;
	o.modalonly = false;
	o.inputstyle = 'action';
	o.inputtitle = function(section_id) {
		return getNodeLatencyActionTitle(this.section.getNodeLatencyRowState(section_id));
	}
	o.onclick = function(ev, section_id) {
		if (!this.map.readonly)
			return this.section.handleNodeLatencyTest(section_id);
	}
	o.renderWidget = function(section_id, _option_index, cfgvalue) {
		let hiddenEl = new ui.Hiddenfield((cfgvalue != null) ? cfgvalue : '', {
			id: this.cbid(section_id)
		});
		let outputEl = E('output', { 'for': this.cbid(section_id) });
		let row_state = s.getNodeLatencyRowState(section_id);

		outputEl.appendChild(E('button', {
			'class': 'cbi-button cbi-button-action',
			'type': 'button',
			'click': ui.createHandlerFn(this, (section_id, ev) => this.onclick(ev, section_id), section_id),
			'disabled': (this.map.readonly || features.with_clash_api === false || row_state.state === NODE_LATENCY_ROW_STATES.TESTING) ? true : null,
		'title': features.with_clash_api === false ? _('Latency tests require Clash API support.') : null
		}, [ getNodeLatencyActionTitle(row_state) ]));

		return E([ outputEl, hiddenEl.render() ]);
	}

	o = s.option(form.Value, 'label', _('Label'));
	o.load = L.bind(hp.loadDefaultLabel, this, data[0]);
	o.validate = L.bind(hp.validateUniqueValue, this, data[0], 'node', 'label');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'type', _('Type'));
	const disabledTypes = {};
	o.value('direct', _('Direct'));
	o.value('anytls', _('AnyTLS'));
	o.value('http', _('HTTP'));
	if (features.with_quic) {
		o.value('hysteria', _('Hysteria'));
		o.value('hysteria2', _('Hysteria2'));
		} else {
		disabledTypes.hysteria = _('Hysteria');
		disabledTypes.hysteria2 = _('Hysteria2');
		}
		o.value('shadowsocks', _('Shadowsocks'));
	o.value('shadowtls', _('ShadowTLS'));
	o.value('socks', _('SOCKS'));
	o.value('ssh', _('SSH'));
	o.value('trojan', _('Trojan'));
	if (features.with_quic)
		o.value('tuic', _('TUIC'));
	else
		disabledTypes.tuic = _('TUIC');
	if (features.with_wireguard && features.with_gvisor)
		o.value('wireguard', _('WireGuard'));
	else
		disabledTypes.wireguard = _('WireGuard');
	o.value('vless', _('VLESS'));
	o.value('vmess', _('VMess'));
	o.rmempty = false;
	hp.retainUnavailableChoice(o, disabledTypes, !!data[1]);

	o = s.option(form.Value, 'address', _('Address'));
	o.datatype = 'host';
	o.depends({'type': 'direct', '!reverse': true});
	o.rmempty = false;

	o = s.option(form.Value, 'port', _('Port'));
	o.datatype = 'port';
	o.depends({'type': 'direct', '!reverse': true});
	o.rmempty = false;

	o = s.option(form.Value, 'username', _('Username'));
	o.depends('type', 'http');
	o.depends('type', 'socks');
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.Value, 'password', _('Password'));
	o.password = true;
	o.depends('type', 'anytls');
	o.depends('type', 'http');
	o.depends('type', 'hysteria2');
	o.depends('type', 'shadowsocks');
	o.depends('type', 'ssh');
	o.depends('type', 'trojan');
	o.depends('type', 'tuic');
	o.depends({'type': 'shadowtls', 'shadowtls_version': '2'});
	o.depends({'type': 'shadowtls', 'shadowtls_version': '3'});
	o.depends({'type': 'socks', 'socks_version': '5'});
	o.validate = function(section_id, value) {
		if (section_id) {
			let type = this.section.formvalue(section_id, 'type');
			let required_type = [ 'anytls', 'shadowsocks', 'shadowtls', 'trojan' ];

			if (required_type.includes(type)) {
				if (type === 'shadowsocks') {
					let encmode = this.section.formvalue(section_id, 'shadowsocks_encrypt_method');
					if (encmode === 'none')
						return true;
				}
				if (!value)
					return _('Expecting: %s').format(_('non-empty value'));
			}
		}

		return true;
	}
	o.modalonly = true;

	/* AnyTLS config start */
	o = s.option(form.Value, 'anytls_idle_session_check_interval', _('Idle session check interval'),
		_('Interval checking for idle sessions, in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends('type', 'anytls');
	o.modalonly = true;

	o = s.option(form.Value, 'anytls_idle_session_timeout', _('Idle session check timeout'),
		_('In the check, close sessions that have been idle for longer than this, in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '120';
	o.depends('type', 'anytls');
	o.modalonly = true;

	o = s.option(form.Value, 'anytls_min_idle_session', _('Minimum idle sessions'),
		_('In the check, at least the first <code>n</code> idle sessions are kept open.'));
	o.datatype = 'uinteger';
	o.placeholder = '0';
	o.depends('type', 'anytls');
	o.modalonly = true;
	/* AnyTLS config end */

	/* Hysteria (2) config start */
	o = s.option(form.DynamicList, 'hysteria_hopping_port', _('Hopping port'));
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = hp.validatePortRange;
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_hop_interval', _('Hop interval'),
		_('Port hopping interval in seconds.'));
	o.datatype = 'and(uinteger,min(5))';
	o.placeholder = '30';
	o.depends({'type': 'hysteria', 'hysteria_hopping_port': /[\s\S]/});
	o.depends({'type': 'hysteria2', 'hysteria_hopping_port': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_hop_interval_max', _('Maximum hop interval'),
		_('Maximum port hopping interval in seconds. The actual interval is randomly chosen between the hop interval (30 seconds by default) and this value. Leave empty to use a fixed interval.'));
	o.datatype = 'and(uinteger,min(5))';
	o.depends({'type': 'hysteria2', 'hysteria_hopping_port': /[\s\S]/});
	o.validate = function(section_id, value) {
		if (!value)
			return true;

		const interval = this.section.formvalue(section_id, 'hysteria_hop_interval') || '30';
		if (Number(value) < Number(interval))
			return _('Must be greater than or equal to the hop interval.');

		return true;
	};
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_network', _('Network'));
	o.value('', _('TCP and UDP'));
	o.value('udp');
	o.value('tcp');
	o.default = '';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_auth_type', _('Authentication type'));
	o.value('', _('Disable'));
	o.value('base64', _('Base64'));
	o.value('string', _('String'));
	o.depends('type', 'hysteria');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_auth_payload', _('Authentication payload'));
	o.password = true
	o.depends({'type': 'hysteria', 'hysteria_auth_type': /[\s\S]/});
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_obfs_type', _('Obfuscate type'));
	o.value('', _('Disable'));
	o.value('salamander', _('Salamander'));
	o.value('gecko', _('Gecko'));
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_obfs_password', _('Obfuscate password'));
	o.password = true;
	o.depends('type', 'hysteria');
	o.depends({'type': 'hysteria2', 'hysteria_obfs_type': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_down_mbps', _('Max download speed'),
		_('Max download speed in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = function(section_id, value) {
		if (section_id && this.section.formvalue(section_id, 'type') === 'hysteria' && !value)
			return _('Expecting: %s').format(_('non-empty value'));

		return true;
	}
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_up_mbps', _('Max upload speed'),
		_('Max upload speed in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = function(section_id, value) {
		if (section_id && this.section.formvalue(section_id, 'type') === 'hysteria' && !value)
			return _('Expecting: %s').format(_('non-empty value'));

		return true;
	}
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_stream_receive_window', _('QUIC stream receive window'),
		_('The QUIC stream-level flow control window for receiving data.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_connection_receive_window', _('QUIC connection receive window'),
		_('The QUIC connection-level flow control window for receiving data.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Flag, 'hysteria_disable_path_mtu_discovery', _('Disable path MTU discovery'),
		_('Disables Path MTU Discovery (RFC 8899). Packets will then be at most 1252 (IPv4) / 1232 (IPv6) bytes in size.'));
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Flag, 'hysteria_disable_chrome_parrot', _('Disable Chrome QUIC fingerprint imitation'),
		_('Disable Chrome QUIC handshake fingerprint imitation for compatibility with servers using Ed25519 certificates.'));
	o.depends('type', 'hysteria2');
	o.modalonly = true;
	/* Hysteria (2) config end */

	/* Shadowsocks config start */
	o = s.option(form.ListValue, 'shadowsocks_encrypt_method', _('Encrypt method'));
	for (let i of hp.shadowsocks_encrypt_methods)
		o.value(i);
	/* Stream ciphers */
	o.value('aes-128-ctr');
	o.value('aes-192-ctr');
	o.value('aes-256-ctr');
	o.value('aes-128-cfb');
	o.value('aes-192-cfb');
	o.value('aes-256-cfb');
	o.value('chacha20');
	o.value('chacha20-ietf');
	o.value('rc4-md5');
	o.default = 'aes-128-gcm';
	o.depends('type', 'shadowsocks');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'shadowsocks_plugin', _('Plugin'));
	o.value('', _('None'));
	o.value('obfs-local');
	o.value('v2ray-plugin');
	o.depends('type', 'shadowsocks');
	o.modalonly = true;

	o = s.option(form.Value, 'shadowsocks_plugin_opts', _('Plugin opts'));
	o.depends('shadowsocks_plugin', 'obfs-local');
	o.depends('shadowsocks_plugin', 'v2ray-plugin');
	o.modalonly = true;
	/* Shadowsocks config end */

	/* ShadowTLS config */
	o = s.option(form.ListValue, 'shadowtls_version', _('ShadowTLS version'));
	o.value('1', _('v1'));
	o.value('2', _('v2'));
	o.value('3', _('v3'));
	o.default = '1';
	o.depends('type', 'shadowtls');
	o.rmempty = false;
	o.modalonly = true;

	/* SOCKS config */
	o = s.option(form.ListValue, 'socks_version', _('SOCKS version'));
	o.value('4', _('SOCKS4'));
	o.value('4a', _('SOCKS4A'));
	o.value('5', _('SOCKS5'));
	o.default = '5';
	o.depends('type', 'socks');
	o.rmempty = false;
	o.modalonly = true;

	/* SSH config start */
	o = s.option(form.Value, 'ssh_client_version', _('Client version'),
		_('Random version will be used if empty.'));
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_host_key', _('Host key'),
		_('Accept any if empty.'));
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_host_key_algo', _('Host key algorithms'))
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_priv_key', _('Private key'));
	o.password = true;
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.Value, 'ssh_priv_key_pp', _('Private key passphrase'));
	o.password = true;
	o.depends('type', 'ssh');
	o.modalonly = true;
	/* SSH config end */

	/* TUIC config start */
	o = s.option(form.Value, 'uuid', _('UUID'));
	o.password = true;
	o.depends('type', 'tuic');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.validate = hp.validateUUID;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tuic_congestion_control', _('Congestion control algorithm'),
		_('QUIC congestion control algorithm.'));
	o.value('cubic', _('CUBIC'));
	o.value('new_reno', _('New Reno'));
	o.value('bbr', _('BBR'));
	o.default = 'cubic';
	o.depends('type', 'tuic');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tuic_udp_relay_mode', _('UDP relay mode'),
		_('UDP packet relay mode.'));
	o.value('', _('Default'));
	o.value('native', _('Native'));
	o.value('quic', _('QUIC'));
	o.depends('type', 'tuic');
	o.modalonly = true;

	o = s.option(form.Flag, 'tuic_udp_over_stream', _('UDP over stream'),
		_('This is the TUIC port of the UDP over TCP protocol, designed to provide a QUIC stream based UDP relay mode that TUIC does not provide.'));
	o.depends({'type': 'tuic','tuic_udp_relay_mode': ''});
	o.modalonly = true;

	o = s.option(form.Flag, 'tuic_enable_zero_rtt', _('Enable 0-RTT handshake'),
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
	/* TUIC config end */

	/* VMess / VLESS config start */
	o = s.option(form.ListValue, 'vless_flow', _('Flow'));
	o.value('', _('None'));
	o.value('xtls-rprx-vision');
	o.depends('type', 'vless');
	o.modalonly = true;

	o = s.option(form.Value, 'vmess_alterid', _('Alter ID'),
		_('Legacy protocol support (VMess MD5 Authentication) is provided for compatibility purposes only, use of alterId > 1 is not recommended.'));
	o.datatype = 'uinteger';
	o.depends('type', 'vmess');
	o.modalonly = true;

	o = s.option(form.ListValue, 'vmess_encrypt', _('Encrypt method'));
	o.value('auto');
	o.value('none');
	o.value('zero');
	o.value('aes-128-gcm');
	o.value('chacha20-poly1305');
	o.default = 'auto';
	o.depends('type', 'vmess');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Flag, 'vmess_global_padding', _('Global padding'),
		_('Protocol parameter. Will waste traffic randomly if enabled (enabled by default in v2ray and cannot be disabled).'));
	o.default = o.enabled;
	o.depends('type', 'vmess');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Flag, 'vmess_authenticated_length', _('Authenticated length'),
		_('Protocol parameter. Enable length block encryption.'));
	o.depends('type', 'vmess');
	o.modalonly = true;
	/* VMess config end */

	/* Transport config start */
	o = s.option(form.ListValue, 'transport', _('Transport'),
		_('No TCP transport, plain HTTP is merged into the HTTP transport.'));
	o.value('', _('None'));
	o.value('grpc', _('gRPC'));
	o.value('http', _('HTTP'));
	o.value('httpupgrade', _('HTTPUpgrade'));
	o.value('quic', _('QUIC'));
	o.value('ws', _('WebSocket'));
	o.depends('type', 'trojan');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.onchange = function(ev, section_id, value) {
		let desc = this.map.findElement('id', 'cbid.homeproxy.%s.transport'.format(section_id)).nextElementSibling;
		if (value === 'http')
			desc.innerHTML = _('TLS is not enforced. If TLS is not configured, plain HTTP 1.1 is used.');
		else if (value === 'quic')
			desc.innerHTML = _('No additional encryption support: It\'s basically duplicate encryption.');
		else
			desc.innerHTML = _('No TCP transport, plain HTTP is merged into the HTTP transport.');

		let tls = this.map.findElement('id', 'cbid.homeproxy.%s.tls'.format(section_id)).firstElementChild;
		if ((value === 'http' && tls.checked) || (value === 'grpc' && !features.with_grpc)) {
			this.map.findElement('id', 'cbid.homeproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('Specifies the period of time (in seconds) after which a health check will be performed using a ping frame if no frames have been received on the connection.<br/>' +
					'Please note that a ping response is considered a received frame, so if there is no other traffic on the connection, the health check will be executed every interval.');

			this.map.findElement('id', 'cbid.homeproxy.%s.http_ping_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('Specifies the timeout duration (in seconds) after sending a PING frame, within which a response must be received.<br/>' +
					'If a response to the PING frame is not received within the specified timeout duration, the connection will be closed.');
		} else if (value === 'grpc' && features.with_grpc) {
			this.map.findElement('id', 'cbid.homeproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('If the transport doesn\'t see any activity after a duration of this time (in seconds), it pings the client to check if the connection is still active.');

			this.map.findElement('id', 'cbid.homeproxy.%s.http_ping_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('The timeout (in seconds) that after performing a keepalive check, the client will wait for activity. If no activity is detected, the connection will be closed.');
		}
	}
	o.modalonly = true;

	/* gRPC config start */
	o = s.option(form.Value, 'grpc_servicename', _('gRPC service name'));
	o.depends('transport', 'grpc');
	o.modalonly = true;

	if (features.with_grpc) {
		o = s.option(form.Flag, 'grpc_permit_without_stream', _('gRPC permit without stream'),
			_('If enabled, the client transport sends keepalive pings even with no active connections.'));
		o.depends('transport', 'grpc');
		o.modalonly = true;
	}
	/* gRPC config end */

	/* HTTP(Upgrade) config start */
	o = s.option(form.DynamicList, 'http_host', _('Host'));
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

	o = s.option(form.Value, 'http_method', _('Method'));
	o.value('GET', _('GET'));
	o.value('PUT', _('PUT'));
	o.depends('transport', 'http');
	o.modalonly = true;

	o = s.option(form.Value, 'http_idle_timeout', _('Idle timeout'),
		_('Specifies the period of time (in seconds) after which a health check will be performed using a ping frame if no frames have been received on the connection.<br/>' +
			'Please note that a ping response is considered a received frame, so if there is no other traffic on the connection, the health check will be executed every interval.'));
	o.datatype = 'uinteger';
	o.depends('transport', 'grpc');
	o.depends({'transport': 'http', 'tls': '1'});
	o.modalonly = true;

	o = s.option(form.Value, 'http_ping_timeout', _('Ping timeout'),
		_('Specifies the timeout duration (in seconds) after sending a PING frame, within which a response must be received.<br/>' +
			'If a response to the PING frame is not received within the specified timeout duration, the connection will be closed.'));
	o.datatype = 'uinteger';
	o.depends('transport', 'grpc');
	o.depends({'transport': 'http', 'tls': '1'});
	o.modalonly = true;
	/* HTTP config end */

	/* WebSocket config start */
	o = s.option(form.Value, 'ws_host', _('Host'));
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

	o = s.option(form.Value, 'websocket_early_data_header', _('Early data header name'));
	o.value('Sec-WebSocket-Protocol');
	o.depends('transport', 'ws');
	o.modalonly = true;
	/* WebSocket config end */

	o = s.option(form.ListValue, 'packet_encoding', _('Packet encoding'));
	o.value('none', _('None'));
	o.value('packetaddr', _('packet addr (v2ray-core v5+)'));
	o.value('xudp', _('XUDP (Xray-core)'));
	o.rmempty = false;
	o.cfgvalue = function(section_id) {
		const value = uci.get('homeproxy', section_id, 'packet_encoding');
		return value == null ? (uci.get('homeproxy', section_id, 'type') === 'vless' ? 'xudp' : 'none') : (value || 'none');
	};
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.modalonly = true;
	/* Transport config end */

	/* Wireguard config start */
	o = s.option(form.DynamicList, 'wireguard_local_address', _('Local address'),
		_('List of IP (v4 or v6) addresses prefixes to be assigned to the interface.'));
	o.datatype = 'cidr';
	o.depends('type', 'wireguard');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_private_key', _('Private key'),
		_('WireGuard requires base64-encoded private keys.'));
	o.password = true;
	o.depends('type', 'wireguard');
	o.validate = L.bind(hp.validateBase64Key, this, 44);
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_peer_public_key', _('Peer public key'),
		_('WireGuard peer public key.'));
	o.depends('type', 'wireguard');
	o.validate = L.bind(hp.validateBase64Key, this, 44);
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_pre_shared_key', _('Pre-shared key'),
		_('WireGuard pre-shared key.'));
	o.password = true;
	o.depends('type', 'wireguard');
	o.validate = L.bind(hp.validateBase64Key, this, 44);
	o.modalonly = true;

	o = s.option(form.DynamicList, 'wireguard_reserved', _('Reserved field bytes'));
	o.datatype = 'integer';
	o.depends('type', 'wireguard');
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_mtu', _('MTU'));
	o.datatype = 'range(0,9000)';
	o.placeholder = '1408';
	o.depends('type', 'wireguard');
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_persistent_keepalive_interval', _('Persistent keepalive interval'),
		_('In seconds. Disabled by default.'));
	o.datatype = 'uinteger';
	o.depends('type', 'wireguard');
	o.modalonly = true;
	/* Wireguard config end */

	/* Mux config start */
	o = s.option(form.Flag, 'multiplex', _('Multiplex'));
	o.depends('type', 'shadowsocks');
	o.depends('type', 'trojan');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.modalonly = true;

	o = s.option(form.ListValue, 'multiplex_protocol', _('Protocol'),
		_('Multiplex protocol.'));
	o.value('h2mux');
	o.value('smux');
	o.value('yamux');
	o.default = 'h2mux';
	o.depends('multiplex', '1');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_max_connections', _('Maximum connections'));
	o.datatype = 'uinteger';
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_min_streams', _('Minimum streams'),
		_('Minimum multiplexed streams in a connection before opening a new connection.'));
	o.datatype = 'uinteger';
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_max_streams', _('Maximum streams'),
		_('Maximum multiplexed streams in a connection before opening a new connection.<br/>' +
			'Conflict with <code>%s</code> and <code>%s</code>.').format(
				_('Maximum connections'), _('Minimum streams')));
	o.datatype = 'uinteger';
	o.depends({'multiplex': '1', 'multiplex_max_connections': '', 'multiplex_min_streams': ''});
	o.modalonly = true;

	o = s.option(form.Flag, 'multiplex_padding', _('Enable padding'));
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Flag, 'multiplex_brutal', _('Enable TCP Brutal'),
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
	/* Mux config end */

	/* TLS config start */
	o = s.option(form.Flag, 'tls', _('TLS'));
	o.depends('type', 'anytls');
	o.depends('type', 'http');
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.depends('type', 'shadowtls');
	o.depends('type', 'trojan');
	o.depends('type', 'tuic');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.validate = function(section_id, _value) {
		if (section_id) {
			let type = this.map.lookupOption('type', section_id)[0].formvalue(section_id);
			const quic = ['trojan', 'vless', 'vmess'].includes(type) &&
				this.section.formvalue(section_id, 'transport') === 'quic';
			let tls = this.map.findElement('id', 'cbid.homeproxy.%s.tls'.format(section_id)).firstElementChild;

			if (['anytls', 'hysteria', 'hysteria2', 'shadowtls', 'tuic'].includes(type) || quic) {
				tls.checked = true;
				tls.disabled = true;
			} else {
				tls.disabled = null;
			}
		}

		return true;
	}
	o.modalonly = true;

	o = s.option(form.Value, 'tls_sni', _('TLS SNI'),
		_('Used to verify the hostname on the returned certificates unless insecure is given.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'tls_alpn', _('TLS ALPN'),
		_('List of supported application level protocols, in order of preference.'));
	o.renderWidget = function(section_id, option_index, cfgvalue) {
		// Keep the original saved value for comparison so native Save stores a list.
		if (typeof cfgvalue === 'string' && uci.get('homeproxy', section_id, 'type') === 'hysteria')
			cfgvalue = splitHysteriaALPN(cfgvalue);
		return form.DynamicList.prototype.renderWidget.call(this, section_id, option_index, cfgvalue);
	};
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_insecure', _('Allow insecure'),
		_('Allow insecure connection at TLS client.') +
		'<br/>' +
		_('This is <strong>DANGEROUS</strong>, your traffic is almost like <strong>PLAIN TEXT</strong>! Use at your own risk!'));
	o.depends('tls', '1');
	o.onchange = allowInsecureConfirm;
	o.modalonly = true;

	hp.buildTLSVersionOptions(s);

	o = s.option(form.Flag, 'tls_self_sign', _('Append self-signed certificate'),
		_('If you have the root certificate, use this option instead of allowing insecure.'));
	o.depends('tls_insecure', '0');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_cert_path', _('Certificate path'),
		_('The path to the server certificate, in PEM format.'));
	o.value('/etc/homeproxy/certs/client_ca.pem');
	o.depends('tls_self_sign', '1');
	o.validate = hp.validateCertificatePath;
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Button, '_upload_cert', _('Upload certificate'),
		_('<strong>Save your configuration before uploading files!</strong>'));
	o.inputstyle = 'action';
	o.inputtitle = _('Upload...');
	o.depends({'tls_self_sign': '1', 'tls_cert_path': '/etc/homeproxy/certs/client_ca.pem'});
	o.onclick = L.bind(hp.uploadCertificate, this, _('certificate'), 'client_ca');
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_ech', _('Enable ECH'),
		_('ECH (Encrypted Client Hello) is a TLS extension that allows a client to encrypt the first part of its ClientHello message.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_ech_config_path', _('ECH config path'),
		_('The path to the ECH config, in PEM format. If empty, load from DNS will be attempted.'));
	o.value('/etc/homeproxy/certs/client_ech_conf.pem');
	o.depends('tls_ech', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_ech_query_server_name', _('ECH query domain'),
		_('Domain used to query ECH records. The TLS server name is used when empty.'));
	o.datatype = 'hostname';
	o.depends('tls_ech', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_ech_query_server', _('ECH DNS server'),
		_('DNS server used only to obtain ECH records. Supports https:// and udp:// URLs.'));
	o.depends('tls_ech', '1');
	o.modalonly = true;
	o.validate = function(_section_id, value) {
		if (!value)
			return true;
		try {
			const url = new URL(value);
			return (['https:', 'udp:'].includes(url.protocol) && url.hostname &&
				!url.username && !url.password && !url.hash) || _('Invalid ECH DNS query settings.');
		} catch (e) {
			return _('Invalid ECH DNS query settings.');
		}
	};

	o = s.option(form.Button, '_upload_ech_config', _('Upload ECH config'),
		_('<strong>Save your configuration before uploading files!</strong>'));
	o.inputstyle = 'action';
	o.inputtitle = _('Upload...');
	o.depends({'tls_ech': '1', 'tls_ech_config_path': '/etc/homeproxy/certs/client_ech_conf.pem'});
	o.onclick = L.bind(hp.uploadCertificate, this, _('ECH config'), 'client_ech_conf');
	o.modalonly = true;

	if (features.with_utls) {
		o = s.option(form.ListValue, 'tls_utls', _('uTLS fingerprint'),
			_('uTLS is a fork of "crypto/tls", which provides ClientHello fingerprinting resistance.'));
		o.value('', _('Disable'));
		o.value('360');
		o.value('android');
		o.value('chrome');
		o.value('edge');
		o.value('firefox');
		o.value('ios');
		o.value('qq');
		o.value('random');
		o.value('randomized');
		o.value('safari');
		o.depends({'tls': '1', 'type': /^((?!hysteria2?|tuic$).)+$/});
		o.validate = function(section_id, value) {
			if (section_id) {
				const type = this.section.formvalue(section_id, 'type');
				const reality = ['anytls', 'vless'].includes(type) &&
					this.section.formvalue(section_id, 'tls_reality') === '1';
				if (reality && !value)
					return _('Expecting: %s').format(_('non-empty value'));

				const vless_flow = type === 'vless' && this.section.formvalue(section_id, 'vless_flow');
				if ((reality || vless_flow) && ['360', 'android'].includes(value))
					return _('Unsupported fingerprint!');
			}

			return true;
		}
		o.modalonly = true;

		o = s.option(form.Flag, 'tls_reality', _('REALITY'));
		o.depends({'tls': '1', 'type': 'anytls'});
		o.depends({'tls': '1', 'type': 'vless'});
		o.modalonly = true;

		o = s.option(form.Value, 'tls_reality_public_key', _('REALITY public key'));
		o.password = true;
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.option(form.Value, 'tls_reality_short_id', _('REALITY short ID'));
		o.password = true;
		o.depends('tls_reality', '1');
		o.modalonly = true;
	}
	/* TLS config end */

	/* Extra settings start */
	o = s.option(form.Flag, 'tcp_fast_open', _('TCP fast open'));
	o.depends({'type': 'anytls', '!reverse': true});
	o.modalonly = true;

	o = s.option(form.Flag, 'tcp_multi_path', _('TCP multi-path'));
	o.modalonly = true;

	o = s.option(form.Flag, 'udp_fragment', _('UDP fragment'),
		_('Enable UDP fragmentation.'));
	o.modalonly = true;

	o = s.option(form.Flag, 'udp_over_tcp', _('UDP over TCP'),
		_('Enable the SUoT protocol, requires server support. Conflict with multiplex.'));
	o.depends('type', 'socks');
	o.depends({'type': 'shadowsocks', 'multiplex': '0'});
	o.modalonly = true;

	o = s.option(form.ListValue, 'udp_over_tcp_version', _('SUoT version'));
	o.value('1', _('v1'));
	o.value('2', _('v2'));
	o.default = '2';
	o.depends('udp_over_tcp', '1');
	o.modalonly = true;
	/* Extra settings end */

	hp.configureEditor(s);
	return s;
}

return view.extend({
	load() {
		return Promise.all([
			uci.load('homeproxy').then(() => 'homeproxy'), // LuCI returns only newly loaded packages.
			hp.getBuiltinFeatures()
		]);
	},

	render(data) {
		let m, s, o, ss;
		let features = data[1] || {};
		let node_latency_row_state = createNodeLatencyRowStateModel();
		let removalUncertain = false;
		let draftRevision = 0, renderedRevision = 0;
		let importPending = false;
		const markDraft = () => { draftRevision++; };
		const hasUciDraft = (config) => Object.entries(uci.state.reorder).some(([name, pending]) =>
			(!config || name === config) && pending) || ['creates', 'changes', 'deletes'].some(key =>
				Object.entries(uci.state[key]).some(([name, sections]) => (!config || name === config) && Object.keys(sections).length));
		const removalUnknownMessage = _('Unable to verify node removal. Reload the page before retrying.');

		this.node_latency_row_state = node_latency_row_state;

		let nodeSource;
		function nodeSources() {
			const groups = hp.getSubscriptionGroups(data[0]);
			if (nodeSource == null || (nodeSource && !groups.some(info => info.hash === nodeSource))) {
				const populated = new Set(uci.sections(data[0], 'node').map(node => node.grouphash));
				nodeSource = groups.find(info => populated.has(info.hash))?.hash || '';
			}
			return groups;
		}

		m = new form.Map('homeproxy', _('Edit Nodes'));
		const renderMap = m.renderContents;
		m.renderContents = function() {
			return renderMap.call(this).then(el => {
				renderedRevision = draftRevision;
				return el;
			});
		};
		const saveMap = m.save;
		m.save = function(cb, silent) {
			if (removalUncertain) return Promise.reject(new Error(removalUnknownMessage));
			if (importPending) return Promise.reject(new Error(_('Import in progress.')));
			markDraft();
			return saveMap.call(this, () => Promise.resolve(
				typeof cb === 'function' ? cb() : null
			).then(() => hp.reconcileUrltestNodes(data[0])), silent);
		};
		hp.protectSettings(m, data[1]);

		s = m.section(form.NamedSection, 'subscription', 'homeproxy');

		/* Node settings start */
		/* User nodes start */
		s.tab('node', _('Nodes'));
		o = s.taboption('node', form.SectionValue, '_node', form.GridSection, 'node');
		ss = renderNodeSettings(o.subsection, data, features, node_latency_row_state);
		ss.addremove = true;
		const nodeSection = ss;
		const renderEditor = ss.renderMoreOptionsModal;
		ss.renderMoreOptionsModal = function() {
			markDraft();
			return renderEditor.apply(this, arguments);
		};
		const renderNodeContents = ss.renderContents;
		ss.renderContents = function() {
			const groups = nodeSources();
			const el = renderNodeContents.apply(this, arguments);
			const select = E('select', { 'class': 'cbi-input-select',
				'change': () => { nodeSource = select.value; updateSource(); }
			}, [ E('option', { 'value': '' }, [ _('Manual nodes') ]),
				...groups.map(info => E('option', { 'value': info.hash }, [ info.title ])) ]);
			select.value = nodeSource;
			const empty = el.querySelector('tr.placeholder') || E('tr', { 'class': 'tr placeholder' }, [
				E('td', { 'class': 'td', 'colspan': '99' }, [ this.renderSectionPlaceholder() ])
			]);
			empty.classList.remove('cbi-section-table-row');
			if (!empty.parentNode)
				el.querySelector('tbody').appendChild(empty);
			function updateSource() {
				let hasVisibleRows = false;
				for (const row of el.querySelectorAll('tr[data-sid]')) {
					const visible = (uci.get(data[0], row.dataset.sid, 'grouphash') || '') === nodeSource;
					row.style.display = visible ? '' : 'none';
					hasVisibleRows ||= visible;
				}
				empty.style.display = hasVisibleRows ? 'none' : '';
				const create = el.querySelector('.cbi-section-create');
				if (create)
					create.style.display = nodeSource ? 'none' : '';
			}
			el.prepend(E('label', { 'class': 'hp-node-source', 'style': 'display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:16px' }, [
				E('span', {}, [ _('Source') ]), select
			]));
			updateSource();
			return el;
		};
		ss.renderRowActions = function(section_id) {
			const addremove = this.addremove;
			this.addremove = !uci.get(data[0], section_id, 'grouphash');
			try {
				return form.GridSection.prototype.renderRowActions.apply(this, arguments);
			} finally {
				this.addremove = addremove;
			}
		};
		/* Import subscription links start */
		/* Thanks to luci-app-shadowsocks-libev */
		let savedImport, importError;
		ss.handleLinkImport = function() {
			if (this.map.readonly || nodeSource || importPending || subscriptionActionPending)
				return;
			const textarea = new ui.Textarea();
			const input = textarea.render();
			const message = E('p', { role: 'alert', class: 'alert-message error' });
			const cancel = E('button', { class: 'btn', click: ui.hideModal }, [ _('Cancel') ]);
			const inputField = input.querySelector('textarea');
			function error(text) {
				message.textContent = text;
				message.style.display = text ? '' : 'none';
			}
			error(importError || '');
			inputField.disabled = Boolean(savedImport || importError);
			ui.showModal(_('Import share links'), [
				E('p', getShareLinkDescription(features)),
				input, message,
				E('div', { class: 'right' }, [
					cancel,
					'',
					E('button', {
						class: 'btn cbi-button-action',
						click: ui.createHandlerFn(this, async ev => {
							if (importPending || subscriptionActionPending || this.map.readonly || (importError && !savedImport))
								return;
							const button = ev.currentTarget;
							const dirty = () => draftRevision !== renderedRevision || hasUciDraft();
							const draftMessage = _('Save or discard your edits before importing share links.');
							const refreshDraftMessage = _('Save or discard your edits before refreshing the node list.');
							const root = this.map.root;
							if (!root.isConnected) return;
							const locked = [root, root.closest('#view')?.querySelector('.cbi-page-actions')]
								.filter(el => el && !el.hasAttribute('inert'));
							function lock() {
								importPending = cancel.disabled = true;
								locked.forEach(el => el.setAttribute('inert', ''));
							}
							error('');
							try {
								if (!savedImport) {
									const text = textarea.getValue().trim();
									if (!text)
										return ui.hideModal();
									const links = new Set(text.split('\n').map(line => line.trim()).filter(Boolean));
									const configs = [], errors = new Set();
									for (const link of links) {
										try {
											const config = parseShareLink(link, features);
											if (config) configs.push(config);
										} catch (e) {
											if (e.message) errors.add(e.message);
										}
									}
									const details = errors.size ? ' ' + [...errors].join(' ') : '';
									if (!configs.length)
										return error(_('No valid share link found.') + details);
									if (dirty()) return error(draftMessage);
									const allowInsecure = uci.get(data[0], 'subscription', 'allow_insecure');
									const packetEncoding = uci.get(data[0], 'subscription', 'packet_encoding');
									const imported = [];
									lock();
									try {
										for (const config of configs) {
											if (config.tls === '1' && allowInsecure === '1')
												config.tls_insecure = '1';
											if (config.type === 'vless' || config.type === 'vmess')
												config.packet_encoding = packetEncoding;
											const sid = uci.add(data[0], 'node');
											imported.push(sid);
											for (const key of Object.keys(config))
												uci.set(data[0], sid, key, config[key]);
										}
										await uci.save();
									} catch (err) {
										// The native batch may have partially saved; never replay it.
										for (const sid of imported)
											uci.remove(data[0], sid);
										inputField.disabled = true;
										button.style.display = 'none';
										importError = _('Import could not be confirmed. Reload the page and check the node list before importing again: %s.').format(err);
										return error(importError);
									}
									savedImport = _('Successfully imported %s nodes of total %s.').format(imported.length, links.size) + details;
									inputField.disabled = true;
									button.textContent = _('Retry');
								}
								if (!root.isConnected) return;
								if (dirty()) return error(refreshDraftMessage);
								if (!importPending) lock();
								await this.map.load();
								if (!root.isConnected) return;
								if (dirty()) return error(refreshDraftMessage);
								await this.map.reset();
								const result = savedImport;
								savedImport = importError = null;
								if (message.isConnected) {
									ui.hideModal();
									ui.addNotification(null, E('p', result));
								}
							} catch (err) {
								if (savedImport)
									importError = _('Nodes saved, but unable to refresh the node list: %s.').format(err);
								error(importError || _('Unknown error: %s.').format(err));
							} finally {
								if (importPending) {
									importPending = cancel.disabled = false;
									locked.forEach(el => el.removeAttribute('inert'));
								}
							}
						}),
						style: importError && !savedImport ? 'display:none' : null
				}, [ savedImport ? _('Retry') : _('Import') ])
				])
			], 'hp-node-modal')
		}
		ss.renderSectionAdd = function(/* ... */) {
			let el = form.GridSection.prototype.renderSectionAdd.apply(this, arguments),
				nameEl = el.querySelector('.cbi-section-create-name');

			ui.addValidator(nameEl, 'uciname', true, (v) => {
				let button = el.querySelector('.cbi-section-create > .cbi-button-add');
				let uciconfig = this.uciconfig || this.map.config;

				if (!v) {
					button.disabled = true;
					return true;
				} else if (['nil', 'urltest'].includes(v) || uci.get(uciconfig, v)) {
					button.disabled = true;
					return _('Expecting: %s').format(_('unique UCI identifier'));
				} else {
					button.disabled = null;
					return true;
				}
			}, 'blur', 'keyup');

			el.appendChild(E('button', {
				'class': 'cbi-button cbi-button-add',
				'title': _('Import share links'),
				'disabled': this.map.readonly || null,
				'click': ui.createHandlerFn(this, 'handleLinkImport')
			}, [ _('Import share links') ]));

			return el;
		}
		/* Import subscription links end */
		/* User nodes end */

		/* Node settings end */

		/* Subscriptions settings start */
		s.tab('subscription', _('Subscriptions'));

		o = s.taboption('subscription', form.Flag, 'auto_update', _('Auto update'),
			_('Auto update subscriptions and resources.'));
		o.rmempty = false;

		o = s.taboption('subscription', form.Value, 'auto_update_time', _('Cron expression'),
			'<span class="hp-cron-fields">' +
			[ _('Minute'), _('Hour'), _('Day'), _('Month'), _('Weekday') ].map((label, index) =>
				'<span>%h %s</span>'.format(label, [ '0–59', '0–23', '1–31', '1–12', '0–6' ][index])).join('') + '</span>' +
			'<a target="_blank" rel="noreferrer noopener" href="https://www.toolbox365.cn/tools/cron/">' +
			_('Cron expression online generator') + '</a>');
		o.default = '0 */6 * * *';
		o.placeholder = '0 */6 * * *';
		o.rmempty = false;
		o.validate = validateCronExpression;
		o.formvalue = function(section_id) {
			// The init script accepts only ASCII spaces between fields.
			return normalizeCronExpression(form.Value.prototype.formvalue.call(this, section_id));
		};
		o.depends('auto_update', '1');
		o.retain = true;

		o = s.taboption('subscription', form.Flag, 'update_via_proxy', _('Update via proxy'),
			_('Update resources and subscriptions via proxy.'));
		o.rmempty = false;

		o = s.taboption('subscription', subscriptions.URLList, 'subscription_url', _('Subscription URLs'),
			_('Supports share-link subscriptions, Shadowsocks SIP008, and common Mihomo YAML proxy entries. Full YAML features such as anchors and multiline scalars are not supported.'));
		const subscriptionURLs = o;
		o.validate = function(section_id, value) {
			if (section_id && value) {
				try {
					// The updater fetches the original bytes, not URL's normalized href.
					const raw = value.split('#', 1)[0];
					if (/[\x00-\x20\x7f]/.test(raw) || !new URL(raw).hostname)
						return _('Expecting: %s').format(_('valid URL'));
				}
				catch(e) {
					return _('Expecting: %s').format(_('valid URL'));
				}
			}

			return true;
		}

		o = s.taboption('subscription', form.ListValue, 'filter_nodes', _('Filter nodes'),
			_('Drop/keep specific nodes from subscriptions.'));
		o.value('disabled', _('Disable'));
		o.value('blacklist', _('Blacklist mode'));
		o.value('whitelist', _('Whitelist mode'));
		o.default = 'disabled';
		o.rmempty = false;

		o = s.taboption('subscription', form.DynamicList, 'filter_keywords', _('Filter keywords'),
			_('Drop/keep nodes that contain the specific keywords. <a target="_blank" href="https://www.toolbox365.cn/tools/regex/">Regex</a> is supported.'));
		o.depends({'filter_nodes': 'disabled', '!reverse': true});
		o.retain = true;
		o.rmempty = false;

		o = s.taboption('subscription', form.Value, 'user_agent', _('User-Agent'));
		o.default = 'homeproxy';
		o.placeholder = 'homeproxy';
		o.rmempty = false;

		o = s.taboption('subscription', form.Flag, 'allow_insecure', _('Allow insecure'),
			_('Allow insecure connection by default when adding nodes from subscriptions.') +
			'<br/>' +
			_('This is <strong>DANGEROUS</strong>, your traffic is almost like <strong>PLAIN TEXT</strong>! Use at your own risk!'));
		o.rmempty = false;
		o.onchange = allowInsecureConfirm;

		o = s.taboption('subscription', form.ListValue, 'packet_encoding', _('Default packet encoding'));
		o.value('none', _('None'));
		o.value('packetaddr', _('packet addr (v2ray-core v5+)'));
		o.value('xudp', _('XUDP (Xray-core)'));
		o.default = 'xudp';
		o.rmempty = false;
		o.cfgvalue = function(section_id) {
		const value = uci.get('homeproxy', section_id, 'packet_encoding');
		return value == null ? 'xudp' : (value || 'none');
	};

		let subscriptionActionPending = false;
		let subscriptionResult = '', subscriptionResultKind = '';
		function renderSubscriptionResult() {
			return E('span', {
				'class': 'hp-subscription-result', 'role': 'status', 'aria-live': 'polite',
				'style': 'overflow-wrap:anywhere;' + (subscriptionResultKind === 'success' ? 'color:var(--success-color,#008a00)' :
					subscriptionResultKind === 'error' ? 'color:var(--error-color,#c62828)' : '')
			}, [ subscriptionResult ]);
		}
		function setSubscriptionResult(text, kind = '') {
			if (subscriptionResult === text && subscriptionResultKind === kind) return;
			subscriptionResult = text;
			subscriptionResultKind = kind;
			const old = m.root?.querySelector('.hp-subscription-result');
			if (old?.isConnected)
				old.replaceWith(renderSubscriptionResult());
		}
		o = s.taboption('subscription', form.Button, '_update_subscriptions', _('Update nodes from subscriptions'),
			_('Save and apply current settings before updating subscriptions.'));
		const updateSubscriptions = o;
		o.inputstyle = 'apply';
		o.inputtitle = function(section_id) {
			const urls = subscriptionURLs.formvalue(section_id) ??
				uci.get(data[0], section_id, 'subscription_url') ?? [];
			const count = L.toArray(urls).filter(Boolean).length;
			this.readonly = !!this.map.readonly || subscriptionActionPending || count === 0;
			const emptyHint = _('Add a subscription URL first.');
			if (!subscriptionActionPending && (!subscriptionResult || subscriptionResult === emptyHint))
				setSubscriptionResult(count ? '' : emptyHint);
			return subscriptionActionPending ? _('Updating subscriptions…') :
				(count ? _('Save and update subscriptions') : _('No subscription available'));
		};
		subscriptionURLs.onchange = function(ev, section_id) {
			for (const option of [ updateSubscriptions, removeSubscriptions ]) {
				// URL edits do not change the rendered node inventory.
				const title = option.inputtitle(section_id, renderedSubscriptionCount);
				const hidden = this.map.findElement('id', option.cbid(section_id));
				const button = hidden?.previousElementSibling?.querySelector('button');
				if (button?.isConnected) {
					if (button.textContent !== title) button.textContent = title;
					button.disabled = !!(this.map.readonly || option.readonly);
				}
			}
		};
		o.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = form.Button.prototype.renderWidget.call(this, section_id, option_index, cfgvalue);
			const output = widget.querySelector('output');
			output.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:8px';
			output.appendChild(renderSubscriptionResult());
			return widget;
		};
		o.onclick = async function(ev, section_id) {
			if (subscriptionActionPending || this.map.readonly)
				return;
			if (!L.toArray(subscriptionURLs.formvalue(section_id) ??
				uci.get(data[0], section_id, 'subscription_url')).filter(Boolean).length) {
				setSubscriptionResult(_('Add a subscription URL first.'));
				return;
			}
			subscriptionActionPending = true;
			subscriptionURLs.onchange(null, section_id);
			setSubscriptionResult(_('Saving settings and updating subscriptions…'));
			let failure = _('Subscription task status is unavailable. The task may still be running; check the subscription log before retrying.');
			try {
				let res = await fs.exec('/etc/homeproxy/scripts/update_subscriptions.sh', ['--status']);
				if (res.code !== 0)
					throw new Error('task status unavailable');
				let task = JSON.parse(res.stdout || '{}');
				if (!['idle', 'done', 'running'].includes(task.state))
					throw new Error('invalid task status');
				if (task.state === 'running') {
					setSubscriptionResult(_('A subscription update is already running in the background. Check the subscription log before retrying.'));
					return;
				}
				failure = _('Unable to save subscription settings.');
				let savedRevision;
				// Native Map.save parses, writes, reloads, then replaces the widgets.
				// Keep this map and its Save/Apply/Reset controls inert until that redraw ends.
				const root = this.map.root;
				const locked = [root, root.parentElement?.querySelector('.cbi-page-actions')]
					.filter(el => el && !el.hasAttribute('inert'));
				locked.forEach(el => el.setAttribute('inert', ''));
				try {
					await this.map.save(() => { savedRevision = draftRevision; }, true);
				} finally {
					locked.forEach(el => el.removeAttribute('inert'));
				}
				failure = _('Unable to apply subscription settings.');
				// Map.save writes session deltas; the updater reads committed settings.
				const applied = await callSubscriptionApply(10, true);
				if (applied === 0) {
					await new Promise((resolve) => setTimeout(resolve, 1000));
					const confirmed = await uci.callConfirm();
					if (confirmed !== 0)
						throw new Error(_('exit code %d').format(confirmed));
				} else if (applied !== 5) {
					throw new Error(_('exit code %d').format(applied));
				}
				ui.changes.setIndicator(0);
				failure = _('Unable to update subscriptions. Check the subscription log.');
				res = await fs.exec('/etc/homeproxy/scripts/update_subscriptions.sh', ['--start']);
				if (res.code !== 0)
					throw new Error(res.stderr || _('exit code %d').format(res.code));
				task = JSON.parse(res.stdout || '{}');
				if (task.state === 'busy') {
					setSubscriptionResult(_('A subscription update is already running in the background. Check the subscription log before retrying.'));
					return;
				}
				const job = task.job;
				failure = _('Subscription task status is unavailable. The task may still be running; check the subscription log before retrying.');
				if (task.state !== 'started' || typeof job !== 'string' || !/^[a-f0-9]{32}$/.test(job))
					throw new Error('invalid subscription job');
				setSubscriptionResult(_('Updating subscriptions in the background. You can leave this page; check the subscription log for progress.'));
				do {
					if (!await waitSubscriptionTask(this.map))
						return; // Worker owns the lock and continues after navigation.
					res = await fs.exec('/etc/homeproxy/scripts/update_subscriptions.sh', ['--status', job]);
					if (res.code !== 0)
						throw new Error('task status unavailable');
					task = JSON.parse(res.stdout || '{}');
					if (task.job !== job)
						throw new Error('subscription job mismatch');
				} while (task.state === 'running');
				if (!this.map.root?.isConnected)
					return;
				if (task.state !== 'done' || !Number.isInteger(task.code) || task.code < 0 || task.code > 255)
					throw new Error('invalid subscription result');
				if (task.code === 2 || task.code === 5) {
					setSubscriptionResult(task.code === 2
						? _('A subscription update is already running in the background. Check the subscription log before retrying.')
						: _('The subscription update outcome is unknown. Check the subscription log and retained recovery files before retrying.'),
						task.code === 5 ? 'error' : '');
					return;
				}
				failure = _('Unable to update subscriptions. Check the subscription log.');
				const partial = task.code === 3;
				const cleanupFailed = task.code === 4;
				if (task.code !== 0 && !partial && !cleanupFailed)
					throw new Error(_('exit code %d').format(task.code));
				const result = cleanupFailed
					? _('Subscription changes were applied, but cleanup failed. Check the subscription log and retained recovery files before retrying.')
					: partial ? _('Some subscriptions failed. Check the subscription log.') : _('Subscriptions updated successfully.');
				const kind = partial || cleanupFailed ? 'error' : 'success';
				const deferRefresh = () => setSubscriptionResult(result + ' ' + _('Save or discard your edits, then reload the page to refresh the node list.'), kind);
				const hasDraft = () => draftRevision !== savedRevision || hasUciDraft(data[0]);
				if (hasDraft()) return deferRefresh();
				failure = cleanupFailed ? result + ' ' + _('Unable to refresh the node list.') : partial
					? _('Some subscriptions failed, and the node list could not be refreshed. Check the subscription log.')
					: _('Subscriptions updated, but unable to refresh the node list.');
				// Fetch without unloading the live cache: edits, Add, or Save may
				// start while this RPC is in flight. Install only a still-safe snapshot.
				const snapshot = await uci.callLoad(data[0]);
				if (!this.map.root?.isConnected) return;
				if (hasDraft()) return deferRefresh();
				uci.state.values[data[0]] = snapshot;
				uci.loaded[data[0]] = Promise.resolve(snapshot);
				document.dispatchEvent(new CustomEvent('uci-loaded'));
				await this.map.load();
				if (!this.map.root?.isConnected) return;
				if (hasDraft()) return deferRefresh();
				await this.map.reset();
				setSubscriptionResult(partial
					? _('Some subscriptions failed. Updated nodes were refreshed; check the subscription log.')
					: result, kind);
			} catch (err) {
				setSubscriptionResult(failure, 'error');
			} finally {
				subscriptionActionPending = false;
				subscriptionURLs.onchange(null, section_id);
			}
		};

		o = s.taboption('subscription', form.Button, '_remove_subscriptions', _('Remove all nodes from subscriptions'));
		const removeSubscriptions = o;
		let renderedSubscriptionCount;
		o.inputstyle = 'reset';
		o.inputtitle = function(_section_id, count) {
			if (count == null) {
				count = 0;
				uci.sections(data[0], 'node', node => { if (node.grouphash) count++; });
				renderedSubscriptionCount = count;
			}
			this.readonly = !!this.map.readonly || subscriptionActionPending || count === 0;
			return count ? _('Remove %s nodes').format(count) : _('Remove all nodes from subscriptions');
		};
		o.onclick = function(ev, section_id) {
			if (subscriptionActionPending || removalUncertain || this.map.readonly)
				return;
			const main = uci.get(data[0], 'config', 'main_node');
			const members = main === 'urltest' ? new Set([].concat(uci.get(data[0], 'config', 'main_urltest_nodes') || [])) : null;
			const ids = [];
			let hasManual = false, keepsGroup = false;
			uci.sections(data[0], 'node', (node) => {
				if (node.grouphash)
					ids.push(node['.name']);
				else {
					hasManual = true;
					if (members?.has(node['.name'])) keepsGroup = true;
				}
			});
			if (!ids.length)
				return;
			// Map.save reconciles an empty main URLTest group after removing these IDs.
			let impact = _('The main node will not be changed.');
			if (members && !keepsGroup && hasManual)
				impact = _('The main URLTest group will be empty. The first manual node will become the main node.');
			else if ((members && !keepsGroup) || ids.includes(main))
				impact = _('The main node will be cleared and the client will be disabled.');
			const error = E('p', { 'class': 'hp-subscription-remove-error', 'role': 'alert' });
			ui.showModal(_('Remove all nodes from subscriptions'), [
				E('p', [ _('Remove %s subscription nodes? This cannot be undone.').format(ids.length) ]),
				E('p', [ impact ]),
				E('p', [ _('Diversion groups using removed nodes must be assigned another node.') ]),
				error,
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, [ _('Cancel') ]),
					' ',
					E('button', { 'class': 'cbi-button cbi-button-negative',
						'click': ui.createHandlerFn(this, async () => {
							if (subscriptionActionPending || removalUncertain)
								return;
							subscriptionActionPending = true;
							let staged = false;
							try {
								await this.map.save(() => {
									staged = true;
									ids.forEach(id => uci.remove(data[0], id));
									if (ids.includes(uci.get(data[0], 'config', 'main_node')))
										uci.set(data[0], 'config', 'main_node', 'nil');
								}, true);
								if (error.isConnected) ui.hideModal();
							} catch (err) {
								removalUncertain = staged;
								const message = staged ? removalUnknownMessage : String(err?.message || err);
								error.textContent = message;
								if (staged) {
									this.map.readonly = true;
									setSubscriptionResult(message, 'error');
								}
							} finally {
								subscriptionActionPending = false;
								subscriptionURLs.onchange(null, section_id);
							}
						})
					}, [ _('Remove') ])
				])
			]);
		};
		/* Subscriptions settings end */

		return m.render().then((el) => {
			for (const event of ['input', 'change', 'widget-change'])
				el.addEventListener(event, ev => {
					if (!ev.target.closest('.hp-node-source')) markDraft();
				}, true);
			el.addEventListener('click', ev => {
				if (ev.target.closest('.hp-node-list th[data-sortable-row]')) markDraft();
			}, true);
			let bulk_testing = false;
			let tabmenu_observer = null;
			let bulk_button = E('button', {
				'class': 'cbi-button cbi-button-action hp-bulk-latency-test',
				'click': ui.createHandlerFn(this, async () => {
					if (bulk_testing)
						return false;

					const section_ids = Array.from(el.querySelectorAll('.hp-node-list [data-sid]'))
						.filter(row => row.style.display !== 'none').map(row => row.dataset.sid);
					if (!section_ids.length || m.readonly || features.with_clash_api === false)
						return false;

					bulk_testing = true;
					bulk_button.textContent = _('Testing current list...');
					bulk_button.disabled = true;

					try {
						await nodeSection.handleNodeLatencyTests(section_ids, (done, total) => {
							bulk_button.textContent = _('Testing nodes: %s / %s').format(done, total);
						});
					} finally {
						bulk_testing = false;
						bulk_button.textContent = _('Test current list');
						bulk_button.disabled = !!m.readonly || features.with_clash_api === false;
					}
					return true;
				})
			}, [ _('Test current list') ]);

			let updateBulkButtonVisibility = () => {
				bulk_button.style.display = el.querySelector('[data-tab="node"][data-tab-active="true"]') ? '' : 'none';
				bulk_button.disabled = bulk_testing || !!m.readonly || features.with_clash_api === false;
				if (features.with_clash_api === false)
					bulk_button.title = _('Latency tests require Clash API support.');
			};

			let attachBulkButton = () => {
				let actions = (el.parentElement ? el.parentElement.querySelector('.cbi-page-actions') : null) || document.querySelector('.cbi-page-actions');
				if (!actions)
					return false;

				if (!actions.querySelector('.hp-bulk-latency-test'))
					actions.insertBefore(bulk_button, actions.firstChild);

				updateBulkButtonVisibility();

				return true;
			};

			lifecycle.watch(el, () => {
				attachBulkButton();
				// Map.reset replaces the tabmenu, but preserves the Map root.
				tabmenu_observer = new MutationObserver(updateBulkButtonVisibility);
				tabmenu_observer.observe(el, {
					childList: true,
					subtree: true,
					attributes: true,
					attributeFilter: [ 'class', 'aria-selected', 'data-tab-active' ]
				});
			}, () => {
				tabmenu_observer.disconnect();
				bulk_button.remove();
			});

			return E('div', {}, [
				E('style', {}, [
					'#modal_overlay > .hp-node-modal { max-width: 100%; }' +
					'.hp-node-list { max-width: 100%; overflow-x: auto; }' +
					'@media(min-width:768px){.hp-node-list table.cbi-section-table{min-width:48rem}}' +
					'#cbi-homeproxy-subscription{container-type:inline-size;container-name:hp-form}' +
					'#cbi-homeproxy-subscription [data-tab="subscription"] .cbi-value-description{margin-top:8px;line-height:1.5}' +
					'#cbi-homeproxy-subscription .hp-cron-fields{display:flex;flex-wrap:wrap;gap:4px 8px}' +
					'#cbi-homeproxy-subscription .hp-cron-fields>span{white-space:nowrap}' +
					'#cbi-homeproxy-subscription [data-name="_update_subscriptions"]>.cbi-value-title,' +
					'#cbi-homeproxy-subscription [data-name="_remove_subscriptions"]>.cbi-value-title{visibility:hidden}' +
					'#cbi-homeproxy-subscription [data-name="_remove_subscriptions"]{margin-top:24px}' +
					'@media(max-width:600px){#cbi-homeproxy-subscription [data-name="_update_subscriptions"]>.cbi-value-title,' +
					'#cbi-homeproxy-subscription [data-name="_remove_subscriptions"]>.cbi-value-title{display:none}}' +
					'@container hp-form (max-width:600px){' +
					'#cbi-homeproxy-subscription [data-tab="subscription"] .cbi-value:not(.hidden){display:block}' +
					'#cbi-homeproxy-subscription [data-tab="subscription"] .cbi-value>.cbi-value-title{display:block;float:none;flex:none;width:auto;margin:0 0 8px;padding:0;text-align:left}' +
					'#cbi-homeproxy-subscription [data-tab="subscription"] .cbi-value>.cbi-value-field{display:block;flex:none;width:auto;margin:0;padding:0}' +
					'#cbi-homeproxy-subscription [data-name="_update_subscriptions"]>.cbi-value-title,' +
					'#cbi-homeproxy-subscription [data-name="_remove_subscriptions"]>.cbi-value-title{display:none}}'
				]),
				el
			]);
		});
	}
});
