#!/usr/bin/ucode
/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2026
 */

'use strict';

import { cursor } from 'uci';
import { error, lstat, open, readfile, writefile } from 'fs';
import { sha256 } from 'digest';
import { publishConfig, withConfigStage } from '/etc/homeproxy/scripts/config-files.uc';
import { reconcileUrltestNodes, RUN_DIR } from 'homeproxy';

const dir = '/etc/config', config = 'homeproxy', path = `${dir}/${config}`;
const backup = `${RUN_DIR}/.reload.pending/urltest.before`;
const proof = `${RUN_DIR}/.reload.pending/urltest.after`;

function persistent(directory) {
	// By absolute path, libuci neither consumes CLI deltas nor loads overrides.
	const c = cursor(directory);
	if (!c || c.load(`${directory}/${config}`) !== true)
		die('URLTest: failed to load configuration.\n');
	return c;
}

function checkPending() {
	for (let file in ['/tmp/.uci/homeproxy', '/var/run/uci/homeproxy']) {
		const info = lstat(file);
		if (!info && error() !== 'No such file or directory')
			die('URLTest: failed to check pending configuration.\n');
		if (info && (info.type !== 'file' || info.size || file === '/var/run/uci/homeproxy'))
			die('URLTest: pending configuration changes; resolve them before repair.\n');
	}
}

function save(file, data) {
	const fd = open(file, 'wx', 0o600);
	if (!fd || fd.write(data) !== length(data) || fd.close() !== true || readfile(file) !== data)
		die('URLTest: failed to save recovery data.\n');
}

const before = readfile(path);
if (before === null)
	die('URLTest: failed to load configuration.\n');

if (ARGV[0] === 'restore') {
	// A failed service transaction owns only the exact bytes it published.
	const original = readfile(backup);
	if (original === before)
		exit(0);
	if (original === null || readfile(proof) !== sha256(before))
		die('URLTest: configuration changed; recovery retained.\n');
	withConfigStage(dir, config, (staged) => {
		if (writefile(staged, original) !== length(original) || readfile(staged) !== original)
			die('URLTest: failed to stage recovery.\n');
		publishConfig(path, staged, before, original);
	});
	exit(0);
}

// Plan first: no staging, delta writes or commits for an unchanged package.
const source = persistent(dir), edits = [], messages = [];
reconcileUrltestNodes({
	get: (...args) => source.get(...args),
	get_first: (...args) => source.get_first(...args),
	foreach: (...args) => source.foreach(...args),
	set: (...args) => push(edits, args),
	delete: (...args) => push(edits, args)
}, config, message => push(messages, message));
if (!length(edits))
	exit(0);

checkPending();
withConfigStage(dir, config, (staged, stage) => {
	if (writefile(staged, before) !== length(before) || readfile(staged) !== before)
		die('URLTest: failed to stage configuration.\n');
	const c = persistent(stage);
	for (let args in edits) {
		if ((length(args) === 4 ? c.set(...args) : c.delete(...args)) !== true)
			die('URLTest: failed to update node references.\n');
	}
	if (c.commit(config) !== true)
		die('URLTest: failed to commit configuration.\n');
	const actual = persistent(stage);
	for (let args in edits) {
		if (!actual.get(config, args[1]) ||
		    sprintf('%J', actual.get(config, args[1], args[2])) !== sprintf('%J', args[3]))
			die('URLTest: failed to verify node references.\n');
	}
	const after = readfile(staged);
	if (after === null)
		die('URLTest: failed to read staged configuration.\n');
	checkPending();
	if (ARGV[0] === 'transaction') {
		save(backup, before);
		save(proof, sha256(after));
	}
	publishConfig(path, staged, before, after);
});
for (let message in messages)
	print(sprintf('[URLTEST] %s\n', message));
