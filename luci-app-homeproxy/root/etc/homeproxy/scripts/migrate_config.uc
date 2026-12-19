#!/usr/bin/ucode
/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2025 ImmortalWrt.org
 */

'use strict';

import { cursor } from 'uci';
import { chmod, chown, glob, lstat, mkdir, open, popen, readfile, rename, rmdir, stat, unlink, writefile } from 'fs';
import { HP_DIR, domainListPath, isEmpty, normalizeDomainList } from 'homeproxy';

function loadPackage(path, dir) {
	const c = cursor(dir);
	// Absolute-path loads bypass both the libuci delta and override search.
	if (!c || c.load(path) !== true)
		die('HomeProxy: failed to load configuration for migration.\n');
	return c;
}

function inodeMatches(a, b) {
	return a?.type === 'file' && b?.type === 'file' && a.inode === b.inode &&
		a.dev.major === b.dev.major && a.dev.minor === b.dev.minor;
}

function publishConfig(path, staged, before, after) {
	const fd = open(path, 'r');
	if (!fd || fd.lock('xn') !== true)
		die('HomeProxy: configuration is busy; retry the upgrade.\n');
	const file = stat(`/proc/self/fd/${fd.fileno()}`);
	if (!inodeMatches(file, lstat(path)) || fd.read('all') !== before)
		die('HomeProxy: configuration changed during migration; retry the upgrade.\n');
	const replacement = open(staged, 'r');
	if (!replacement || replacement.lock('xn') !== true ||
	    !chown(staged, file.uid, file.gid) || !chmod(staged, file.mode))
		die('HomeProxy: failed to preserve configuration permissions.\n');
	// rpcd Apply uses libuci's flock on the opened package inode. libuci
	// releases that lock BEFORE its rename. There is no pathname CAS:
	// a writer already past unlock can still rename between this final
	// check and our publication, and a waiter may have opened the old
	// inode before our rename. rpcd rollback's file copy is not locked.
	if (readfile(path) !== before || !inodeMatches(file, lstat(path)))
		die('HomeProxy: configuration changed during migration; retry the upgrade.\n');
	if (!rename(staged, path) || readfile(path) !== after)
		die('HomeProxy: failed to publish migrated UCI values.\n');
	replacement.close();
	fd.close();
}

function updateConfig(pkg, update) {
	const dir = '/etc/config', path = `${dir}/${pkg}`;
	const before = readfile(path);
	if (before === null)
		die('HomeProxy: failed to load configuration for migration.\n');
	// Keep staging on the same filesystem; unpublished config may contain credentials.
	const command = popen(`/bin/mktemp -d ${dir}/.homeproxy-upgrade.XXXXXX`, 'r');
	if (!command)
		die('HomeProxy: failed to create configuration staging.\n');
	const stage = trim(command.read('all') ?? '');
	if (command.close() !== 0 || !stage)
		die('HomeProxy: failed to create configuration staging.\n');
	const staged = `${stage}/${pkg}`;
	try {
		if (writefile(staged, before) !== length(before) || readfile(staged) !== before)
			die('HomeProxy: failed to stage configuration for migration.\n');
		const c = loadPackage(staged, stage);
		const verify = update(c);
		if (verify) {
			if (c.commit(pkg) !== true)
				die('HomeProxy: failed to commit migrated UCI values.\n');
			if (!verify(loadPackage(staged, stage)))
				die('HomeProxy: failed to verify migrated UCI values.\n');
			const after = readfile(staged);
			if (after === null)
				die('HomeProxy: failed to read migrated UCI values.\n');
			publishConfig(path, staged, before, after);
		}
	} catch (e) {
		unlink(staged);
		rmdir(stage);
		die(e.message);
	}
	unlink(staged);
	rmdir(stage);
}

function updateFirewall(c) {
	const pkg = 'firewall', section = 'homeproxy_input';
	const obsolete = ['homeproxy_pre', 'homeproxy_forward', 'homeproxy_post'];
	const options = {
		type: 'nftables', path: '/var/run/homeproxy/fw4_input.nft',
		position: 'chain-pre', chain: 'input'
	};
	function matches(c) {
		const value = c.get_all(pkg, section);
		if (value?.['.type'] !== 'include') return false;
		for (let key in keys(value))
			if (substr(key, 0, 1) !== '.' && !(key in options)) return false;
		for (let key in keys(options))
			if (value[key] !== options[key]) return false;
		return true;
	}
	function failed() { die('HomeProxy: failed to update firewall includes.\n'); }
	let changed = false;
	for (let old in obsolete) {
		if (c.get(pkg, old) === null) continue;
		if (c.delete(pkg, old) !== true) failed();
		changed = true;
	}
	if (!matches(c)) {
		if (c.get(pkg, section) !== null && c.delete(pkg, section) !== true) failed();
		if (c.set(pkg, section, 'include') !== true) failed();
		for (let key in keys(options))
			if (c.set(pkg, section, key, options[key]) !== true) failed();
		changed = true;
	}
	return changed ? actual => matches(actual) &&
		!length(filter(obsolete, old => actual.get(pkg, old) !== null)) : null;
}

if (ARGV[0] === 'firewall') {
	updateConfig('firewall', updateFirewall);
	exit(0);
}

/* Move user lists independently of UCI, including disabled or orphaned groups. */
function migrateDomainList(source, target) {
	if (!stat(source))
		return;
	if (!stat(`${HP_DIR}/diversion`) && !mkdir(`${HP_DIR}/diversion`))
		die('HomeProxy: failed to create the diversion directory.\n');

	if (stat(target)) {
		const current = readfile(target), previous = readfile(source);
		if (current === null || previous === null)
			die('HomeProxy: failed to read domain lists during migration.\n');
		/* Preserve both lists when a restored backup contains old and new paths. */
		const merged = normalizeDomainList(current + '\n' + previous);
		const content = length(merged) ? join('\n', merged) + '\n' : '';
		const temporary = target + '.new';
		/* The buffered write count alone does not verify the staging file. */
		if (writefile(temporary, content) !== length(content) ||
		    readfile(temporary) !== content || !rename(temporary, target)) {
			unlink(temporary);
			die('HomeProxy: failed to merge domain lists during migration.\n');
		}
		if (!unlink(source))
			die('HomeProxy: failed to remove a migrated domain list.\n');
	} else if (!rename(source, target)) {
		die('HomeProxy: failed to move a domain list.\n');
	}
}

migrateDomainList(`${HP_DIR}/resources/direct_list.txt`, domainListPath('direct'));
migrateDomainList(`${HP_DIR}/resources/proxy_list.txt`, domainListPath('proxy'));
for (let path in glob(`${HP_DIR}/resources/diversion/*.txt`))
	migrateDomainList(path, `${HP_DIR}/diversion/${substr(path, length(`${HP_DIR}/resources/diversion/`))}`);
rmdir(`${HP_DIR}/resources/diversion`);

function updateHomeproxy(uci) {
	const uciconfig = 'homeproxy';
	const changed = {};

	function setOption(...args) {
		if (uci.set(...args) !== true)
			die('HomeProxy: failed to set a migrated UCI value.\n');
		changed[`${args[1]}.${length(args) === 4 ? args[2] : ''}`] =
			[args[1], length(args) === 4 ? args[2] : null, args[length(args) - 1]];
	}

	function deleteOption(...args) {
		if (uci.delete(...args) !== true)
			die('HomeProxy: failed to delete a migrated UCI value.\n');
		changed[`${args[1]}.${args[2]}`] = [args[1], args[2], null];
	}

	const stockCommonPort = '22,53,80,143,443,465,587,853,873,993,995,5222,8080,8443,9418';
	const previousCommonPort = '20,21,22,25,53,80,110,119,123,143,389,443,465,514,563,587,636,853,873,989,990,993,995,1194,1883,3306,3389,5222,5432,5671,5672,5900,6379,6443,6514,8080,8443,8883,9418';

	function setDefault(section, option, value) {
		if (uci.get(uciconfig, section, option) === null)
			setOption(uciconfig, section, option, value);
	}

	function deleteOptions(section, options) {
		for (let option in options)
			if (uci.get(uciconfig, section, option) !== null)
				deleteOption(uciconfig, section, option);
	}

	function migrateOption(section, oldOption, newOption) {
		const oldValue = uci.get(uciconfig, section, oldOption);
		if (oldValue === null)
			return;
		if (uci.get(uciconfig, section, newOption) === null)
			setOption(uciconfig, section, newOption, oldValue);
		deleteOption(uciconfig, section, oldOption);
	}

	function moveOption(sourceSection, sourceOption, targetSection, targetOption) {
		const sourceValue = uci.get(uciconfig, sourceSection, sourceOption);
		if (sourceValue === null)
			return;
		if (uci.get(uciconfig, targetSection, targetOption) === null)
			setOption(uciconfig, targetSection, targetOption, sourceValue);
		deleteOption(uciconfig, sourceSection, sourceOption);
	}

	const commonPort = uci.get(uciconfig, 'infra', 'common_port');
	// Drop only known factory snapshots. Retain custom and ambiguous legacy lists.
	if (commonPort === stockCommonPort || commonPort === previousCommonPort)
		deleteOption(uciconfig, 'infra', 'common_port');

	/* Keep only the supported routing modes. */
	if (!(uci.get(uciconfig, 'config', 'routing_mode') in ['bypass_mainland_china', 'global']))
		setOption(uciconfig, 'config', 'routing_mode', 'bypass_mainland_china');
	deleteOptions('config', [
		'proxy_mode',
		'main_udp_node', 'main_udp_urltest_nodes',
		'main_udp_urltest_interval', 'main_udp_urltest_tolerance',
		'github_token', 'dashboard_download_url'
	]);

	deleteOptions('infra', [
		'china_dns_port', 'dns_redirect', 'redirect_port', 'tun_mark', 'tun_gso',
		'tproxy_port', 'table_mark', 'self_mark', 'tproxy_mark',
		'sniff_override', 'github_token'
	]);

	if (uci.get(uciconfig, 'config', 'routing_port') === 'all')
		deleteOption(uciconfig, 'config', 'routing_port');

	moveOption('routing', 'tcpip_stack', 'config', 'tcpip_stack');

	deleteOptions('control', [
		'lan_proxy_mode', 'lan_direct_ipv6_ips', 'lan_proxy_ipv6_ips',
		'lan_global_proxy_ipv6_ips', 'lan_gaming_mode_ipv6_ips',
		'lan_gaming_mode_ipv4_ips', 'lan_gaming_mode_mac_addrs',
		'lan_global_proxy_ipv4_ips', 'lan_global_proxy_mac_addrs',
		'direct_domain_list_checksum', 'proxy_domain_list_checksum'
	]);

	if (isEmpty(uci.get(uciconfig, 'diversion')))
		setOption(uciconfig, 'diversion', 'homeproxy');

	uci.foreach(uciconfig, 'node', (section) => {
		if (section.type in ['vless', 'vmess'] && section.packet_encoding === '')
			setOption(uciconfig, section['.name'], 'packet_encoding', 'none');
		for (let pair in [
			['hysteria_recv_window_conn', 'hysteria_stream_receive_window'],
			['hysteria_revc_window', 'hysteria_connection_receive_window'],
			['hysteria_disable_mtu_discovery', 'hysteria_disable_path_mtu_discovery']
		])
			migrateOption(section['.name'], pair[0], pair[1]);
		deleteOptions(section['.name'], ['hysteria_protocol']);
	});

	uci.foreach(uciconfig, 'server', (section) => {
		for (let pair in [
			['hysteria_recv_window_conn', 'hysteria_stream_receive_window'],
			['hysteria_recv_window_client', 'hysteria_connection_receive_window'],
			['hysteria_revc_window_client', 'hysteria_connection_receive_window'],
			['hysteria_max_conn_client', 'hysteria_max_concurrent_streams'],
			['hysteria_disable_mtu_discovery', 'hysteria_disable_path_mtu_discovery']
		])
			migrateOption(section['.name'], pair[0], pair[1]);
		deleteOptions(section['.name'], ['hysteria_protocol']);
	});

	deleteOptions('subscription', ['latency_test_mode']);
	if (uci.get(uciconfig, 'subscription', 'packet_encoding') === '')
		setOption(uciconfig, 'subscription', 'packet_encoding', 'none');

	const subscriptionUserAgent = uci.get(uciconfig, 'subscription', 'user_agent');
	if (subscriptionUserAgent === 'v2rayN/7.23.4' ||
		subscriptionUserAgent === 'sing-box/1.14.0-beta.2')
		setOption(uciconfig, 'subscription', 'user_agent', 'homeproxy');

	setDefault('infra', 'ntp_server', 'nil');
	if (isEmpty(uci.get(uciconfig, 'infra', 'udp_timeout')))
		setOption(uciconfig, 'infra', 'udp_timeout', '300');
	setDefault('config', 'main_urltest_interval', '120');
	setDefault('config', 'main_urltest_tolerance', '60');
	setDefault('config', 'main_urltest_interrupt_exist_connections', '0');
	setDefault('config', 'log_level', 'warn');
	setDefault('config', 'tcpip_stack', 'mixed');
	if (isEmpty(uci.get(uciconfig, 'tailscale')))
		setOption(uciconfig, 'tailscale', 'homeproxy');
	setDefault('tailscale', 'enabled', '0');
	setDefault('tailscale', 'accept_routes', '0');
	setDefault('tailscale', 'exit_node_allow_lan_access', '0');
	setDefault('tailscale', 'advertise_exit_node', '0');
	setDefault('control', 'lan_whitelist_mode', '0');
	setDefault('server', 'log_level', 'warn');

	return length(changed) ? actual => !length(filter(values(changed), field =>
		sprintf('%J', field[1] === null ? actual.get(uciconfig, field[0]) :
			actual.get(uciconfig, field[0], field[1])) !== sprintf('%J', field[2]))) : null;
}

updateConfig('homeproxy', updateHomeproxy);
