/* SPDX-License-Identifier: GPL-2.0-only */

import { chmod, chown, lstat, open, popen, readfile, rename, rmdir, stat, unlink } from 'fs';

function inodeMatches(a, b) {
	return a?.type === 'file' && b?.type === 'file' && a.inode === b.inode &&
		a.dev.major === b.dev.major && a.dev.minor === b.dev.minor;
}

export function publishConfig(path, staged, before, after) {
	const fd = open(path, 'r');
	if (!fd || fd.lock('xn') !== true)
		die('HomeProxy: configuration is busy; retry the update.\n');
	const file = stat(`/proc/self/fd/${fd.fileno()}`);
	if (!inodeMatches(file, lstat(path)) || fd.read('all') !== before)
		die('HomeProxy: configuration changed during update; retry the update.\n');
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
		die('HomeProxy: configuration changed during update; retry the update.\n');
	if (!rename(staged, path) || readfile(path) !== after)
		die('HomeProxy: failed to publish UCI values.\n');
	replacement.close();
	fd.close();
};

// Keep unpublished credentials in a private directory on the target filesystem.
export function withConfigStage(dir, pkg, action) {
	const command = popen(`/bin/mktemp -d ${dir}/.homeproxy-upgrade.XXXXXX`, 'r');
	if (!command)
		die('HomeProxy: failed to create configuration staging.\n');
	const stage = trim(command.read('all') ?? '');
	if (command.close() !== 0 || !stage)
		die('HomeProxy: failed to create configuration staging.\n');
	const staged = `${stage}/${pkg}`;
	try {
		action(staged, stage);
	} catch (e) {
		unlink(staged);
		rmdir(stage);
		die(e.message);
	}
	if ((lstat(staged) && !unlink(staged)) || !rmdir(stage))
		die('HomeProxy: failed to remove configuration staging.\n');
};
