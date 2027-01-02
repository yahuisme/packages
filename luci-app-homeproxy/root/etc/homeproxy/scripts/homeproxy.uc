/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2023 ImmortalWrt.org
 */

import { open, popen, readfile, unlink } from 'fs';
import { md5 } from 'digest';
import { urldecode_params } from 'luci.http';

/* Global variables start */
export const HP_DIR = '/etc/homeproxy';
export const RUN_DIR = '/var/run/homeproxy';
/* Global variables end */

/* Utilities start */
export function writeConfigFile(name, content) {
	const output = `${RUN_DIR}/${name}`;
	if (system('mkdir -p ' + RUN_DIR) !== 0)
		return false;
	unlink(output);
	const fd = open(output, 'wx', 0600);
	if (!fd)
		return false;
	const written = fd.write(content);
	// Always close after flush: the selected ucode ABI has inverted flush
	// status in some releases, so verify the closed bytes as the final proof.
	fd.flush();
	const closed = fd.close();
	if (written !== length(content) || closed !== true || readfile(output) !== content) {
		unlink(output);
		return false;
	}
	return true;
};

/* Kanged from luci-app-commands */
export function shellQuote(s) {
	return `'${replace(s, "'", "'\\''")}'`;
};

export function isBinary(str) {
	for (let off = 0, byte = ord(str); off < length(str); byte = ord(str, ++off))
		if (byte <= 8 || (byte >= 14 && byte <= 31))
			return true;

	return false;
};

export function getTime(epoch) {
	const local_time = localtime(epoch);
	return replace(replace(sprintf(
		'%d-%2d-%2d@%2d:%2d:%2d',
		local_time.year,
		local_time.mon,
		local_time.mday,
		local_time.hour,
		local_time.min,
		local_time.sec
	), ' ', '0'), '@', ' ');

};

export function wGET(url, ua, proxyUrl) {
	if (!url || type(url) !== 'string')
		return null;

	if (!ua)
		ua = 'homeproxy';

	const maxSize = 4 * 1024 * 1024;
	const proxyArg = proxyUrl ? `--proxy ${shellQuote(proxyUrl)} ` : '';
	const command = `/usr/bin/curl -fsSL --globoff --compressed ` +
		`--connect-timeout 10 --max-time 60 ` +
		`--max-filesize ${maxSize} ${proxyArg}-A ${shellQuote(ua)} ${shellQuote(url)} ` +
		`2>/dev/null`;

	// curl cannot rewind stdout after a partial transfer. Give each attempt
	// its own pipe and discard all bytes if that attempt fails.
	for (let attempt = 0; attempt < 4; attempt++) {
		if (attempt) sleep(1000);
		const outfd = popen(command);
		if (!outfd)
			return null;

		let chunks = [], total = 0, eof = false;
		while (true) {
			const chunk = outfd.read(64 * 1024);
			if (chunk === null || chunk === '') {
				eof = chunk === '';
				break;
			}
			total += length(chunk);
			if (total > maxSize) break;
			push(chunks, chunk);
		}
		const exitcode = outfd.close();
		if (total > maxSize || exitcode === 63)
			return null;
		if (exitcode !== 0 || !eof)
			continue;
		const output = join('', chunks);
		return isBinary(output) ? null : trim(output);
	}
	return null;
};
/* Utilities end */

/* String helper start */
export function isEmpty(res) {
	return !res || res === 'nil' || (type(res) in ['array', 'object'] && length(res) === 0);
};

export function normalizeList(value) {
	if (isEmpty(value))
		return [];
	return (type(value) === 'array') ? value : [value];
};

export function normalizeDomainList(content) {
	let domains = [], seen = {};

	for (let domain in split(content || '', /[\r\n]+/)) {
		domain = lc(replace(trim(domain), /^\.+|\.+$/g, ''));
		if (!domain || (domain in seen))
			continue;

		seen[domain] = true;
		push(domains, domain);
	}

	return domains;
};

export function domainListPath(id) {
	return `${HP_DIR}/diversion/${id}.txt`;
};

// Text, including an explicit empty string, belongs to native UCI transactions.
// Read retained legacy files only until this particular list has been edited.
export function readDomainList(uci, id) {
	const builtin = id in ['direct', 'proxy'];
	const content = uci.get('homeproxy', builtin ? 'diversion' : id,
		builtin ? `${id}_list` : 'domain_list');
	if (content !== null && type(content) !== 'string')
		die(`Invalid domain list text for ${id}.`);
	return content !== null ? content : readfile(domainListPath(id));
};

export function splitDomainList(domains) {
	let suffixes = [], keywords = [];
	for (let domain in domains)
		push(match(domain, /\./) ? suffixes : keywords, domain);
	return { suffixes, keywords };
};

export function findDomainGroupConflict(groups) {
	if (length(groups) < 2)
		return null;

	// Positions preserve the original right-hand order across all match types.
	const entries = [], keywords = [], exact = {}, descendants = {};
	for (let i, group in groups) {
		const id = group.id, save = i + 1 < length(groups);
		const previous = length(group.keywords) ? filter(entries, (entry) => entry.group !== id) : [];
		for (let value in group.suffixes) {
			const pos = length(entries);
			// Siblings can share a parent without conflicting. Keep the first
			// two distinct IDs so a repeated group can skip its own first hit.
			const hits = descendants[value];
			let best = hits && entries[hits[0]].group === id ? hits[1] : hits?.[0];
			let suffix = value;
			while (true) {
				const hit = exact[suffix];
				if (hit !== null && entries[hit].group !== id && (best === null || hit < best))
					best = hit;
				const dot = index(suffix, '.');
				if (dot < 0)
					break;
				suffix = substr(suffix, dot + 1);
				if (save) {
					const prior = descendants[suffix];
					if (!prior)
						descendants[suffix] = [pos];
					else if (length(prior) === 1 && entries[prior[0]].group !== id)
						push(prior, pos);
				}
			}
			for (let k in keywords) {
				if (best !== null && k >= best)
					break;
				if (entries[k].group !== id && index(value, entries[k].value) >= 0) {
					best = k;
					break;
				}
			}
			const left = { group: id, type: 'suffix', value };
			if (best !== null)
				return { left, right: entries[best] };
			if (save) {
				// An exact duplicate from another ID would already have matched.
				if (!(value in exact))
					exact[value] = pos;
				push(entries, left);
			}
		}
		for (let value in group.keywords) {
			const left = { group: id, type: 'keyword', value };
			for (let right in previous) {
				if (index(right.value, value) >= 0 || (right.type === 'keyword' && index(value, right.value) >= 0))
					return { left, right };
			}
			if (save) {
				push(keywords, length(entries));
				push(entries, left);
			}
		}
	}

	return null;
};

export function resolveLanPolicy(uci, config) {
	const mainlandMode = (uci.get(config, 'config', 'routing_mode') || 'bypass_mainland_china') ===
		'bypass_mainland_china';
	const listMode = mainlandMode && uci.get(config, 'control', 'lan_whitelist_mode') === '1';

	return {
		mode: listMode ? 'mainland_list' : (mainlandMode ? 'mainland_default' : 'global'),
		use_direct_list: !listMode,
		use_proxy_list: mainlandMode,
		use_rule_proxy_list: listMode,
		restrict_to_list: listMode
	};
};

export function reserveUniqueLabel(used, label, fallback, next) {
	let base = trim(label || '') || fallback;
	let candidate = base;
	let suffix = next?.[base] ?? 2;

	while (used[candidate])
		candidate = `${base} (${suffix++})`;
	if (next) next[base] = suffix;
	used[candidate] = true;

	return candidate;
};

export function createNodeLabelRegistry(uci, config) {
	const used = {
		'direct-out': true,
		'main-out': true,
		'tailscale-out': true
	};
	if (uci)
		uci.foreach(config, 'domain_route', (section) => {
			used[`domain-${section['.name']}-urltest`] = true;
		});
	return used;
};

export function createNodeOutboundTags(uci, config) {
	const used = createNodeLabelRegistry(uci, config), tags = {}, next = {};
	uci.foreach(config, 'node', (section) => {
		const id = section['.name'];
		tags[id] = reserveUniqueLabel(used, section.label, `cfg-${id}-out`, next);
	});
	return tags;
};

export function synchronizeNodeLabels(uci, config, nodes, include) {
	const used = createNodeLabelRegistry(), next = {};
	let changed = 0;

	for (let id, section in nodes) {
		if (!include(section))
			continue;

		const label = reserveUniqueLabel(used, section.label, id, next);
		if (section.label !== label) {
			uci.set(config, id, 'label', label);
			changed++;
		}
	}

	return { changed, used };
};

export function filterExistingNodes(uci, config, value, onRemove) {
	let nodes = normalizeList(value);
	let result = [], seen = {};

	for (let node in nodes) {
		if (isEmpty(node) || seen[node])
			continue;
		seen[node] = true;

		if (uci.get(config, node) !== 'node') {
			if (type(onRemove) === 'function')
				onRemove(node);
			continue;
		}

		push(result, node);
	}

	return result;
};

export function reconcileUrltestNodes(uci, config, logger) {
	let changed = false, removed = 0;

	function log(message) {
		if (type(logger) === 'function')
			logger(message);
	}

	function reconcileList(section, option) {
		const current = uci.get(config, section, option);
		const normalized = normalizeList(current);
		const available = filterExistingNodes(uci, config, normalized, (node) => {
			removed++;
			log(sprintf('URLTest node %s is unavailable; removing it from %s.%s.', node, section, option));
		});

		// The filter only removes entries and preserves order and values.
		if (length(normalized) !== length(available)) {
			if (length(available))
				uci.set(config, section, option, available);
			else
				uci.delete(config, section, option);
			changed = true;
		}

		return available;
	}

	const mainNodes = reconcileList('config', 'main_urltest_nodes');
	uci.foreach(config, 'domain_route', (section) => {
		reconcileList(section['.name'], 'urltest_nodes');
	});
	const mainNode = uci.get(config, 'config', 'main_node');
	if (mainNode === 'urltest' && !length(mainNodes)) {
		const fallback = uci.get_first(config, 'node') || 'nil';
		uci.set(config, 'config', 'main_node', fallback);
		changed = true;
		log((fallback === 'nil') ?
			'Main URLTest group is empty; disabling the client.' :
			sprintf('Main URLTest group is empty; switching to node %s.', fallback));
	} else if (mainNode && mainNode !== 'nil' && mainNode !== 'urltest' &&
		uci.get(config, mainNode) !== 'node') {
		const fallback = uci.get_first(config, 'node') || 'nil';
		uci.set(config, 'config', 'main_node', fallback);
		changed = true;
		log((fallback === 'nil') ?
			'Main node is unavailable; disabling the client.' :
			sprintf('Main node %s is unavailable; switching to node %s.', mainNode, fallback));
	}

	return {
		changed,
		removed
	};
};

export function strToBool(str) {
	return (str === '1') || null;
};

export function strToInt(str) {
	return !isEmpty(str) ? (int(str) || null) : null;
};

export function hysteriaMbps(value, optional) {
	if (optional && (value === null || value === '')) return 0;
	if (!(type(value) in ['string', 'int']) || !match('' + value, /^[0-9]+$/)) return null;
	const mbps = int(value, 10);
	return mbps >= (optional ? 0 : 1) && mbps <= 2147483647 ? mbps : null;
};

export function renderHysteriaRates(cfg, target) {
	const optional = cfg.type === 'hysteria2';
	for (let key in ['up_mbps', 'down_mbps']) {
		const rate = hysteriaMbps(cfg['hysteria_' + key], optional);
		if (rate === null) die('Invalid Hysteria bandwidth: ' + key);
		target[key] = rate || null;
	}
};

export function strToTime(str) {
	return !isEmpty(str) ? (str + 's') : null;
};

function strListToInts(value) {
	if (type(value) !== 'array' || isEmpty(value))
		return null;

	return map(value, (item) => int(item));
};

export function renderEndpoint(node) {
	if (type(node) !== 'object' || isEmpty(node))
		return null;

	return {
		type: node.type,
		tag: 'cfg-' + node['.name'] + '-out',
		address: node.wireguard_local_address,
		mtu: strToInt(node.wireguard_mtu),
		private_key: node.wireguard_private_key,
		peers: (node.type === 'wireguard') ? [
			{
				address: node.address,
				port: strToInt(node.port),
				allowed_ips: [
					'0.0.0.0/0',
					'::/0'
				],
				persistent_keepalive_interval: strToInt(node.wireguard_persistent_keepalive_interval),
				public_key: node.wireguard_peer_public_key,
				pre_shared_key: node.wireguard_pre_shared_key,
				reserved: strListToInts(node.wireguard_reserved)
			}
		] : null,
		system: (node.type === 'wireguard') ? false : null,
		tcp_fast_open: strToBool(node.tcp_fast_open),
		tcp_multi_path: strToBool(node.tcp_multi_path),
		udp_fragment: strToBool(node.udp_fragment)
	};
};

export function renderV2RayTransport(node, server_mode) {
	if (type(node) !== 'object' || isEmpty(node.transport) || node.transport === 'tcp')
		return null;

	switch (node.transport) {
	case 'grpc':
		return {
			type: 'grpc',
			service_name: node.grpc_servicename,
			idle_timeout: strToTime(node.http_idle_timeout),
			ping_timeout: strToTime(node.http_ping_timeout),
			permit_without_stream: server_mode ? null : strToBool(node.grpc_permit_without_stream)
		};
	case 'http':
		return {
			type: 'http',
			host: node.http_host,
			path: node.http_path,
			method: node.http_method,
			idle_timeout: node.tls === '1' ? strToTime(node.http_idle_timeout) : null,
			ping_timeout: !server_mode && node.tls === '1' ? strToTime(node.http_ping_timeout) : null
		};
	case 'httpupgrade':
		return {
			type: 'httpupgrade',
			host: node.httpupgrade_host,
			path: node.http_path
		};
	case 'quic':
		return { type: 'quic' };
	case 'ws':
		return {
			type: 'ws',
			path: node.ws_path,
			headers: node.ws_host ? { Host: node.ws_host } : null,
			max_early_data: strToInt(node.websocket_early_data),
			early_data_header_name: node.websocket_early_data_header
		};
	default:
		die(sprintf('Unsupported transport: %s (%s).', node.transport, node.label || node.type));
	}
};

export function renderOutbound(node) {
	if (type(node) !== 'object' || isEmpty(node))
		return null;

	const renderTLS = () => {
		if (node.tls !== '1' || !(node.type in [
			'anytls', 'http', 'hysteria', 'hysteria2', 'shadowtls',
			'trojan', 'tuic', 'vless', 'vmess'
		]))
			return null;

		// Defaults belong to capability-aware importers. Empty/manual Disable
		// must stay disabled, including builds without uTLS.
		const tls_utls_value = (node.type in ['hysteria', 'hysteria2', 'tuic']) ? null : node.tls_utls;
		const use_reality = node.type in ['anytls', 'vless'] && node.tls_reality === '1';
		if (use_reality && (isEmpty(tls_utls_value) || tls_utls_value in ['none', 'disable', 'disabled']))
			die('REALITY requires a uTLS fingerprint.');
		// Older Hysteria links stored the comma-separated ALPN list as a scalar.
		let alpn = node.tls_alpn;
		if (node.type === 'hysteria' && type(alpn) === 'string' && !isEmpty(alpn))
			alpn = filter(map(split(alpn, ','), (value) => trim(value)), (value) => length(value));
		return {
			enabled: true,
			server_name: node.tls_sni,
			insecure: strToBool(node.tls_insecure),
			alpn,
			min_version: node.tls_min_version,
			max_version: node.tls_max_version,
			cipher_suites: node.tls_cipher_suites,
			certificate_path: (node.tls_insecure !== '1' && node.tls_self_sign === '1') ? node.tls_cert_path : null,
			ech: (node.tls_ech === '1' && !use_reality &&
				(node.type !== 'shadowtls' || node.shadowtls_version === '2')) ? {
				enabled: true,
				config: node.tls_ech_config,
				config_path: node.tls_ech_config_path,
				query_server_name: node.tls_ech_query_server_name
			} : null,
			utls: !isEmpty(tls_utls_value) ? {
				enabled: true,
				fingerprint: tls_utls_value
			} : null,
			reality: use_reality ? {
				enabled: true,
				public_key: node.tls_reality_public_key,
				short_id: node.tls_reality_short_id
			} : null
		};
	};

	const renderMultiplex = () => {
		if (node.multiplex !== '1' || !(node.type in ['shadowsocks', 'trojan', 'vless', 'vmess']))
			return null;
		const max_connections = strToInt(node.multiplex_max_connections);
		const min_streams = strToInt(node.multiplex_min_streams);
		return {
			enabled: true,
			protocol: node.multiplex_protocol,
			max_connections,
			min_streams,
			max_streams: (max_connections || min_streams) ? null : strToInt(node.multiplex_max_streams),
			padding: strToBool(node.multiplex_padding),
			brutal: (node.multiplex_brutal === '1') ? {
				enabled: true,
				up_mbps: strToInt(node.multiplex_brutal_up),
				down_mbps: strToInt(node.multiplex_brutal_down)
			} : null
		};
	};

	const outbound = {
		type: node.type,
		tag: 'cfg-' + node['.name'] + '-out',
		tcp_fast_open: (node.type !== 'anytls') ? strToBool(node.tcp_fast_open) : null,
		tcp_multi_path: strToBool(node.tcp_multi_path),
		udp_fragment: strToBool(node.udp_fragment)
	};

	if (node.type !== 'direct') {
		outbound.server = node.address;
		outbound.server_port = strToInt(node.port);
	}

	switch (node.type) {
	case 'anytls':
		outbound.password = node.password;
		outbound.idle_session_check_interval = strToTime(node.anytls_idle_session_check_interval);
		outbound.idle_session_timeout = strToTime(node.anytls_idle_session_timeout || '120');
		outbound.min_idle_session = strToInt(node.anytls_min_idle_session);
		break;
	case 'http':
		outbound.username = node.username;
		outbound.password = node.password;
		break;
	case 'hysteria':
	case 'hysteria2':
		if (!isEmpty(node.hysteria_hopping_port)) {
			outbound.server_ports = node.hysteria_hopping_port;
			outbound.hop_interval = strToTime(node.hysteria_hop_interval);
			if (node.type === 'hysteria2' && !isEmpty(node.hysteria_hop_interval_max)) {
				outbound.hop_interval = strToTime(node.hysteria_hop_interval || '30');
				outbound.hop_interval_max = strToTime(node.hysteria_hop_interval_max);
			}
		}
		renderHysteriaRates(node, outbound);
		outbound.network = node.hysteria_network;
		outbound.stream_receive_window = !isEmpty(node.hysteria_stream_receive_window) ? `${node.hysteria_stream_receive_window} B` : null;
		outbound.connection_receive_window = !isEmpty(node.hysteria_connection_receive_window) ? `${node.hysteria_connection_receive_window} B` : null;
		outbound.disable_path_mtu_discovery = strToBool(node.hysteria_disable_path_mtu_discovery);
		outbound.disable_chrome_parrot = (node.type === 'hysteria2') ? strToBool(node.hysteria_disable_chrome_parrot) : null;
		outbound.obfs = (node.type === 'hysteria2') ? (node.hysteria_obfs_type ? {
			type: node.hysteria_obfs_type,
			password: node.hysteria_obfs_password
		} : null) : node.hysteria_obfs_password;
		if (node.type === 'hysteria') {
			outbound.auth = (node.hysteria_auth_type === 'base64') ? node.hysteria_auth_payload : null;
			outbound.auth_str = (node.hysteria_auth_type === 'string') ? node.hysteria_auth_payload : null;
		} else
			outbound.password = node.password;
		break;
	case 'shadowsocks':
		outbound.method = node.shadowsocks_encrypt_method;
		outbound.password = node.password;
		// Older manual imports may have stored the SIP003 alias verbatim.
		outbound.plugin = node.shadowsocks_plugin === 'simple-obfs' ? 'obfs-local' : node.shadowsocks_plugin;
		outbound.plugin_opts = outbound.plugin ? node.shadowsocks_plugin_opts : null;
		outbound.udp_over_tcp = (node.udp_over_tcp === '1' && node.multiplex !== '1') ? {
			enabled: true,
			version: strToInt(node.udp_over_tcp_version)
		} : null;
		break;
	case 'shadowtls':
		outbound.version = strToInt(node.shadowtls_version);
		if (outbound.version in [2, 3])
			outbound.password = node.password;
		break;
	case 'socks':
		outbound.username = node.username;
		outbound.version = node.socks_version;
		if (!(outbound.version in ['4', '4a']))
			outbound.password = node.password;
		outbound.udp_over_tcp = (node.udp_over_tcp === '1') ? {
			enabled: true,
			version: strToInt(node.udp_over_tcp_version)
		} : null;
		break;
	case 'ssh':
		outbound.user = node.username;
		outbound.password = node.password;
		outbound.client_version = node.ssh_client_version;
		outbound.host_key = node.ssh_host_key;
		outbound.host_key_algorithms = node.ssh_host_key_algo;
		outbound.private_key = node.ssh_priv_key;
		outbound.private_key_passphrase = node.ssh_priv_key_pp;
		break;
	case 'trojan':
		outbound.password = node.password;
		outbound.transport = renderV2RayTransport(node);
		break;
	case 'tuic':
		outbound.uuid = node.uuid;
		outbound.password = node.password;
		outbound.congestion_control = node.tuic_congestion_control;
		outbound.udp_relay_mode = node.tuic_udp_relay_mode;
		outbound.udp_over_stream = node.tuic_udp_relay_mode ? null : strToBool(node.tuic_udp_over_stream);
		outbound.zero_rtt_handshake = strToBool(node.tuic_enable_zero_rtt);
		outbound.heartbeat = strToTime(node.tuic_heartbeat);
		break;
	case 'vless':
		outbound.uuid = node.uuid;
		outbound.flow = node.vless_flow;
		outbound.packet_encoding = node.packet_encoding === 'none' ? '' : node.packet_encoding;
		outbound.transport = renderV2RayTransport(node);
		break;
	case 'vmess':
		outbound.uuid = node.uuid;
		outbound.alter_id = strToInt(node.vmess_alterid);
		outbound.security = node.vmess_encrypt;
		outbound.global_padding = strToBool(node.vmess_global_padding);
		outbound.authenticated_length = strToBool(node.vmess_authenticated_length);
		outbound.packet_encoding = node.packet_encoding === 'none' ? '' : node.packet_encoding;
		outbound.transport = renderV2RayTransport(node);
		break;
	}

	outbound.tls = renderTLS();
	outbound.multiplex = renderMultiplex();
	return outbound;
};

export function removeBlankAttrs(res) {
	let content;

	if (type(res) === 'object') {
		content = {};
		for (let k in keys(res)) {
			if (type(res[k]) in ['array', 'object'])
				content[k] = removeBlankAttrs(res[k]);
			else if (res[k] !== null && (res[k] !== '' ||
			    (k === 'packet_encoding' && res.type in ['vless', 'vmess'])))
				content[k] = res[k];
		}
	} else if (type(res) === 'array') {
		content = [];
		for (let k in res) {
			if (type(k) in ['array', 'object'])
				push(content, removeBlankAttrs(k));
			else if (k !== null && k !== '')
				push(content, k);
		}
	} else
		return res;

	return content;
};

export function validateHostname(hostname) {
	return (match(hostname, /^[a-zA-Z0-9_]+$/) != null ||
		(match(hostname, /^[a-zA-Z0-9_][a-zA-Z0-9_%-.]*[a-zA-Z0-9]$/) &&
			match(hostname, /[^0-9.]/)));
};

export function validation(datatype, data) {
	if (!datatype || !data)
		return null;

	const ret = system(`/sbin/validate_data ${shellQuote(datatype)} ${shellQuote(data)} 2>/dev/null`);
	return (ret === 0);
};
/* String helper end */

/* String parser start */
export function decodeBase64Str(str) {
	if (isEmpty(str))
		return null;

	str = trim(str);
	str = replace(str, '_', '/');
	str = replace(str, '-', '+');

	const padding = length(str) % 4;
	if (padding)
		str = str + substr('====', padding);

	return b64dec(str);
};

export function parseURL(url, validate) {
	if (type(url) !== 'string')
		return null;
	validate ??= validation;

	const services = {
		http: '80',
		https: '443'
	};

	const objurl = {};

	objurl.href = url;

	url = replace(url, /#(.+)$/, (_, val) => {
		objurl.hash = val;
		return '';
	});

	url = replace(url, /^(\w[A-Za-z0-9\+\-\.]+):/, (_, val) => {
		objurl.protocol = val;
		return '';
	});

	url = replace(url, /\?(.+)/, (_, val) => {
		objurl.search = val;
		objurl.searchParams = urldecode_params(val);
		return '';
	});

	url = replace(url, /^\/\/([^\/]+)/, (_, val) => {
		val = replace(val, /^([^@]+)@/, (_, val) => {
			objurl.userinfo = val;
			return '';
		});

		val = replace(val, /:(\d+)$/, (_, val) => {
			objurl.port = val;
			return '';
		});

		if (validate('ip4addr', val) ||
		    validate('ip6addr', replace(val, /\[|\]/g, '')) ||
		    validate('hostname', val))
			objurl.hostname = val;

		return '';
	});

	objurl.pathname = url || '/';

	if (!objurl.protocol || !objurl.hostname)
		return null;

	if (objurl.userinfo) {
		objurl.userinfo = replace(objurl.userinfo, /:(.+)$/, (_, val) => {
			objurl.password = val;
			return '';
		});

		if (match(objurl.userinfo, /^([A-Za-z0-9!$&'()*+,;=._~-]|%[0-9A-Fa-f]{2})+$/)) {
			objurl.username = objurl.userinfo;
			delete objurl.userinfo;
		} else {
			delete objurl.userinfo;
			delete objurl.password;
		}
	};

	if (!objurl.port)
		objurl.port = services[objurl.protocol];

	objurl.host = objurl.hostname + (objurl.port ? `:${objurl.port}` : '');
	objurl.origin = `${objurl.protocol}://${objurl.host}`;

	return objurl;
};

export function realityFingerprint(node, with_utls) {
	if (node.tls !== '1' || !(node.type in ['anytls', 'vless']) || node.tls_reality !== '1')
		return node.tls_utls;
	if (with_utls === false)
		die('REALITY requires sing-box uTLS support.');
	if (node.tls_utls in ['none', 'disable', 'disabled'])
		die('REALITY requires a uTLS fingerprint.');
	return isEmpty(node.tls_utls) ? 'chrome' : node.tls_utls;
};
/* String parser end */

function parseECHServer(value, validate) {
	if (type(value) !== 'string' || index(value, '#') >= 0 || index(value, '\\') >= 0 || match(value, /[[:space:]]/)) return null;
	const parts = match(value, /^(https|udp):\/\/([^\/?]+)([\/?].*)?$/);
	if (!parts || (parts[1] === 'udp' && parts[3] && parts[3] !== '/')) return null;
	const authority = match(parts[2], /^(\[[0-9A-Fa-f:.]+\]|[^:@]+)(:([0-9]{1,5}))?$/);
	if (!authority || index(parts[2], '@') >= 0 ||
	    (authority[3] && (int(authority[3], 10) < 1 || int(authority[3], 10) > 65535))) return null;
	const server = parseURL(value, validate);
	return server?.hostname ? server : null;
}

export function parseECHConfig(value, validate) {
	if (isEmpty(value) || value in ['0', 'false', 'none'])
		return {};
	const query = match(value, /^(([^+]+)\+)?((https|udp):\/\/.+)$/);
	if (query) {
		const server = parseECHServer(query[3], validate);
		if (!server || (query[2] && !validateHostname(query[2])))
			die('Invalid ECH DNS query settings.');
		return { tls_ech: '1', tls_ech_query_server_name: query[2], tls_ech_query_server: query[3] };
	}
	if (!match(value, /^[A-Za-z0-9+\/]+={0,2}$/) || !length(b64dec(value) || ''))
		die('Invalid ECH configuration.');
	return {
		tls_ech: '1',
		tls_ech_config: ['-----BEGIN ECH CONFIGS-----', value, '-----END ECH CONFIGS-----']
	};
};

export function dnsServerAddress(hostname, strategy) {
	// URL brackets delimit a literal; they are not part of the core address.
	const address = replace(hostname, /^\[|\]$/g, '');
	if (strategy === 'ipv4_only' && validation('ip6addr', address))
		die('IPv6 DNS server requires IPv6 support.');
	return address;
};

export function httpDNSPath(url) {
	if (url.search)
		return url.pathname + '?' + url.search;
	// parseURL() fills in '/' even when the URL contained no path. Omit
	// the field for a bare URL so sing-box can use its /dns-query default.
	return match(url.href, /^[^:]+:\/\/[^\/?#]+\//) ? url.pathname : null;
};

export function addECHDNS(config, outbound, query_server, resolver) {
	const tls = outbound?.tls;
	if (!tls?.enabled || !tls.ech?.enabled || isEmpty(query_server) ||
	    !isEmpty(tls.ech.config) || !isEmpty(tls.ech.config_path))
		return;
	// Stored URLs may predate the editor's stricter syntax. The runtime
	// continues to ignore UDP paths and queries, which cannot affect DNS.
	const server = parseURL(replace(query_server, /^(udp:\/\/[^\/?#]+)[\/?#].*$/, '$1'));
	const name = tls.ech.query_server_name || tls.server_name || outbound.server;
	if (!server || !(server.protocol in ['https', 'udp']) || !validateHostname(name))
		die('Invalid ECH DNS query settings.');
	const tag = 'ech-dns-' + md5(query_server);
	config.dns.rules ||= [];
	for (let rule in config.dns.rules)
		if (rule.query_type?.[0] === 'HTTPS' && rule.domain?.[0] === name) {
			if (rule.server !== tag)
				die(sprintf('Conflicting ECH DNS servers for %s.', name));
			return;
		}
	if (!length(filter(config.dns.servers, (item) => item.tag === tag)))
		push(config.dns.servers, {
			tag,
			type: server.protocol,
			server: dnsServerAddress(server.hostname, resolver?.strategy || config.dns.strategy),
			server_port: strToInt(server.port),
			path: server.protocol === 'https' ? httpDNSPath(server) : null,
			domain_resolver: resolver
		});
	unshift(config.dns.rules, { domain: [name], query_type: ['HTTPS'], action: 'route', server: tag });
};
