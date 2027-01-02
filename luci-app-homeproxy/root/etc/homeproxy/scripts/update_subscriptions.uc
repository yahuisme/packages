#!/usr/bin/ucode
/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2023 ImmortalWrt.org
 */

'use strict';

import { md5 } from 'digest';
import { open } from 'fs';
import * as subscription_fs from 'fs';
import { connect } from 'ubus';
import { cursor } from 'uci';

import { urldecode, urlencode } from 'luci.http';

import {
	wGET, decodeBase64Str, getTime, hysteriaMbps, isEmpty, parseECHConfig, parseURL, realityFingerprint,
	reconcileUrltestNodes, reserveUniqueLabel, synchronizeNodeLabels,
	validation, HP_DIR, RUN_DIR
} from 'homeproxy';

/* UCI config start */
const uci = cursor();

const uciconfig = 'homeproxy';
const subscription_before = subscription_fs.readfile('/etc/config/homeproxy');
uci.load(uciconfig);

const uciinfra = 'infra',
      ucimain = 'config',
      ucinode = 'node',
      ucisubscription = 'subscription';

const allow_insecure = uci.get(uciconfig, ucisubscription, 'allow_insecure') || '0',
      filter_mode = uci.get(uciconfig, ucisubscription, 'filter_nodes') || 'disabled',
      filter_keywords = uci.get(uciconfig, ucisubscription, 'filter_keywords') || [],
      packet_encoding = uci.get(uciconfig, ucisubscription, 'packet_encoding') || 'xudp',
      subscription_urls_raw = uci.get(uciconfig, ucisubscription, 'subscription_url'),
      subscription_urls = type(subscription_urls_raw) === 'array' ? subscription_urls_raw :
          (subscription_urls_raw ? [subscription_urls_raw] : []),
      user_agent = uci.get(uciconfig, ucisubscription, 'user_agent'),
      via_proxy = uci.get(uciconfig, ucisubscription, 'update_via_proxy') || '0';
const mixed_port = int(uci.get(uciconfig, uciinfra, 'mixed_port')) || 5330;
const update_proxy = (via_proxy === '1') ? `http://127.0.0.1:${mixed_port}` : null;

/* UCI config end */

/* Common var start */
const node_cache = {},
      node_result = [],
      reconcile_group = {};

let sing_features;
/* Common var end */

/* Log */
system(`mkdir -p ${RUN_DIR}`);
// Batch complete lines, never a file handle: validation and reload may spawn
// children, and the log may be cleared or replaced between batches.
const log_limit = 4096;
let log_lines = [], log_bytes = 0;

function flush_log() {
	if (!log_bytes)
		return;
	const lines = log_lines;
	log_lines = [];
	log_bytes = 0;
	const logfile = open(`${RUN_DIR}/homeproxy.log`, 'a');
	if (!logfile)
		return;

	try {
		logfile.write(length(lines) === 1 ? lines[0] : join('', lines));
	} catch (e) {
		/* Logging must not abort subscription processing. */
	}
	logfile.close();
}

function log(...args) {
	const line = `${getTime()} [SUBSCRIBE] ${join(' ', args)}\n`;
	if (log_bytes + length(line) > log_limit)
		flush_log();
	push(log_lines, line);
	log_bytes += length(line);
	if (log_bytes >= log_limit)
		flush_log();
}

function log_error(prefix, error) {
	const error_type = error?.type || 'Error';
	const error_message = error?.message || sprintf('%s', error || 'unknown error');
	const error_context = error?.stacktrace?.[0]?.context;

	log(sprintf('%s: %s: %s', prefix, error_type, error_message));
	if (error_context)
		log(error_context);
}

function log_missing_quic(protocol, node) {
	log(sprintf('Skipping %s node without sing-box QUIC support: %s.', protocol, node));
}

/* String helper start */
let filter_patterns;
const patterns = type(filter_keywords) === 'string' && filter_keywords ? [filter_keywords] : filter_keywords;

function filter_check(name) {
	if (isEmpty(name) || filter_mode === 'disabled' || isEmpty(patterns))
		return false;

	if (filter_patterns === null) {
		filter_patterns = [];
		for (let keyword in uniq(patterns)) {
			try {
				push(filter_patterns, regexp(keyword));
			} catch (e) {
				log(sprintf('Ignoring invalid subscription filter pattern: %s.', keyword));
			}
		}
	}
	for (let pattern in filter_patterns)
		if (match(name, pattern))
			return filter_mode !== 'whitelist';
	return filter_mode === 'whitelist';
}
/* String helper end */

const subscription_transaction = {
	before: subscription_before,
	pending: !isEmpty(uci.changes(uciconfig))
};
function service_command(action, lock_fd) {
	// OpenWrt procd_lock() reuses an already locked descriptor 1000. Pass
	// the same open file description, not a new open of the lock pathname.
	return system(['/bin/sh', '-c',
		'{ /etc/init.d/homeproxy "$1"; result=$?; } 1000<&"$2" >/dev/null 2>&1 || exit 3; exit "$result"',
		'homeproxy-service', action, lock_fd]);
}

function reload_service(lock_fd) {
	return service_command('reload', lock_fd);
}

function publish_subscription_changes(lock_fd) {
	/* The shell worker holds its single-flight lock across commit, reload and
	 * recovery. Keep the backup beside UCI (flash, not service-owned tmpfs),
	 * and never overwrite an unresolved recovery from an earlier attempt. */
	const path = '/etc/config/homeproxy';
	const backup = path + '.subscription-recovery';
	const stage = backup + '.restore';
	if (subscription_fs.lstat(backup) || subscription_fs.lstat(stage))
		die('subscription recovery retained; resolve it before retrying');
	const before = subscription_fs.readfile(path), metadata = subscription_fs.stat(path);
	if (before === null || metadata?.type !== 'file')
		die('failed to read subscription rollback configuration');
	if (subscription_transaction.pending || before !== subscription_transaction.before)
		die('subscription configuration has pending or concurrent changes; retry after resolving them');
	const service_state = service_command('transaction_state', lock_fd);
	if (!(service_state in [10, 11, 12]))
		die('HomeProxy service state is unknown; subscription configuration not changed');
	const fd = subscription_fs.open(backup, 'wx', 0o600);
	if (!fd)
		die('failed to prepare subscription rollback configuration');
	const written = fd.write(before);
	const closed = fd.close();
	if (written !== length(before) || closed !== true || subscription_fs.readfile(backup) !== before)
		die('failed to verify subscription rollback configuration; recovery retained');
	let committed_ok = false;
	try { committed_ok = uci.commit(uciconfig) === true; }
	catch (e) { log_error('Failed to commit subscription changes', e); }
	const committed = subscription_fs.readfile(path);
	if (committed === null)
		die('failed to read committed subscription configuration; recovery retained');
	let reload = 1;
	if (committed_ok)
		try { reload = service_state === 12 ? reload_service(lock_fd) : 0; }
		catch (e) { log_error('Failed to reload subscription changes', e); reload = 3; }
	if (reload === 2) {
		log('Subscription applied but runtime cleanup failed; recovery retained.');
		return 4;
	}
	if (!(reload in [0, 1])) {
		log('Subscription reload outcome is uncertain; recovery retained.');
		return 5;
	}
	if (reload === 1) {
		if (committed_ok)
			log('Failed to reload HomeProxy; the updated configuration has not been applied.');
		/* init already restored runtime. Do not reload again: it may destroy
		 * runtime recovery or race another resource transaction. Refuse to
		 * overwrite a foreign UCI commit made while reload was in progress. */
		if (subscription_fs.readfile(path) !== committed)
			die('subscription configuration changed concurrently; recovery retained');
		const restore = subscription_fs.open(stage, 'wx', metadata.mode & 0o7777);
		if (!restore)
			die('failed to prepare subscription restoration; recovery retained');
		const restored = restore.write(before);
		const restore_closed = restore.close();
		if (restored !== length(before) || restore_closed !== true ||
		    !subscription_fs.chown(stage, metadata.uid, metadata.gid) ||
		    !subscription_fs.chmod(stage, metadata.mode & 0o7777) ||
		    subscription_fs.readfile(stage) !== before || !subscription_fs.rename(stage, path) ||
		    subscription_fs.readfile(path) !== before)
			die('failed to restore subscription configuration; recovery retained');
		const recovered = subscription_fs.stat(path);
		if (recovered?.uid !== metadata.uid || recovered.gid !== metadata.gid || recovered.mode !== metadata.mode)
			die('failed to restore subscription permissions; recovery retained');
		if (!subscription_fs.unlink(backup))
			die('subscription configuration restored but recovery cleanup failed; recovery retained');
		log('Subscription configuration restored and verified after commit or reload failure.');
		return false;
	}
	if (!subscription_fs.unlink(backup)) {
		log('Subscription applied but recovery cleanup failed; recovery retained.');
		return 4;
	}
	return true;
}

function commit_subscription_changes() {
	// Use native procd serialization only during publication, never during
	// downloads. /var/lock is sticky; use exclusive creation and verify the
	// opened inode rather than truncating a preexisting entry.
	const path = '/var/lock/procd_homeproxy.lock';
	const created = subscription_fs.open(path, 'ax', 0o600);
	const entry = subscription_fs.lstat(path);
	if (entry?.type !== 'file' || entry.uid !== 0 || (entry.mode & 0o022))
		die('invalid HomeProxy service lock; subscription configuration not changed');
	const lock = created || subscription_fs.open(path, 'r');
	const fd = lock?.fileno();
	const handle = fd === null ? null : subscription_fs.stat(`/proc/self/fd/${fd}`);
	if (handle?.type !== 'file' || entry.inode !== handle.inode ||
	    entry.dev.major !== handle.dev.major || entry.dev.minor !== handle.dev.minor ||
	    lock.lock('x') !== true)
		die('failed to acquire HomeProxy service lock; subscription configuration not changed');
	// Keep the same lock through rollback and recovery cleanup, then release
	// it even if a child inherited the descriptor.
	let result, error;
	try { result = publish_subscription_changes(fd); }
	catch (e) { error = e; }
	lock.lock('u');
	lock.close();
	if (error)
		die(error.message);
	return result;
}

function has_value(value) {
	return value !== null && value !== '' && value !== 'nil';
}

function to_string(value) {
	return has_value(value) ? sprintf('%s', value) : null;
}

function bool_to_uci(value) {
	if (value === true)
		return '1';
	if (value === false)
		return '0';
	return null;
}

// VMess aliases are ordered: an explicit false must win over a later true.
function parse_vmess_insecure(...values) {
	for (let value in values) {
		if (type(value) === 'string')
			value = lc(trim(value));
		if (value in [true, 1, 1.0, '1', 'true', 'yes'])
			return '1';
		if (value in [false, 0, 0.0, '0', 'false', 'no'])
			return '0';
	}
	return '0';
}

function option_value(value) {
	if (type(value) !== 'array')
		return to_string(value);
	value = map(value, to_string);
	return length(value) === 1 ? value[0] : value;
}

function values_equal(left, right) {
	if ((type(left) === 'string' && left === right) || (!has_value(left) && !has_value(right)))
		return true;
	return sprintf('%J', option_value(left)) === sprintf('%J', option_value(right));
}

function normalize_list(value) {
	if (!has_value(value))
		return null;
	if (type(value) === 'array')
		return value;
	return [to_string(value)];
}

function normalize_alpn(value) {
	if (!has_value(value))
		return null;
	if (type(value) === 'array')
		return value;
	if (type(value) === 'string') {
		let items = map(split(value, ','), (v) => trim(v));
		items = filter(items, (v) => length(v));
		return length(items) ? items : null;
	}
	return [to_string(value)];
}

function normalize_host_list(value) {
	if (!has_value(value))
		return null;
	if (type(value) === 'array')
		return value;
	return split(to_string(value), ',');
}

function normalize_first(value) {
	if (!has_value(value))
		return null;
	if (type(value) === 'array')
		return length(value) ? value[0] : null;
	return to_string(value);
}

function normalize_hysteria_hopping_port(mport) {
	if (!has_value(mport))
		return null;

	let ports = [];
	for (let p in split(to_string(mport), ',')) {
		p = trim(p);
		if (!p)
			continue;
		if (match(p, /^\d+$/))
			p = p + ':' + p;
		else
			p = replace(p, '-', ':');
		push(ports, p);
	}

	return length(ports) ? ports : null;
}

// Keep open-ended ranges; a single port is encoded as a positive N:N.
function valid_hopping_ports(ports) {
	for (let port in ports) {
		const range = match(port, /^(\d*):(\d*)$/);
		if (!range || (!range[1] && !range[2]))
			return false;
		const start = int(range[1] || '0', 10), end = int(range[2] || '65535', 10);
		if (!(start >= 0 && start <= end && end > 0 && end <= 65535))
			return false;
	}
	return true;
}

function normalize_mihomo_ports(ports) {
	if (!has_value(ports))
		return null;

	if (type(ports) === 'array')
		return map(ports, (p) => {
			const v = to_string(p);
			if (match(v, /^\d+$/))
				return v + ':' + v;
			return replace(v, '-', ':');
		});

	return normalize_hysteria_hopping_port(to_string(ports));
}

function get_header_host(headers) {
	if (type(headers) !== 'object')
		return null;

	return headers.Host || headers.host || headers['HOST'];
}

function apply_transport_opts(config, proxy) {
	const network = proxy.network;
	if (!has_value(network) || network === 'tcp')
		return;

	let ws_opts = proxy['ws-opts'] || {};
	let grpc_opts = proxy['grpc-opts'] || {};
	let http_opts = proxy['http-opts'] || proxy['h2-opts'] || {};
	let httpupgrade_opts = proxy['http-upgrade-opts'] || {};

	switch (network) {
	case 'ws':
		config.transport = 'ws';
		config.ws_path = ws_opts.path ? to_string(ws_opts.path) : null;
		config.ws_host = get_header_host(ws_opts.headers);
		config.websocket_early_data = ws_opts['early-data'] ? to_string(ws_opts['early-data']) : null;
		config.websocket_early_data_header = ws_opts['early-data-header-name'] ?
			to_string(ws_opts['early-data-header-name']) : null;
		break;
	case 'grpc':
		config.transport = 'grpc';
		config.grpc_servicename = to_string(grpc_opts['grpc-service-name'] || grpc_opts['service-name']);
		break;
	case 'http':
	case 'h2':
		config.transport = 'http';
		config.http_path = normalize_first(http_opts.path);
		config.http_host = normalize_host_list(get_header_host(http_opts.headers) || http_opts.host);
		break;
	case 'httpupgrade':
		config.transport = 'httpupgrade';
		config.httpupgrade_host = get_header_host(httpupgrade_opts.headers) || httpupgrade_opts.host;
		config.http_path = normalize_first(httpupgrade_opts.path);
		break;
	default:
		config.transport = network;
	}
}

function has_required_hysteria_bandwidth(config) {
	if (config?.type !== 'hysteria' ||
	    (hysteriaMbps(config.hysteria_up_mbps) && hysteriaMbps(config.hysteria_down_mbps)))
		return true;
	log(sprintf('Skipping Hysteria node with invalid upload/download speed: %s.',
		config.label || config.address || 'NULL'));
	return false;
}

// Mihomo maps are not native UCI values. Convert known plugin options to
// SIP003 arguments; reject unknown/nested maps instead of stringifying them.
function plugin_options(plugin, value) {
	if (value === null || type(value) === 'string')
		return value;
	if (type(value) !== 'object')
		die('Invalid Shadowsocks plugin options');
	const aliases = plugin === 'obfs-local' ? { mode: 'obfs', host: 'obfs-host' } :
		plugin === 'v2ray-plugin' ? { mode: 'mode', tls: 'tls', host: 'host', path: 'path', mux: 'mux' } : null;
	if (!aliases)
		die('Unsupported Shadowsocks plugin options');
	let options = [];
	for (let key, option in value) {
		if (!(key in aliases) || !(type(option) in ['string', 'bool', 'int', 'double']))
			die('Invalid Shadowsocks plugin option');
		if ((key === 'tls' && type(option) !== 'bool') ||
		    (key in ['host', 'path', 'mode'] && type(option) !== 'string') ||
		    (key === 'mode' && !(option in (plugin === 'obfs-local' ? ['http', 'tls'] : ['websocket', 'quic']))) ||
		    (key === 'mux' && type(option) !== 'bool' && !match(`${option}`, /^[0-9]+$/)))
			die('Invalid Shadowsocks plugin option value');
		if (key === 'mux' && type(option) === 'bool')
			option = option ? '1' : '0';
		if (option === false)
			continue;
		if (option === true)
			push(options, aliases[key]);
		else {
			const escaped = replace(`${option}`, /[\\\\;=]/g, (character) => '\\' + character);
			push(options, aliases[key] + '=' + escaped);
		}
	}
	return join(';', options);
}

function parse_mihomo_smux(value) {
	if (value === null)
		return {};
	if (type(value) !== 'object')
		return null;

	const result = {};
	const bool_value = (key) => {
		if (!(key in value))
			return null;
		const item = value[key];
		if (item === true)
			return '1';
		if (item === false || item === 'false' || item === 'off')
			return '0';
		return null;
	};
	const number_value = (key) => {
		if (!(key in value))
			return null;
		const item = value[key];
		if (!(type(item) in ['int', 'double']) || !(item >= 0 && item <= 2147483647) || item != int(item))
			return null;
		return to_string(item);
	};

	if (!('enabled' in value))
		return null;
	const enabled = bool_value('enabled');
	if (enabled === null)
		return null;
	result.multiplex = enabled;
	if (enabled === '0')
		return result;
	if ('protocol' in value) {
		if (type(value.protocol) !== 'string' || !(value.protocol in ['smux', 'yamux', 'h2mux']))
			return null;
		result.multiplex_protocol = value.protocol;
	}
	for (let source, target in {
		'max-connections': 'multiplex_max_connections',
		'min-streams': 'multiplex_min_streams',
		'max-streams': 'multiplex_max_streams'
	}) {
		if (source in value) {
			const item = number_value(source);
			if (item === null)
				return null;
			result[target] = item;
		}
	}
	if ('padding' in value) {
		const item = bool_value('padding');
		if (item === null)
			return null;
		result.multiplex_padding = item;
	}
	if ('brutal-opts' in value) {
		const brutal = value['brutal-opts'];
		if (type(brutal) !== 'object')
			return null;
		if (!('enabled' in brutal))
			return null;
		let item = brutal.enabled;
		if (item === true)
			result.multiplex_brutal = '1';
		else if (item === false || item === 'false' || item === 'off')
			result.multiplex_brutal = '0';
		else
			return null;
		for (let source, target in { up: 'multiplex_brutal_up', down: 'multiplex_brutal_down' }) {
			if (source in brutal) {
				item = brutal[source];
				if (!((type(item) === 'string' && match(item, /^([0-9]+|[0-9]+[ 	]*([KMGT]?)[Bb]ps)$/)) ||
				      (type(item) === 'int' && item >= 0)))
					return null;
				result[target] = to_string(item);
			}
		}
	}
	if ('only-tcp' in value) {
		const only_tcp = value['only-tcp'];
		/* sing-box has no equivalent; reject enabled only-tcp rather than
		 * silently broadening its UDP semantics. */
		if (only_tcp === true || only_tcp === 'true' || only_tcp === 'on')
			return null;
		if (!(only_tcp === false || only_tcp === 'false' || only_tcp === 'off'))
			return null;
	}
	return result;
}

/* Mihomo StringToBps uses integer coefficients and decimal K/M/G/T prefixes;
 * b/B distinguish bits/bytes. HomeProxy stores integral Mbps (signed 32-bit).
 * Reject fractional Mbps and overflow instead of changing the requested rate.
 * Source: MetaCubeX/mihomo common/utils/mbps.go. */
function mihomo_bandwidth_mbps(value) {
	if (type(value) === 'int')
		return (value >= 0 && value <= 2147483647) ? to_string(value) : null;
	if (type(value) !== 'string')
		return null;
	if (match(value, /^\+?[0-9]+$/)) {
		const number = int(value);
		return (number >= 0 && number <= 2147483647) ? to_string(number) : null;
	}
	const parts = match(value, /^([0-9]+)[ 	\r\n\f]*([KMGT]?)([Bb])ps$/);
	if (!parts)
		return null;
	let multiplier = 1;
	switch (parts[2]) {
	case 'K': multiplier = 1000; break;
	case 'M': multiplier = 1000000; break;
	case 'G': multiplier = 1000000000; break;
	case 'T': multiplier = 1000000000000; break;
	}
	if (parts[3] === 'B')
		multiplier *= 8;
	const number = int(parts[1]);
	/* Bound the product before multiplying, including on 32-bit targets. */
	if (!(number >= 0 && number <= 2147483647 * 1000000.0 / multiplier))
		return null;
	const bits = number * multiplier;
	if (bits % 1000000)
		return null;
	return to_string(bits / 1000000);
}

function parse_mihomo_speed(value) {
	return (value === null || value === '') ? null : mihomo_bandwidth_mbps(value);
}

function parse_mihomo_proxy(proxy) {
	if (type(proxy) !== 'object')
		return null;

	let config;
	let hysteria_up_mbps, hysteria_down_mbps;
	if (proxy.type in ['hysteria', 'hysteria2']) {
		hysteria_up_mbps = parse_mihomo_speed(proxy.up);
		hysteria_down_mbps = parse_mihomo_speed(proxy.down);
		/* HY2 omitted/zero rates select automatic congestion control. Explicit
		 * malformed or nonintegral rates must not silently select that mode.
		 * HY1 requires both rates to be strictly positive. */
		if ((proxy.up !== null && proxy.up !== '' && hysteria_up_mbps === null) ||
		    (proxy.down !== null && proxy.down !== '' && hysteria_down_mbps === null) ||
		    (proxy.type === 'hysteria' &&
		     (!(int(hysteria_up_mbps) > 0) || !(int(hysteria_down_mbps) > 0))))
			return null;
	}
	const smux = ('smux' in proxy) ? parse_mihomo_smux(proxy.smux) : {};
	if (smux === null)
		return null;
	// Never interpret an unrecognized TLS request as plaintext.
	let tls = proxy.tls;
	if (tls !== null && type(tls) !== 'bool' && proxy.type in
	    ['http', 'vmess', 'vless', 'socks', 'socks5', 'socks4', 'socks4a']) {
		if (type(tls) === 'string') tls = lc(trim(tls));
		if (tls in [1, '1', 'true', 'yes', 'on']) tls = true;
		else if (tls in [0, '0', 'false', 'no', 'off']) tls = false;
		else return null;
	}
	const tls_sni = proxy.servername || proxy.sni;
	const tls_fingerprint = proxy['client-fingerprint'] || proxy.fingerprint;
	const tls_insecure = (proxy['skip-cert-verify'] === true || proxy.insecure === '1' || proxy.allowInsecure === true || proxy.allowInsecure === '1') ? '1'
		: (proxy['skip-cert-verify'] === false || proxy.insecure === '0' || proxy.allowInsecure === false || proxy.allowInsecure === '0') ? '0'
		: null;

	switch (proxy.type) {
	case 'anytls': {
		let anytls_fp = proxy['client-fingerprint'];
		if (anytls_fp === null)
			anytls_fp = proxy.fingerprint;
		anytls_fp = to_string(anytls_fp);
		if (anytls_fp === 'none' || anytls_fp === 'disable' || anytls_fp === 'disabled')
			anytls_fp = null;
		else if (!has_value(anytls_fp))
			anytls_fp = 'chrome';
		config = {
			label: proxy.name,
			type: 'anytls',
			address: proxy.server,
			port: to_string(proxy.port),
			password: proxy.password,
			tls: '1',
			tls_sni: tls_sni || proxy.peer,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure,
			tls_utls: sing_features.with_utls ? anytls_fp : null,
			anytls_idle_session_check_interval: to_string(proxy['idle-session-check-interval']),
			anytls_idle_session_timeout: to_string(proxy['idle-session-timeout']),
			anytls_min_idle_session: to_string(proxy['min-idle-session']),
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	}
	case 'vmess':
		config = {
			label: proxy.name,
			type: 'vmess',
			address: proxy.server,
			port: to_string(proxy.port),
			uuid: proxy.uuid,
			vmess_alterid: has_value(proxy.alterId) ? to_string(proxy.alterId) : null,
			vmess_encrypt: proxy.cipher,
			packet_encoding: proxy['packet-encoding'],
			tls: (tls === true) ? '1' : '0',
			tls_sni,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure: tls === true ? parse_vmess_insecure(proxy['skip-cert-verify'],
				proxy.insecure, proxy.allowInsecure) : '0',
			tls_utls: sing_features.with_utls ? tls_fingerprint : null,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		apply_transport_opts(config, proxy);
		break;
	case 'hysteria2':
		if (!sing_features.with_quic) {
			log_missing_quic(proxy.type, proxy.name || proxy.server);
			return null;
		}
		config = {
			label: proxy.name,
			type: 'hysteria2',
			address: proxy.server,
			port: to_string(proxy.port),
			password: proxy.password,
			hysteria_hopping_port: normalize_mihomo_ports(proxy.ports),
			hysteria_down_mbps,
			hysteria_up_mbps,
			hysteria_obfs_type: proxy.obfs,
			hysteria_obfs_password: proxy['obfs-password'],
			tls: '1',
			tls_sni,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	case 'hysteria':
		if (!sing_features.with_quic) {
			log_missing_quic(proxy.type, proxy.name || proxy.server);
			return null;
		}
		config = {
			label: proxy.name,
			type: 'hysteria',
			address: proxy.server,
			port: to_string(proxy.port),
			hysteria_hopping_port: normalize_mihomo_ports(proxy.ports),
			hysteria_auth_type: proxy['auth-str'] ? 'string' : (proxy.auth ? 'base64' : null),
			hysteria_auth_payload: proxy['auth-str'] || proxy.auth,
			hysteria_obfs_password: proxy.obfs,
			hysteria_down_mbps,
			hysteria_up_mbps,
			tls: '1',
			tls_sni,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	case 'vless':
		config = {
			label: proxy.name,
			type: 'vless',
			address: proxy.server,
			port: to_string(proxy.port),
			uuid: proxy.uuid,
			vless_flow: proxy.flow,
			packet_encoding: proxy['packet-encoding'],
			tls: (tls === true || proxy['reality-opts']) ? '1' : '0',
			tls_sni,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure,
			tls_utls: sing_features.with_utls ? tls_fingerprint : null,
			tls_reality: proxy['reality-opts'] ? '1' : '0',
			tls_reality_public_key: proxy['reality-opts'] ? proxy['reality-opts']['public-key'] : null,
			tls_reality_short_id: proxy['reality-opts'] ? proxy['reality-opts']['short-id'] : null,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		apply_transport_opts(config, proxy);
		break;
	case 'trojan':
		config = {
			label: proxy.name,
			type: 'trojan',
			address: proxy.server,
			port: to_string(proxy.port),
			password: proxy.password,
			tls: (proxy.tls === false) ? '0' : '1',
			tls_sni,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure,
			tls_utls: sing_features.with_utls ? tls_fingerprint : null,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		apply_transport_opts(config, proxy);
		break;
	case 'ss': {
		let ss_plugin = proxy.plugin;
		if (ss_plugin === 'simple-obfs')
			ss_plugin = 'obfs-local';
		config = {
			label: proxy.name,
			type: 'shadowsocks',
			address: proxy.server,
			port: to_string(proxy.port),
			shadowsocks_encrypt_method: proxy.cipher,
			password: proxy.password,
			shadowsocks_plugin: ss_plugin,
			shadowsocks_plugin_opts: plugin_options(ss_plugin, proxy['plugin-opts']),
			udp_over_tcp: bool_to_uci(proxy['udp-over-tcp']),
			udp_over_tcp_version: to_string(proxy['udp-over-tcp-version']),
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	}
	case 'ssr':
		log(sprintf('Skipping unsupported ssr node: %s.', proxy.name || proxy.server));
		return null;
	case 'socks5':
	case 'socks':
	case 'socks4':
	case 'socks4a':
		/* sing-box SOCKS has no TLS transport; never downgrade credentials. */
		if (tls === true) {
			log(sprintf('Skipping unsupported SOCKS TLS node: %s.', proxy.name || proxy.server));
			return null;
		}
		config = {
			label: proxy.name,
			type: 'socks',
			address: proxy.server,
			port: to_string(proxy.port),
			username: proxy.username,
			password: proxy.password,
			socks_version: (proxy.type === 'socks4a') ? '4a' : ((proxy.type === 'socks4') ? '4' : '5'),
			tls: '0',
			tls_sni,
			tls_insecure,
			tls_utls: sing_features.with_utls ? tls_fingerprint : null,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	case 'http':
		config = {
			label: proxy.name,
			type: 'http',
			address: proxy.server,
			port: to_string(proxy.port),
			username: proxy.username,
			password: proxy.password,
			tls: (tls === true) ? '1' : '0',
			tls_sni,
			tls_insecure,
			tls_utls: sing_features.with_utls ? tls_fingerprint : null,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	case 'tuic': {
		if (!sing_features.with_quic) {
			log_missing_quic(proxy.type, proxy.name || proxy.server);
			return null;
		}
		let tuic_heartbeat = proxy['heartbeat-interval'];
		if (has_value(tuic_heartbeat)) {
			tuic_heartbeat = int(tuic_heartbeat);
			if (tuic_heartbeat >= 1000)
				tuic_heartbeat = int(tuic_heartbeat / 1000);
		}
		config = {
			label: proxy.name,
			type: 'tuic',
			address: proxy.server,
			port: to_string(proxy.port),
			uuid: proxy.uuid,
			password: proxy.password || proxy.token,
			tuic_congestion_control: proxy['congestion-controller'],
			tuic_udp_relay_mode: proxy['udp-relay-mode'],
			tuic_udp_over_stream: bool_to_uci(proxy['udp-over-stream']),
			tuic_enable_zero_rtt: bool_to_uci(proxy['zero-rtt-handshake']),
			tuic_heartbeat: has_value(tuic_heartbeat) ? to_string(tuic_heartbeat) : null,
			tls: '1',
			tls_sni: proxy['disable-sni'] ? null : tls_sni,
			tls_alpn: normalize_alpn(proxy.alpn),
			tls_insecure,
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	}
	case 'ssh':
		config = {
			label: proxy.name,
			type: 'ssh',
			address: proxy.server,
			port: to_string(proxy.port),
			username: proxy.username,
			password: proxy.password,
			ssh_client_version: proxy['client-version'],
			ssh_host_key: normalize_list(proxy['host-key']),
			ssh_host_key_algo: normalize_list(proxy['host-key-algorithms']),
			ssh_priv_key: normalize_list(proxy['private-key']),
			ssh_priv_key_pp: proxy['private-key-passphrase'],
			tcp_fast_open: (proxy.tfo === true) ? '1' : null
		};
		break;
	case 'wireguard': {
		// renderEndpoint uses the userspace stack, just like the node editor.
		if (!sing_features.with_wireguard || !sing_features.with_gvisor) {
			log('Skipping WireGuard node without sing-box WireGuard and gVisor support.');
			return null;
		}
		for (let key in [proxy['private-key'], proxy['public-key']])
			if (type(key) !== 'string' || !match(key, /^[A-Za-z0-9+\/]{43}=$/))
				return null;

		// Mihomo also accepts bare local IPs; sing-box expects prefixes.
		const wg_addresses = [];
		for (let field in ['ip', 'ipv6']) {
			const value = proxy[field];
			if (!has_value(value)) continue;
			const bits = field === 'ip' ? 32 : 128;
			const parts = type(value) === 'string' && match(value, /^([^\/]+)(\/([0-9]{1,3}))?$/);
			if (!parts || length(iptoarr(parts[1])) * 8 !== bits || (parts[2] && int(parts[3], 10) > bits))
				return null;
			push(wg_addresses, parts[2] ? value : `${value}/${bits}`);
		}
		if (!length(wg_addresses)) return null;
		config = {
			label: proxy.name,
			type: 'wireguard',
			address: proxy.server,
			port: to_string(proxy.port),
			wireguard_local_address: wg_addresses,
			wireguard_private_key: proxy['private-key'],
			wireguard_peer_public_key: proxy['public-key'],
			wireguard_pre_shared_key: proxy['pre-shared-key'],
			wireguard_reserved: normalize_list(proxy.reserved),
			wireguard_mtu: to_string(proxy.mtu),
			wireguard_persistent_keepalive_interval: to_string(proxy['persistent-keepalive'] || proxy['persistent-keepalive-interval'] || proxy.keepalive)
		};
		break;
	}
	default:
		return null;
	}

	if (!isEmpty(config)) {
		if (length(smux) && !(config.type in ['shadowsocks', 'trojan', 'vless', 'vmess']))
			return smux.multiplex === '0' ? config : null;
		for (let option, value in smux) {
			if (option in ['multiplex_brutal_up', 'multiplex_brutal_down']) {
				const bandwidth = mihomo_bandwidth_mbps(value);
				if (bandwidth === null)
					return null;
				value = bandwidth;
			}
			config[option] = value;
		}
	}
	return config;
}

// Scope native validation results to this update, with a bounded cache.
const checked_values = {};
let checked_count = 0;
function validate_subscription_value(datatype, value) {
	const key = sprintf('%J', [datatype, value]);
	if (key in checked_values)
		return checked_values[key];
	const valid = validation(datatype, value);
	if (checked_count < 4096) {
		checked_values[key] = valid;
		checked_count++;
	}
	return valid;
}

const parse_subscription_url = url => parseURL(url, validate_subscription_value);
function parse_uri(uri) {
	let config, url, params;

	if (type(uri) === 'object') {
		if (uri.nodetype === 'mihomo') {
			config = parse_mihomo_proxy(uri);
		} else if (uri.nodetype === 'sip008') {
			/* https://shadowsocks.org/guide/sip008.html */
			config = {
				label: uri.remarks,
				type: 'shadowsocks',
				address: uri.server,
				port: uri.server_port,
				shadowsocks_encrypt_method: uri.method,
				password: uri.password,
				shadowsocks_plugin: uri.plugin,
				shadowsocks_plugin_opts: uri.plugin_opts
			};
		}
	} else if (type(uri) === 'string') {
		uri = split(trim(uri), '://', 2);
		if (length(uri) !== 2 || !uri[1])
			return null;
		uri[0] = lc(uri[0]);

		switch (uri[0]) {
	case 'anytls':
		/* https://github.com/anytls/anytls-go/blob/v0.0.8/docs/uri_scheme.md */
		url = parse_subscription_url('http://' + uri[1]) || {};
		params = url.searchParams || {};
		let anytls_fp = params.fp || params.fingerprint;
		if (anytls_fp === 'none' || anytls_fp === 'disable' || anytls_fp === 'disabled')
			anytls_fp = null;
		else if (!has_value(anytls_fp))
			anytls_fp = 'chrome';

		config = {
			label: url.hash ? urldecode(url.hash) : null,
			type: 'anytls',
			address: url.hostname,
			port: url.port,
			password: urldecode(url.username),
			tls: '1',
			tls_insecure: (params.insecure === '1' || params.allowInsecure === '1') ? '1' : '0',
			tls_sni: params.sni,
			tls_utls: sing_features.with_utls ? anytls_fp : null
		};

		break;
		case 'http':
		case 'https':
			url = parse_subscription_url(uri[0] + '://' + uri[1]) || {};

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'http',
				address: url.hostname,
				port: url.port || ((uri[0] === 'https') ? '443' : '80'),
				username: url.username ? urldecode(url.username) : null,
				password: url.password ? urldecode(url.password) : null,
				tls: (uri[0] === 'https') ? '1' : '0'
			};

			break;
		case 'hysteria':
			/* https://github.com/HyNetwork/hysteria/wiki/URI-Scheme */
			url = parse_subscription_url('http://' + uri[1]) || {};
			params = url.searchParams || {};

			if (!sing_features.with_quic || (params.protocol && params.protocol !== 'udp')) {
				if (!sing_features.with_quic)
					log_missing_quic(uri[0], urldecode(url.hash) || url.hostname);
				else
					log(sprintf('Skipping unsupported %s node: %s.', uri[0], urldecode(url.hash) || url.hostname));

				return null;
			}

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'hysteria',
				address: url.hostname,
				port: url.port,
				hysteria_hopping_port: normalize_hysteria_hopping_port(params.mport),
				hysteria_auth_type: params.auth ? 'string' : null,
				hysteria_auth_payload: params.auth,
				hysteria_obfs_password: params.obfsParam,
				hysteria_down_mbps: params.downmbps,
				hysteria_up_mbps: params.upmbps,
				tls: '1',
				tls_insecure: (params.insecure === '1' || params.allowInsecure === '1') ? '1' : '0',
				tls_sni: params.peer,
				tls_alpn: normalize_alpn(params.alpn)
			};

			break;
		case 'hysteria2':
		case 'hy2':
			/* https://v2.hysteria.network/docs/developers/URI-Scheme/ */
			url = parse_subscription_url(uri[0] + '://' + uri[1]) || {};
			params = url.searchParams || {};

			if (!sing_features.with_quic) {
				log_missing_quic(uri[0], urldecode(url.hash) || url.hostname);
				return null;
			}

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'hysteria2',
				address: url.hostname,
				port: url.port || '443',
				password: url.username ? (
					urldecode(url.username + (url.password ? (':' + url.password) : ''))
				) : null,
				hysteria_hopping_port: normalize_hysteria_hopping_port(params.mport),
				hysteria_obfs_type: params.obfs,
				hysteria_obfs_password: params['obfs-password'],
				tls: '1',
				tls_insecure: (params.insecure === '1' || params.allowInsecure === '1') ? '1' : '0',
				tls_sni: params.sni
			};

			break;
		case 'socks':
		case 'socks4':
		case 'socks4a':
		case 'socks5':
		case 'socks5h':
			url = parse_subscription_url('http://' + uri[1]) || {};

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'socks',
				address: url.hostname,
				port: url.port,
				username: url.username ? urldecode(url.username) : null,
				password: url.password ? urldecode(url.password) : null,
				socks_version: (uri[0] === 'socks4a') ? '4a' : ((uri[0] === 'socks4') ? '4' : '5')
			};

			break;
		case 'ss':
			/* SIP002 format https://shadowsocks.org/doc/sip002.html */
			url = parse_subscription_url('http://' + uri[1]) || {};

			let ss_userinfo = {};
			if (url.username && url.password)
				/* User info encoded with URIComponent */
				ss_userinfo = [url.username, urldecode(url.password)];
			else if (url.username)
				/* User info encoded with base64 */
				ss_userinfo = split(decodeBase64Str(urldecode(url.username)), ':', 2);

			let ss_plugin, ss_plugin_opts;
			if (url.search && url.searchParams.plugin) {
				const ss_plugin_info = split(url.searchParams.plugin, ';', 2);
				ss_plugin = ss_plugin_info[0];
				if (ss_plugin === 'simple-obfs')
					/* Fix non-standard plugin name */
					ss_plugin = 'obfs-local';
				ss_plugin_opts = ss_plugin_info[1];
			}

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'shadowsocks',
				address: url.hostname,
				port: url.port,
				shadowsocks_encrypt_method: ss_userinfo[0],
				password: ss_userinfo[1],
				shadowsocks_plugin: ss_plugin,
				shadowsocks_plugin_opts: ss_plugin_opts
			};

			break;
		case 'trojan':
			/* https://p4gefau1t.github.io/trojan-go/developer/url/ */
			url = parse_subscription_url('http://' + uri[1]) || {};
			params = url.searchParams || {};

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'trojan',
				address: url.hostname,
				port: url.port,
				password: url.username ? urldecode(url.username) : null,
				transport: (params.type !== 'tcp') ? params.type : null,
				tls: '1',
				tls_insecure: (params.insecure === '1' || params.allowInsecure === '1') ? '1' : '0',
				tls_sni: params.sni,
				tls_alpn: params.alpn ? split(params.alpn, ',') : null,
				tls_utls: sing_features.with_utls ? params.fp : null,
				...parseECHConfig(params.ech, validate_subscription_value)
			};
			switch(params.type) {
			case 'grpc':
				config.grpc_servicename = params.serviceName;
				break;
			case 'http':
				config.http_host = params.host ? split(params.host, ',') : null;
				config.http_path = params.path ? params.path : null;
				break;
			case 'httpupgrade':
				config.httpupgrade_host = params.host ? params.host : null;
				config.http_path = params.path ? params.path : null;
				break;
			case 'ws':
				config.ws_host = params.host ? params.host : null;
				config.ws_path = params.path ? params.path : null;
				break;
			}

			break;
		case 'tuic':
			/* https://github.com/daeuniverse/dae/discussions/182 */
			url = parse_subscription_url('http://' + uri[1]) || {};
			params = url.searchParams || {};

			if (!sing_features.with_quic) {
				log_missing_quic(uri[0], urldecode(url.hash) || url.hostname);

				return null;
			}

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'tuic',
				address: url.hostname,
				port: url.port,
				uuid: url.username,
				password: url.password ? urldecode(url.password) : null,
				tuic_congestion_control: params.congestion_control,
				tuic_udp_relay_mode: params.udp_relay_mode,
				tls: '1',
				tls_insecure: (params.insecure === '1' || params.allowInsecure === '1') ? '1' : '0',
				tls_sni: params.sni,
				tls_alpn: params.alpn ? split(params.alpn, ',') : null,
			};

			break;
		case 'vless':
			/* https://github.com/XTLS/Xray-core/discussions/716 */
			url = parse_subscription_url('http://' + uri[1]) || {};
			params = url.searchParams || {};

			/* Unsupported protocol */
			if (params.type === 'kcp') {
				log(sprintf('Skipping unsupported %s node: %s.', uri[0], urldecode(url.hash) || url.hostname));
				return null;
			} else if (params.type === 'quic' && ((params.quicSecurity && params.quicSecurity !== 'none') || !sing_features.with_quic)) {
				if (!sing_features.with_quic)
					log_missing_quic(uri[0], urldecode(url.hash) || url.hostname);
				else
					log(sprintf('Skipping unsupported %s node: %s.', uri[0], urldecode(url.hash) || url.hostname));

				return null;
			}

			config = {
				label: url.hash ? urldecode(url.hash) : null,
				type: 'vless',
				address: url.hostname,
				port: url.port,
				uuid: url.username,
				transport: (params.type !== 'tcp') ? params.type : null,
				tls: (params.security in ['tls', 'xtls', 'reality']) ? '1' : '0',
				tls_insecure: (params.insecure === '1' || params.allowInsecure === '1') ? '1' : '0',
				tls_sni: params.sni,
				tls_alpn: params.alpn ? split(params.alpn, ',') : null,
				tls_reality: (params.security === 'reality') ? '1' : '0',
				tls_reality_public_key: params.pbk ? urldecode(params.pbk) : null,
				tls_reality_short_id: params.sid,
				tls_utls: sing_features.with_utls ? params.fp : null,
				vless_flow: (params.security in ['tls', 'reality']) ? params.flow : null,
				...parseECHConfig(params.ech, validate_subscription_value)
			};
			switch(params.type) {
			case 'grpc':
				config.grpc_servicename = params.serviceName;
				break;
			case 'http':
			case 'tcp':
				if (params.type === 'http' || params.headerType === 'http') {
					config.transport = 'http';
					config.http_host = params.host ? split(params.host, ',') : null;
					config.http_path = params.path ? params.path : null;
				}
				break;
			case 'httpupgrade':
				config.httpupgrade_host = params.host ? params.host : null;
				config.http_path = params.path ? params.path : null;
				break;
			case 'ws':
				config.ws_host = params.host ? params.host : null;
				config.ws_path = params.path ? params.path : null;
				break;
			}

			break;
		case 'vmess':
			/* "Lovely" shadowrocket format */
			if (match(uri, /&/)) {
				log(sprintf('Skipping unsupported %s format.', uri[0]));
				return null;
			}

			/* https://github.com/2dust/v2rayN/wiki/Description-of-VMess-share-link */
			try {
				uri = json(decodeBase64Str(uri[1])) || {};
			} catch(e) {
				log(sprintf('Skipping unsupported %s format.', uri[0]));
				return null;
			}

			if (uri.v != '2') {
				log(sprintf('Skipping unsupported %s format.', uri[0]));
				return null;
			/* Unsupported protocol */
			} else if (uri.net === 'kcp') {
				log(sprintf('Skipping unsupported %s node: %s.', uri[0], uri.ps || uri.add));
				return null;
			} else if (uri.net === 'quic' && ((uri.type && uri.type !== 'none') || uri.path || !sing_features.with_quic)) {
				if (!sing_features.with_quic)
					log_missing_quic(uri[0], uri.ps || uri.add);
				else
					log(sprintf('Skipping unsupported %s node: %s.', uri[0], uri.ps || uri.add));

				return null;
			}
			/*
			 * https://www.v2fly.org/config/protocols/vmess.html#vmess-md5-%E8%AE%A4%E8%AF%81%E4%BF%A1%E6%81%AF-%E6%B7%98%E6%B1%B0%E6%9C%BA%E5%88%B6
			 * else if (uri.aid && int(uri.aid) !== 0) {
			 * 	log(sprintf('Skipping unsupported %s node: %s.', uri[0], uri.ps || uri.add));
			 * 	return null;
			 * }
			 */

			config = {
				label: uri.ps ? urldecode(uri.ps) : null,
				type: 'vmess',
				address: uri.add,
				port: to_string(uri.port),
				uuid: uri.id,
				vmess_alterid: to_string(uri.aid),
				vmess_encrypt: uri.scy || 'auto',
				vmess_global_padding: '1',
				transport: (uri.net !== 'tcp') ? uri.net : null,
				tls: (uri.tls === 'tls') ? '1' : '0',
				tls_insecure: uri.tls === 'tls' ? parse_vmess_insecure(uri.allowInsecure, uri.insecure) : '0',
				tls_sni: uri.sni || uri.host,
				tls_alpn: uri.alpn ? split(uri.alpn, ',') : null,
				tls_utls: sing_features.with_utls ? uri.fp : null,
				...parseECHConfig(uri.ech, validate_subscription_value)
			};
			switch (uri.net) {
			case 'grpc':
				config.grpc_servicename = uri.path;
				break;
			case 'h2':
			case 'tcp':
				if (uri.net === 'h2' || uri.type === 'http') {
					config.transport = 'http';
					config.http_host = uri.host ? split(uri.host, ',') : null;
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

		// Share links only: Mihomo has separate fields for early data.
		const early = config?.ws_path && match(config.ws_path, /^([^?]*)\?ed=([0-9]+)(&.*)?$/);
		if (early) {
			config.ws_path = early[1] + (early[3] ? '?' + substr(early[3], 1) : '');
			config.websocket_early_data_header = 'Sec-WebSocket-Protocol';
			config.websocket_early_data = early[2];
		}
	}

	if (!isEmpty(config)) {
		try {
			config.tls_utls = realityFingerprint(config, !!sing_features.with_utls);
		} catch (e) {
			log(sprintf('Skipping invalid REALITY node %s: %s', config.label || config.address, e.message));
			return null;
		}
		if (config.type in ['vless', 'vmess', 'trojan'] && config.transport === 'quic' && !sing_features.with_quic) {
			log_missing_quic(config.type, config.label || config.address);
			return null;
		}
		if (config.type in ['vless', 'vmess', 'trojan'] && !isEmpty(config.transport) &&
		    !(config.transport in ['tcp', 'http', 'ws', 'grpc', 'httpupgrade', 'quic'])) {
			log(sprintf('Skipping unsupported %s transport: %s (%s).', config.type, config.transport, config.label || config.address));
			return null;
		}
		// An incomplete same-label replacement would delete the stored UUID.
		if (config.type in ['tuic', 'vless', 'vmess'] &&
		    (type(config.uuid) !== 'string' || !trim(config.uuid)))
			return null;
		if (config.type === 'shadowsocks' &&
		    (!config.shadowsocks_encrypt_method ||
		     (config.shadowsocks_encrypt_method !== 'none' && (config.password === null || config.password === ''))))
			return null;
		if (config.type in ['trojan', 'anytls', 'hysteria2'] && isEmpty(config.password))
			return null;

		if (!has_required_hysteria_bandwidth(config) ||
		    (config.hysteria_hopping_port && !valid_hopping_ports(config.hysteria_hopping_port)))
			return null;

		if (config.address)
			config.address = replace(config.address, /\[|\]/g, '');

		if (!validate_subscription_value('host', config.address) || !validate_subscription_value('port', config.port)) {
			log(sprintf('Skipping invalid %s node: %s.', config.type, config.label || 'NULL'));
			return null;
		} else if (!config.label)
			config.label = (validate_subscription_value('ip6addr', config.address) ?
				`[${config.address}]` : config.address) + ':' + config.port;
	}

	return config;
}

// Scan only structural separators. A quote inside a plain scalar (don't)
// is literal, while doubled single quotes escape one another in YAML.
function yaml_separator(text, delimiter, start) {
	let depth = 0, quote = null, at_start = true;
	for (let i = start; i < length(text); i++) {
		const ch = substr(text, i, 1);
		if (quote) {
			if (quote === '"' && ch === '\\') i++;
			else if (ch === quote) {
				if (quote === "'" && substr(text, i + 1, 1) === "'") i++;
				else quote = null;
			}
			continue;
		}
		if (ch === ' ' || ch === '	') continue;
		if (ch === delimiter && (ch === '#' ? (!i || substr(text, i - 1, 1) in [' ', '	']) : !depth))
			return i;
		if (at_start && ch in ['"', "'"]) quote = ch;
		else if (ch === '{' || ch === '[') depth++;
		else if (ch === '}' || ch === ']') depth--;
		at_start = ch === ':' || ch === '[' || ch === '{' || ch === ',' || (!i && ch === '-');
	}
	return -1;
}

function yaml_split_flow(text) {
	let parts = [], start = 0, end;
	while ((end = yaml_separator(text, ',', start)) >= 0) {
		push(parts, trim(substr(text, start, end - start)));
		start = end + 1;
	}
	push(parts, trim(substr(text, start)));
	return parts;
}

function yaml_strip_comment(text) {
	if (index(text, '#') < 0) return text;
	const end = yaml_separator(text, '#', 0);
	return end < 0 ? text : trim(substr(text, 0, end));
}

function yaml_scalar(text) {
	text = trim(text);
	if (!text || match(text, /^[&*!|>]/)) return text ? null : {};
	if (substr(text, 0, 1) === '{' && substr(text, -1) === '}') {
		let object = {};
		const body = trim(substr(text, 1, length(text) - 2));
		if (!body) return object;
		for (let pair in yaml_split_flow(body)) {
			const colon = yaml_separator(pair, ':', 0);
			if (colon < 1) return null;
			let key = yaml_scalar(substr(pair, 0, colon));
			let value = yaml_scalar(substr(pair, colon + 1));
			if (type(key) !== 'string' || value === null) return null;
			object[key] = value;
		}
		return object;
	}
	if (substr(text, 0, 1) === '[' && substr(text, -1) === ']') {
		let values = [];
		const body = trim(substr(text, 1, length(text) - 2));
		if (!body) return values;
		for (let item in yaml_split_flow(body)) {
			let value = yaml_scalar(item);
			if (value === null) return null;
			push(values, value);
		}
		return values;
	}
	if (substr(text, 0, 1) === '"') {
		try { return json(text); } catch (e) { return null; }
	}
	if (substr(text, 0, 1) === "'") {
		if (substr(text, -1) !== "'") return null;
		return replace(substr(text, 1, length(text) - 2), /''/g, "'");
	}
	/* Keep this deliberately below full YAML: no tags, aliases or implicit dates. */
	if (text === 'true') return true;
	if (text === 'false') return false;
	if (text === 'null' || text === '~') return null;
	if (match(text, /^[-+]?[0-9]+$/)) return int(text);
	return text;
}

function parse_mihomo_yaml(text) {
	// Raw and Base64 link lists have no YAML header. Skip the byte-wise scanner.
	if (type(text) !== 'string' || index(text, 'proxies:') < 0)
		return null;

	let proxies = [], current = null, stack = [], root_indent = null, found = false;
	let proxy_item_indent = null, pending = false, after_scalar = false;
	for (let raw in split(replace(text, /\r/g, ''), '\n')) {
		let line = trim(raw);
		if (!line || substr(line, 0, 1) === '#') continue;
		let indent = length(match(raw, /^ */)[0]);
		if (after_scalar) {
			// A root scalar (e.g. port: 7890) cannot own indented node fields.
			if (indent !== root_indent || match(line, /^-(\s|$)/)) return null;
			break;
		}
		line = yaml_strip_comment(line);
		if (!found) {
			if (line === '---' || match(line, /^%YAML /)) continue;
			if (root_indent === null) root_indent = indent;
			found = indent === root_indent && line === 'proxies:';
			continue;
		}
		// A bare dash starts a mapping on the next indented line. Never
		// treat an unfinished item as a complete (shorter) subscription.
		if (pending) {
			if (indent <= proxy_item_indent || match(line, /^-(\s|$)/)) return null;
			pending = false;
			indent = proxy_item_indent;
			line = '- ' + line;
		}
		const item = match(line, /^-(\s|$)/);
		if (indent === root_indent && !item) {
			if (line === '...') break;
			// An unmarked proxy must not truncate an indentationless list.
			const sep = yaml_separator(line, ':', 0);
			if (sep < 1 || !match(substr(line, sep), /^:(\s|$)/)) return null;
			const section = yaml_scalar(substr(line, 0, sep));
			if (type(section) !== 'string' || section in ['name', 'type', 'server', 'proxies']) return null;
			if (sep + 1 === length(line)) break;
			after_scalar = true;
			continue;
		}
		if (indent < root_indent || (!item && (!current || indent <= proxy_item_indent)))
			return null;
		if (item && current && proxy_item_indent !== null && indent > proxy_item_indent) {
			while (length(stack) && indent <= stack[-1].indent) pop(stack);
			if (!length(stack)) return null;
			const entry = stack[-1];
			if (type(entry.parent[entry.key]) === 'object' && length(entry.parent[entry.key]) === 0)
				entry.parent[entry.key] = [];
			if (type(entry.parent[entry.key]) !== 'array') return null;
			const value = yaml_scalar(trim(replace(line, /^-\s+/, '')));
			if (value === null || type(value) === 'object') return null;
			push(entry.parent[entry.key], value);
			continue;
		}
		if (item) {
			if (proxy_item_indent !== null && indent !== proxy_item_indent) return null;
			proxy_item_indent = indent;
			if (line === '-') { pending = true; continue; }
			let value = trim(replace(line, /^-\s+/, ''));
			if (substr(value, 0, 1) === '{') {
				const object = yaml_scalar(value);
				if (type(object) === 'object' && length(object)) push(proxies, { ...object, nodetype: 'mihomo' });
				else return null;
				current = null;
				continue;
			}
			current = {};
			push(proxies, current);
			stack = [{ indent: indent, object: current }];
			line = value;
		}
		const colon = yaml_separator(line, ':', 0);
		if (colon < 1) return null;
		while (length(stack) && indent <= stack[-1].indent) pop(stack);
		const parent = length(stack) ? stack[-1].object : current;
		const key = yaml_scalar(substr(line, 0, colon));
		const value_text = trim(substr(line, colon + 1));
		if (type(key) !== 'string' || key in parent || match(value_text, /^[&*!|>]/)) return null;
		if (!value_text) {
			parent[key] = {};
			push(stack, { indent, object: parent[key], parent, key });
		} else {
			const value = yaml_scalar(value_text);
			if (value === null && !(value_text in ['null', '~'])) return null;
			parent[key] = value;
		}
	}
	if (pending) return null;
	for (let proxy in proxies) proxy.nodetype = 'mihomo';
	if (found && !length(proxies))
		log('Unsupported Mihomo YAML: no supported proxy mapping was found.');
	return length(proxies) ? proxies : null;
}

/* Compare persisted connection options, not labels or parser bookkeeping. */
function connection_key(node) {
	const options = [];
	for (let option in sort(keys(node))) {
		if (option === 'label' || option === 'subscription_source_label' ||
		    option === 'grouphash' || match(option, /^(\.|__)/) || !has_value(node[option]))
			continue;
		// Match the ALPN interpreted by the outbound renderer for old HY1 imports.
		const value = option_value(node.type === 'hysteria' && option === 'tls_alpn'
			? normalize_alpn(node[option]) : node[option]);
		// Legacy VMess imports omitted the explicit secure default.
		if (node.type === 'vmess' && option === 'tls_insecure' && value === '0')
			continue;
		push(options, [option, value]);
	}
	return node.grouphash + ':' + sprintf('%J', options);
}

function main() {
	const seen_urls = {};
	let failed_subscriptions = 0;
	for (let configured_url in subscription_urls) {
		const url = replace(configured_url, /#.*$/, '');
		if (seen_urls[url]) {
			log(sprintf('Skipping duplicate subscription group %s.', seen_urls[url]));
			continue;
		}
		// Subscription URLs can contain credentials in the path or query.
		const groupHash = md5(url);
		seen_urls[url] = groupHash;
		node_cache[groupHash] = {};
		reconcile_group[groupHash] = false;

		try {
			flush_log();
			const res = wGET(url, user_agent, update_proxy);
			if (isEmpty(res)) {
				log(sprintf('Failed to fetch resources from group %s.', groupHash));
				failed_subscriptions++;
				continue;
			}

			let nodes;
			try {
				const parsed = json(res);
				nodes = parsed?.servers || parsed;
				// A malformed SIP008 entry must not hide its valid siblings.
				if (type(nodes) !== 'array') nodes = [];
				for (let i, node in nodes) {
					if (type(node) === 'object' && node.server && node.method)
						node.nodetype = 'sip008';
					else if (type(node) === 'string' && !length(trim(node)))
						nodes[i] = null; // An empty JSON entry is not a separator line.
				}
			} catch(e) {
				nodes = parse_mihomo_yaml(res);
				if (isEmpty(nodes)) {
					// Identify raw links without dropping malformed nonblank siblings.
					if (match(res, /(^|\n)[ 	]*[A-Za-z][A-Za-z0-9+.-]*:\/\//))
						nodes = filter(split(res, '\n'), (line) => length(trim(line)) > 0);
					else {
						nodes = decodeBase64Str(res);
						const decoded_nodes = parse_mihomo_yaml(nodes);
						if (!isEmpty(decoded_nodes))
							nodes = decoded_nodes;
						else {
							// An all-blank feed is empty; keep legacy labels on real links.
							const lines = split(nodes || '', '\n');
							nodes = [];
							for (let line in lines)
								if (length(trim(line)))
									push(nodes, replace(line, / /g, '_'));
						}
					}
				}
			}

			let count = 0, parse_complete = true;
			const seen_configs = {}, first_by_label = {}, connections_by_label = {};
			for (let node in nodes) {
				try {
					// Only blank lines are ignorable, not malformed records or UCI sentinels.
					if (type(node) === 'string' && !length(trim(node)))
						continue;
					const config = parse_uri(node);
					if (isEmpty(config)) {
						parse_complete = false;
						continue;
					}

					const label = config.label;
					if (filter_check(label)) {
						log(sprintf('Skipping blacklist node: %s.', label));
						continue;
					}
					config.label = null;
					const confHash = md5(sprintf('%J', config));
					config.label = label;

					if (seen_configs[confHash])
						log(sprintf('Skipping duplicate node: %s.', config.label));
					else {
						if (config.tls === '1' && allow_insecure === '1')
							config.tls_insecure = '1';
						if (config.type in ['vless', 'vmess'] && isEmpty(config.packet_encoding))
							config.packet_encoding = packet_encoding;

						config.grouphash = groupHash;
						// Same-label rows that normalize to the same connection
						// (for example SIP008 ports as strings vs. numbers) are
						// duplicates, not independently distinguishable nodes.
						if (first_by_label[label]) {
							if (!connections_by_label[label])
								connections_by_label[label] = { [connection_key(first_by_label[label])]: true };
							const key = connection_key(config);
							if (connections_by_label[label][key]) {
								log(sprintf('Skipping duplicate node: %s.', label));
								continue;
							}
							connections_by_label[label][key] = true;
						} else
							first_by_label[label] = config;
						push(node_result, config);
						seen_configs[confHash] = true;

						count++;
					}
				} catch (e) {
					parse_complete = false;
					log_error(sprintf('Skipping an invalid node from group %s', groupHash), e);
				}
			}
			reconcile_group[groupHash] = parse_complete;
			if (!parse_complete || isEmpty(nodes))
				failed_subscriptions++;

			if (count == 0)
				log(sprintf('No valid node found in group %s.', groupHash));
			else
				log(sprintf('Successfully fetched %s nodes of total %s from group %s.', count, length(nodes), groupHash));
			if (!parse_complete)
				log(sprintf('Preserving unmatched existing nodes from group %s because part of the response could not be parsed.', groupHash));
		} catch (e) {
			failed_subscriptions++;
			log_error(sprintf('Failed to process subscription group %s', groupHash), e);
		}
	}

	if (isEmpty(node_result)) {
		log('Failed to update subscriptions: no valid node found.');
		return false;
	}

	/* Resolve current source-label identities before writes: a label hash may
	 * already belong to a renamed connection, even in a complete response. */
	const existing_ids = {}, existing_labels = {}, incoming_labels = {}, canonical_ids = {}, canonical_labels = {},
	      group_sizes = {}, legacy_ids = {},
	      existing_connections = {}, incoming_connections = {}, claimed = {};
	for (let node in node_result) {
		const key = node.grouphash + ':' + node.label;
		const canonical_id = canonical_ids[key] ||= md5(key);
		canonical_labels[canonical_id] = key;
		incoming_labels[key] = (incoming_labels[key] || 0) + 1;
		if (reconcile_group[node.grouphash] !== true) {
			const connection = connection_key(node);
			incoming_connections[connection] = (incoming_connections[connection] || 0) + 1;
		}
	}
	uci.foreach(uciconfig, ucinode, (cfg) => {
		existing_ids[cfg['.name']] = cfg;
		if (cfg.grouphash && node_cache[cfg.grouphash])
			group_sizes[cfg.grouphash] = (group_sizes[cfg.grouphash] || 0) + 1;
	});
	for (let id, cfg in existing_ids) {
		if (cfg.grouphash && node_cache[cfg.grouphash]) {
			const prefix = cfg.grouphash + ':';
			let label_key = prefix + (cfg.subscription_source_label || cfg.label);
			if (!cfg.subscription_source_label) {
				// Legacy display labels can be suffixed. Use the historical
				// ID to disambiguate them from literal source-label text.
				const display = match(cfg.label || '', /^(.*) \(([0-9]+)\)$/);
				if (display && id !== md5(label_key)) {
					const base = prefix + display[1];
					if (id === md5(base) || id === md5(base + ':' + display[2]))
						label_key = base;
					else if (incoming_labels[base] || canonical_labels[id]) {
						// Display suffixes were global, but ID occurrences
						// were group-local. Check only plausible old IDs.
						const candidates = legacy_ids[base] ||= { next: 2, ids: {} };
						const limit = min(int(display[2]), group_sizes[cfg.grouphash]);
						while (candidates.next <= limit)
							candidates.ids[md5(base + ':' + candidates.next++)] = true;
						if (candidates.ids[id])
							label_key = base;
					}
				}
				if (label_key === prefix + cfg.label && index(canonical_labels[id] || '', prefix) === 0)
					label_key = canonical_labels[id];
			}
			existing_labels[label_key] ||= [];
			push(existing_labels[label_key], id);
			if (reconcile_group[cfg.grouphash] !== true) {
				const key = connection_key(cfg);
				existing_connections[key] ||= [];
				push(existing_connections[key], id);
			}
		}
	}
	function claim(node, id) {
		node.__section_id = id;
		node.__identity_matched = true;
		claimed[id] = true;
	}
	/* A unique label retains its ID through credential changes. With duplicate
	 * labels, match the exact normalized connection within that label. */
	const duplicate_incoming = {}, duplicate_existing = {}, aliases = {};
	for (let node in node_result) {
		const label_key = node.grouphash + ':' + node.label;
		const candidates = existing_labels[label_key];
		if (!length(candidates))
			continue;
		if (incoming_labels[label_key] === 1 && length(candidates) === 1) {
			claim(node, candidates[0]);
			continue;
		}
		if (!duplicate_existing[label_key]) {
			const by_connection = duplicate_existing[label_key] = {};
			for (let id in candidates) {
				const key = connection_key(existing_ids[id]);
				by_connection[key] ||= [];
				push(by_connection[key], id);
			}
		}
		const key = connection_key(node);
		const incoming = duplicate_incoming[label_key] ||= {};
		incoming[key] = key in incoming ? null : node;
	}
	for (let label_key, nodes in duplicate_incoming) {
		for (let key, node in nodes) {
			const ids = duplicate_existing[label_key][key];
			if (!node || !length(ids))
				continue;
			if (length(ids) === 1) {
				claim(node, ids[0]);
			} else if (reconcile_group[node.grouphash] === true) {
				// Older imports could persist several IDs for a single
				// connection. Keep the canonical ID if present, otherwise
				// the first in UCI order, and redirect only proven aliases.
				const canonical = canonical_ids[label_key];
				const id = canonical in ids ? canonical : ids[0];
				claim(node, id);
				for (let alias in ids)
					if (alias !== id)
						aliases[alias] = id;
			}
		}
	}
	/* Partial groups may additionally match a unique unchanged connection. */
	for (let node in node_result) {
		if (reconcile_group[node.grouphash] === true || node.__identity_matched)
			continue;
		const key = connection_key(node), candidates = existing_connections[key];
		if (incoming_connections[key] !== 1 || length(candidates) !== 1 || claimed[candidates[0]])
			continue;
		claim(node, candidates[0]);
	}
	/* An incomplete feed cannot distinguish a new node from a replacement
	 * whose label and connection both changed. Adding it while retaining all
	 * unmatched old nodes grows the config without bound. Require every valid
	 * partial node to match before any writes (including label/URLTest helpers).
	 * Reject the whole unsaved transaction: no group can be partly applied and
	 * reported as success. First imports therefore require a complete feed. */
	for (let node in node_result) {
		if (reconcile_group[node.grouphash] !== true && !node.__identity_matched) {
			log(sprintf('Failed to update subscriptions: incomplete response contains unmatched nodes in group %s; keeping the existing configuration.', node.grouphash));
			return false;
		}
	}
	/* Allocate only after existing claims and the partial-feed gate. Preserve
	 * canonical IDs for unique labels; encode duplicates in a distinct ID
	 * format that cannot overlap with a literal label's hash. */
	for (let node in node_result) {
		if (!node.__identity_matched) {
			const count = incoming_labels[node.grouphash + ':' + node.label];
			const base = count === 1 ? canonical_ids[node.grouphash + ':' + node.label] :
				'dup_' + md5(sprintf('%J', [node.label, connection_key(node)]));
			let id = base, suffix = 2;
			if (existing_ids[id] && existing_ids[id].grouphash !== node.grouphash) {
				log('Failed to update subscriptions: node ID belongs to another source; keeping the existing configuration.');
				return false;
			}
			while (claimed[id] || existing_ids[id])
				id = base + '_' + suffix++;
			node.__section_id = id;
			claimed[id] = true;
		}
		node_cache[node.grouphash][node.__section_id] = node;
	}

	/* Abort before commit on any write failure, including shared helpers. */
	const writer = {
		foreach: (...args) => uci.foreach(...args),
		get: (...args) => uci.get(...args),
		get_first: (...args) => uci.get_first(...args),
		set: function(...args) {
			if (uci.set(...args) !== true)
				die('failed to set subscription UCI value');
			return true;
		},
		delete: function(...args) {
			if (uci.delete(...args) !== true)
				die('failed to delete subscription UCI value');
			return true;
		}
	};
	if (length(aliases)) {
		// Update only known node references, including inactive settings,
		// through the same checked cursor that will remove the old IDs.
		function remap(section, option, current) {
			if (type(current) === 'array') {
				let changed = false;
				const next = [], seen = {};
				for (let old in current) {
					const id = aliases[old] || old;
					changed ||= id !== old;
					if (!seen[id]) {
						seen[id] = true;
						push(next, id);
					}
				}
				if (changed)
					writer.set(uciconfig, section, option, next);
			} else if (aliases[current]) {
				writer.set(uciconfig, section, option, aliases[current]);
			}
		}
		const main = writer.get(uciconfig, ucimain, 'main_node');
		if (type(main) === 'string' && !(main in ['nil', 'urltest']))
			remap(ucimain, 'main_node', main);
		remap(ucimain, 'main_urltest_nodes', writer.get(uciconfig, ucimain, 'main_urltest_nodes'));
		writer.foreach(uciconfig, 'domain_route', (cfg) => {
			if (type(cfg.node) === 'string' && !(cfg.node in ['nil', 'urltest', 'tailscale']))
				remap(cfg['.name'], 'node', cfg.node);
			remap(cfg['.name'], 'urltest_nodes', cfg.urltest_nodes);
		});
	}
	// Keep unmatched nodes on empty or incomplete responses, not removed URLs.
	function preserveUnmatched(group) {
		return group in node_cache && (!length(node_cache[group]) || reconcile_group[group] !== true);
	}
	// Only preserved nodes are relabelled, so both passes can use the original snapshot.
	const label_state = synchronizeNodeLabels(writer, uciconfig, existing_ids, (cfg) =>
		!cfg.grouphash || (!claimed[cfg['.name']] && preserveUnmatched(cfg.grouphash)));
	const next_label_suffix = {};
	for (let node in node_result) {
		/* Display labels may be suffixed globally; identity stays group-local. */
		node.subscription_source_label = node.label;
		const cfg = existing_ids[node.__section_id];
		// Reserve existing display labels first so a feed reorder is a no-op.
		if (cfg?.subscription_source_label === node.label && cfg.label && !label_state.used[cfg.label]) {
			node.label = reserveUniqueLabel(label_state.used, cfg.label, node.__section_id, next_label_suffix);
			node.__label_reserved = true;
		}
	}
	for (let node in node_result)
		if (!node.__label_reserved)
			node.label = reserveUniqueLabel(label_state.used, node.label, node.__section_id, next_label_suffix);

	let added = 0, removed = 0, updated = label_state.changed;
	for (let id, cfg in existing_ids) {
		/* Nodes created by the user */
		if (!cfg.grouphash)
			continue;

		const next = node_cache[cfg.grouphash]?.[id];
		if (!next) {
			if (preserveUnmatched(cfg.grouphash))
				continue;
			writer.delete(uciconfig, id);
			removed++;

			log(sprintf('Removing node: %s.', cfg.label || id));
		} else {
			let changed = false;
			for (let option in keys(cfg))
				if (!match(option, /^\./) && (!(option in next) || next[option] === null)) {
					writer.delete(uciconfig, id, option);
					changed = true;
				}

			for (let option in keys(next))
				if (!match(option, /^__/) && next[option] !== null &&
				    !values_equal(cfg[option], next[option])) {
					writer.set(uciconfig, id, option, next[option]);
					changed = true;
				}

			if (changed)
				updated++;
		}
	}

	for (let node in node_result) {
		if (existing_ids[node.__section_id])
			continue;

		const nameHash = node.__section_id;
		writer.set(uciconfig, nameHash, 'node');
		for (let v in keys(node)) {
			if (!match(v, /^__/) && node[v] !== null)
				writer.set(uciconfig, nameHash, v, node[v]);
		}

		added++;
		log(sprintf('Adding node: %s.', node.label));
	}

	reconcileUrltestNodes(writer, uciconfig, (message) => log(message));

	const config_changed = !isEmpty(uci.changes(uciconfig));
	/* Reload reads committed UCI; a failed reload also restores persistence. */
	if (config_changed) {
		flush_log();
		const result = commit_subscription_changes();
		if (result !== true) return result;
	}

	log(sprintf('%s added, %s updated, %s removed.', added, updated, removed));
	if (failed_subscriptions) {
		log(sprintf('Failed to fully update subscriptions: %s subscription(s) failed. Valid nodes were processed; unmatched nodes from failed groups were preserved.', failed_subscriptions));
		if (config_changed) {
			log('Partial subscription update applied; returning partial-failure status 3.');
			return 3;
		}
		log('No subscription changes were applied; returning failure status 1.');
		return false;
	}
	log('Successfully updated subscriptions.');
}

if (!isEmpty(subscription_urls))
	try {
		// An empty/error capability reply is not a report of disabled tags.
		// Abort before fetching and reconciling (which deletes absent fields).
		const ubus = connect();
		sing_features = ubus?.call('luci.homeproxy', 'singbox_get_features', {});
		if (type(sing_features?.version) !== 'string' || !match(sing_features.version, /^[^[:space:]]+$/))
			die('sing-box capabilities are unknown; subscription configuration not changed');
		const result = call(main);
		flush_log();
		if (result in [3, 4, 5])
			exit(result);
		if (result === false)
			exit(1);
	} catch(e) {
		log_error('[FATAL ERROR] An error occurred during updating subscriptions', e);
		flush_log();
		exit(1);
	}
