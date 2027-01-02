#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# Copyright (C) 2022-2025 ImmortalWrt.org

NAME="homeproxy"
RESOURCES_DIR="${RESOURCES_DIR:-/etc/$NAME/resources}"
DASHBOARD_DIR="${DASHBOARD_DIR:-/etc/$NAME/dashboard}"
RUN_DIR="${RUN_DIR:-/var/run/$NAME}"
LOG_PATH="$RUN_DIR/$NAME.log"
RESULT_PATH="$RUN_DIR/update_resources.result"
GEOIP_SOURCE="${GEOIP_SOURCE:-https://raw.githubusercontent.com/SagerNet/sing-geoip}"
GEOSITE_SOURCE="${GEOSITE_SOURCE:-https://raw.githubusercontent.com/SagerNet/sing-geosite}"
GEOIP_VERSION_URL="${GEOIP_VERSION_URL:-https://api.github.com/repos/SagerNet/sing-geoip/commits/rule-set?per_page=1}"
GEOSITE_VERSION_URL="${GEOSITE_VERSION_URL:-https://api.github.com/repos/SagerNet/sing-geosite/commits/rule-set-unstable?per_page=1}"
GEOIP_DIGEST_URL="${GEOIP_DIGEST_URL:-https://api.github.com/repos/SagerNet/sing-geoip/contents/geoip-cn.srs}"
GEOSITE_DIGEST_URL="${GEOSITE_DIGEST_URL:-https://api.github.com/repos/SagerNet/sing-geosite/contents/geosite-cn.srs}"
DASHBOARD_SOURCE="${DASHBOARD_SOURCE:-https://codeload.github.com/SagerNet/sing-box-dashboard/zip}"
DASHBOARD_VERSION_URL="${DASHBOARD_VERSION_URL:-https://api.github.com/repos/SagerNet/sing-box-dashboard/commits/gh-pages?per_page=1}"
SING_BOX="${SING_BOX:-/usr/bin/sing-box}"
HOMEPROXY_INIT="${HOMEPROXY_INIT:-/etc/init.d/homeproxy}"
SERVICE_LOCK="${HOMEPROXY_SERVICE_LOCK:-/var/lock/procd_homeproxy.lock}"
UPDATE_PROXY="${HOMEPROXY_UPDATE_PROXY:-}"
DOWNLOAD_MAX_BYTES="${HOMEPROXY_DOWNLOAD_MAX_BYTES:-16777216}"
DASHBOARD_MAX_BYTES=33554432
UPDATED_BRANCHES="" FAILED_BRANCHES=""
CORE_UPDATED=0 RULE_BYTES_CHANGED=0 DASHBOARD_UPDATED=0 APPLY_FAILED=0 ROLLBACK_FAILED=0 CLEANUP_FAILED=0
GEOIP_RESULT="" GEOSITE_RESULT="" DASHBOARD_RESULT=""
set_result() {
	case "$1" in
	geoip_cn) GEOIP_RESULT="$2" ;;
	geosite_cn) GEOSITE_RESULT="$2" ;;
	dashboard) DASHBOARD_RESULT="$2" ;;
	esac
}

# Only explicit manual refresh includes an installed dashboard; default/cron stay rules-only.
MODE="${1:-rules}"
SCOPE="${2:-all}"
case "$MODE" in
 rules) case "$SCOPE" in all|geoip|geosite|manual|bundled) ;; *) exit 1 ;; esac ;;
 dashboard-update|dashboard-remove) [ "$SCOPE" = all ] || exit 1 ;;
 *) exit 1 ;;
esac
[ "$MODE" = rules ] || RESULT_PATH="$RUN_DIR/dashboard.result"
mkdir -p "$RUN_DIR" || exit 1
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_PATH"; }
mark_updated() { UPDATED_BRANCHES="${UPDATED_BRANCHES:+$UPDATED_BRANCHES,}$1"; }
mark_failed() { FAILED_BRANCHES="${FAILED_BRANCHES:+$FAILED_BRANCHES,}$1"; log "[RESOURCES] Failed: $1"; }
finish() {
	local status="$1"
	if type cleanup >/dev/null 2>&1 && ! cleanup; then
		mark_failed cleanup
		status=1
	fi
	# Staging is not publication: a failed transaction never reports an update.
	if [ "$status" != 0 ] && [ "$status" != 3 ]; then
		[ "$GEOIP_RESULT" != 0 ] || GEOIP_RESULT=1
		[ "$GEOSITE_RESULT" != 0 ] || GEOSITE_RESULT=1
		[ "$DASHBOARD_RESULT" != 0 ] || DASHBOARD_RESULT=1
	fi
	# Readers see either the previous complete result or this complete result.
	if ! printf 'status=%s\ncore_updated=%s\ndashboard_updated=%s\nupdated=%s\nfailed=%s\napply_failed=%s\nrollback_failed=%s\ngeoip_cn=%s\ngeosite_cn=%s\ndashboard=%s\ncleanup_failed=%s\n' \
		"$status" "$CORE_UPDATED" "$DASHBOARD_UPDATED" "$UPDATED_BRANCHES" "$FAILED_BRANCHES" \
		"$APPLY_FAILED" "$ROLLBACK_FAILED" "$GEOIP_RESULT" "$GEOSITE_RESULT" "$DASHBOARD_RESULT" "$CLEANUP_FAILED" > "$RESULT_PATH.$$" ||
	   ! mv -f "$RESULT_PATH.$$" "$RESULT_PATH"; then
		log '[RESOURCES] Failed to publish update result.'
		exit 1
	fi
	exit "$status"
}
# Until publication, successful downloads are only staged. Do not use this
# for uncertain reloads or cleanup failures after a confirmed publication.
fail_staging() {
	[ -z "$1" ] || mark_failed "$1"
	CORE_UPDATED=0 DASHBOARD_UPDATED=0 UPDATED_BRANCHES=""
	finish 1
}
download() {
	if [ -n "$UPDATE_PROXY" ]; then
		/usr/bin/curl --proxy "$UPDATE_PROXY" -fsSL --compressed --retry 3 --retry-all-errors --retry-delay 1 \
			--connect-timeout 10 --max-time 60 --max-filesize "$DOWNLOAD_MAX_BYTES" \
			-A 'HomeProxy resource updater' -o "$2" "$1"
	else
		/usr/bin/curl -fsSL --compressed --retry 3 --retry-all-errors --retry-delay 1 \
			--connect-timeout 10 --max-time 60 --max-filesize "$DOWNLOAD_MAX_BYTES" \
			-A 'HomeProxy resource updater' -o "$2" "$1"
	fi || return 1
	[ -s "$2" ] || return 1
	[ "$(wc -c < "$2")" -le "$DOWNLOAD_MAX_BYTES" ] || {
		rm -f "$2"
		return 1
	}
}
fetch_sha() {
	download "$1" "$TMP_DIR/metadata" || return 1
	local sha
	sha="$(ucode -l fs -e 'let s = trim(fs.readfile(ARGV[0])); if (substr(s, 0, 1) == "{") s = json(s).sha; if (type(s) == "string") print(s);' "$TMP_DIR/metadata")" || return 1
	[ "${#sha}" -eq 40 ] || return 1
	case "$sha" in *[!0-9a-f]*) return 1 ;; esac
	printf '%s\n' "$sha"
}
fetch_version() {
	# Keep the display date and immutable commit in one atomically staged file.
	download "$1" "$TMP_DIR/commit-metadata" || return 1
	ucode -l fs -e '
		let m = json(fs.readfile(ARGV[0]));
		let sha = m?.sha, date = m?.commit?.committer?.date;
		if (type(sha) != "string" || !match(sha, /^[0-9a-f]{40}$/) ||
		    type(date) != "string" || !match(date, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/)) exit(1);
		print(replace(date, /[-:TZ]/g, ""), " ", sha, "\n");
	' "$TMP_DIR/commit-metadata"
}
validate_rule_set() {
	[ -x "$SING_BOX" ] && "$SING_BOX" rule-set match -f binary "$1" 192.0.2.1 >/dev/null 2>&1
}
verify_blob() {
	# GitHub's pinned contents metadata identifies the exact Git blob bytes.
	ucode -l fs -l digest -e 'let s = fs.readfile(ARGV[0]); exit(s == null || digest.sha1("blob " + length(s) + "\u0000" + s) != ARGV[1]);' "$1" "$2"
}

# The read-only firmware tree is the source of both the data and its version.
# A valid, undated live set may be newer or user-managed; do not guess its age.
bundled_rule() {
	local src="$BUNDLED_DIR/$resource" live="$RESOURCES_DIR/$resource" current
	version=$(cat "$src.ver") && valid_version "$version" &&
		validate_rule_set "$src.srs" || return 1
	current=$(cat "$live.ver" 2>/dev/null) || current=''
	if validate_rule_set "$live.srs"; then
		if [ "$current" = "$version" ]; then
			cmp -s "$src.srs" "$live.srs" && return 3
		elif ! valid_version "$current" || [ "${current%% *}" -ge "${version%% *}" ]; then
			return 3
		fi
	fi
	downloaded=''
	if ! cmp -s "$src.srs" "$live.srs"; then
		downloaded="$src.srs"
		RULE_BYTES_CHANGED=1
	fi
	return 0
}
valid_version() {
	ucode -e 'exit(!match(ARGV[0], /^[0-9]{14} [0-9a-f]{40}$/));' "$1"
}
verify_staged() {
	if [ "$SCOPE" = bundled ]; then
		cmp -s "$BUNDLED_DIR/$resource.srs" "$1"
	else
		verify_blob "$1" "$blob"
	fi
}
dashboard_index_ready() {
	[ -f "$1" ] && [ -s "$1" ] && cat "$1" >/dev/null 2>&1
}
dashboard_archive_budget() {
	local totals
	totals="$(LC_ALL=C unzip -Z -t "$1")" || return 1
	ucode -l fs -e '
		const info = match(ARGV[0], /^([0-9]+) files?, ([0-9]+) bytes uncompressed,/);
		let remaining = +ARGV[1];
		if (!info || !(+info[1] >= 1 && +info[1] <= 2048) ||
		    !(+info[2] >= 1 && +info[2] <= remaining)) exit(1);
		// Check actual decoded bytes without materializing files. Both
		// passes use the same private archive and the same native decoder.
		const path = chr(39) + replace(ARGV[2], /\x27/g, chr(39) + "\\" + chr(39) + chr(39)) + chr(39);
		const stream = fs.popen("unzip -p " + path + " </dev/null", "r");
		if (!stream) exit(1);
		let bytes;
		while (length(bytes = stream.read(32768))) {
			remaining -= length(bytes);
			if (remaining < 0) exit(1);
		}
		exit(stream.close() !== 0 || +ARGV[1] - remaining !== +info[2]);
	' "$totals" "$DASHBOARD_MAX_BYTES" "$1"
}

# Keep task controls separate from runtime cleanup and retained legacy paths.
JOB_DIR="${RUN_DIR}.resources"
[ -d "$JOB_DIR" ] || mkdir -m 0700 "$JOB_DIR" || [ -d "$JOB_DIR" ] || exit 1
ucode -l fs -e 'let s=fs.lstat(ARGV[0]), p=fs.stat(ARGV[1]); exit(s?.type != "directory" || s.uid != p?.uid);' "$JOB_DIR" "${JOB_DIR%/*}" || exit 1
chmod 0700 "$JOB_DIR" || exit 1
if [ "$3" = --job ]; then
	# Only the detached wrapper passes an already-locked descriptor. Keep it
	# through finish() so neither cron nor another UI task can enter between
	# publication and task-result capture.
	flock -n 9 >/dev/null 2>&1 || exit 1
	[ "$HOMEPROXY_RESOURCE_JOB_RESULT" = "$JOB_DIR/transaction" ] || exit 1
	RESULT_PATH="$HOMEPROXY_RESOURCE_JOB_RESULT"
else
	exec 9>"$JOB_DIR/update.lock"
	flock -n 9 >/dev/null 2>&1 || exit 2
fi

TMP_DIR=""
RESOURCE_STAGE="${RESOURCES_DIR}.new.$$"
RESOURCE_BACKUP="${RESOURCES_DIR}.old.$$"
DASHBOARD_STAGE="${DASHBOARD_DIR}.new.$$"
DASHBOARD_BACKUP="${DASHBOARD_DIR}.old.$$"
RESOURCE_SWAPPED=0 DASHBOARD_SWAPPED=0
RESOURCE_EXISTED=0
[ ! -e "$RESOURCES_DIR" ] || RESOURCE_EXISTED=1
stage_resources() {
	local path name
	mkdir -m 0755 "$RESOURCE_STAGE" || return 1
	for path in "$RESOURCES_DIR"/* "$RESOURCES_DIR"/.[!.]* "$RESOURCES_DIR"/..?*; do
		[ -e "$path" ] || [ -L "$path" ] || continue
		name="${path##*/}"
		case "$name" in
		geoip_cn.srs|geosite_cn.srs)
			if [ -f "$path" ] && [ ! -L "$path" ] && ln "$path" "$RESOURCE_STAGE/$name"; then
				continue
			fi
			;;
		esac
		cp -a "$path" "$RESOURCE_STAGE/$name" || return 1
	done
}
DASHBOARD_EXISTED=0
[ ! -e "$DASHBOARD_DIR" ] || DASHBOARD_EXISTED=1
RESOURCE_ABSENCE=0 DASHBOARD_ABSENCE=0
save_absence() {
	# The normal backup scan must see unresolved first publications too.
	mkdir -m 0700 "$1" && printf 'absent\n' > "$1/.previously-absent"
}
remove_absent_path() {
	rm -rf "$1" && [ ! -e "$1" ] && [ ! -L "$1" ]
}
clear_restored_absence() {
	[ "$ROLLBACK_FAILED" -eq 0 ] || return 1
	if [ "$RESOURCE_ABSENCE" -eq 1 ]; then
		remove_absent_path "$RESOURCE_BACKUP" || ROLLBACK_FAILED=1
	fi
	if [ "$DASHBOARD_ABSENCE" -eq 1 ]; then
		remove_absent_path "$DASHBOARD_BACKUP" || ROLLBACK_FAILED=1
	fi
	[ "$ROLLBACK_FAILED" -eq 0 ]
}
# Backups are deliberately retained if restoration fails.
restore() {
	local target="$1" backup="$2"
	rm -rf "$target" && mv "$backup" "$target" || {
		ROLLBACK_FAILED=1
		log "[RESOURCES] Restore failed; backup retained at $backup."
		return 1
	}
}
rollback() {
	if [ "$RESOURCE_SWAPPED" -eq 1 ]; then
		if [ "$RESOURCE_EXISTED" -eq 0 ]; then
			remove_absent_path "$RESOURCES_DIR" || ROLLBACK_FAILED=1
		elif [ -d "$RESOURCE_BACKUP" ]; then
			restore "$RESOURCES_DIR" "$RESOURCE_BACKUP" || :
		fi
		RESOURCE_SWAPPED=0
	fi
	if [ "$DASHBOARD_SWAPPED" -eq 1 ]; then
		if [ "$DASHBOARD_EXISTED" -eq 0 ]; then
			remove_absent_path "$DASHBOARD_DIR" || ROLLBACK_FAILED=1
		elif [ -d "$DASHBOARD_BACKUP" ]; then
			restore "$DASHBOARD_DIR" "$DASHBOARD_BACKUP" || :
		fi
		DASHBOARD_SWAPPED=0
	fi
}
cleanup() {
	local path status=0
	for path in "$TMP_DIR" "$RESOURCE_STAGE" "$DASHBOARD_STAGE"; do
		[ -n "$path" ] || continue
		rm -rf "$path" || status=1
		{ [ ! -e "$path" ] && [ ! -L "$path" ]; } || status=1
	done
	rm -f "$RESULT_PATH.$$" || status=1
	return "$status"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; if [ "${RELOAD_STARTED:-0}" -eq 0 ]; then rollback; clear_restored_absence; fi; exit 1' INT TERM HUP

lock_service() {
	# Native procd reuses fd 1000. In the sticky lock directory only open
	# read-only after exclusive creation/validation; never truncate a path.
	ucode -l fs -e '
		const created = fs.open(ARGV[0], "ax", 0600);
		created?.close();
		const entry = fs.lstat(ARGV[0]);
		exit(entry?.type !== "file" || entry.uid !== 0 || (entry.mode & 022));
	' -- "$SERVICE_LOCK" || return 1
	exec 1000<"$SERVICE_LOCK" || return 1
	ucode -l fs -e '
		const entry = fs.lstat(ARGV[0]), fd = fs.stat("/proc/self/fd/1000");
		exit(entry?.type !== "file" || fd?.type !== "file" || fd.uid !== 0 || (fd.mode & 022) ||
		     entry.inode !== fd.inode || entry.dev.major !== fd.dev.major || entry.dev.minor !== fd.dev.minor);
	' -- "$SERVICE_LOCK" && flock 1000
}

# Use native fs.stat(): the BusyBox stat applet is optional on OpenWrt.
# Reconstruct Linux dev_t to preserve already-issued cleanup proofs.
backup_identity() {
	ucode -l fs -e '
		let s = fs.stat(ARGV[0]);
		if (s?.type != "directory") exit(1);
		let major = s.dev.major, minor = s.dev.minor;
		let dev = ((major & 0xfff) << 8) | (minor & 0xff) |
			((major & ~0xfff) << 32) | ((minor & ~0xff) << 12);
		printf("%d:%d", dev, s.inode);
	' "$1"
}
# Only committed backups may be discarded; unresolved recovery copies block
# another transaction instead of accumulating more copies.
prune_backups() {
	local base="$1" path suffix marker identity proof
	for path in "$base".old.*; do
		[ -e "$path" ] || [ -L "$path" ] || continue
		suffix="${path##*.old.}"
		case "$suffix" in ''|*[!0-9]*) continue ;; esac
		marker="$path.cleanup-ready"
		identity="$(backup_identity "$path" 2>/dev/null)"
		proof=''
		if [ ! -L "$path" ] && [ -d "$path" ] && [ ! -L "$marker" ] && [ -f "$marker" ] && [ -n "$identity" ]; then
			proof="$(ucode -l fs -e '
				const proof = fs.readfile(ARGV[0]), tail = " " + ARGV[1] + " " + ARGV[2] + "\n";
				for (let phase in ["committed", "runtime-cleanup"])
					if (proof === phase + tail) print(phase);
			' "$marker" "$path" "$identity")" || proof=''
		fi
		if [ -z "$proof" ]; then
			log "[RESOURCES] Recovery backup retained at $path; update blocked."
			return 1
		fi
		if [ "$proof" = runtime-cleanup ]; then
			# Only the native transaction can confirm that its own recovery
			# is disposable. Do not replay a reload just to clean up.
			(lock_service && { "$HOMEPROXY_INIT" transaction_cleanup >/dev/null 2>&1; [ "$?" -eq 10 ]; }) || return 1
		fi
		rm -rf "$path" || return 1
		[ ! -e "$path" ] && [ ! -L "$path" ] || return 1
		rm -f "$marker" || return 1
		[ ! -e "$marker" ] && [ ! -L "$marker" ] || return 1
	done
	# A backup deletion may succeed while its proof unlink fails.
	for marker in "$base".old.*.cleanup-ready; do
		[ -e "$marker" ] || [ -L "$marker" ] || continue
		path="${marker%.cleanup-ready}"
		suffix="${path##*.old.}"
		case "$suffix" in ''|*[!0-9]*) return 1 ;; esac
		[ ! -e "$path" ] && [ ! -L "$path" ] &&
		[ ! -L "$marker" ] && [ -f "$marker" ] || return 1
		ucode -l fs -e '
			let proof = fs.readfile(ARGV[0]);
			let identity = match(proof || "", / ([0-9]+:[0-9]+)\n$/);
			if (!identity) exit(1);
			const tail = " " + ARGV[1] + " " + identity[1] + "\n";
			exit(proof !== "committed" + tail && proof !== "runtime-cleanup" + tail);
		' "$marker" "$path" || return 1
		rm -f "$marker" || return 1
		[ ! -e "$marker" ] && [ ! -L "$marker" ] || return 1
	done
}
# Staging is never a recovery copy. Under the shared lock, remove remnants
# before allocating another generation, including interrupted downloads.
prune_staging() {
	local path suffix
	# Both result publishers share this lock; stale numeric generations are
	# disposable, but final result files and unknown names are not.
	for path in "$RUN_DIR"/update_resources.result.* "$RUN_DIR"/dashboard.result.*; do
		[ -e "$path" ] || [ -L "$path" ] || continue
		suffix="${path##*.}"
		case "$suffix" in ''|*[!0-9]*) continue ;; esac
		rm -f "$path" || return 1
		[ ! -e "$path" ] && [ ! -L "$path" ] || return 1
	done
	for path in "$RESOURCES_DIR".new.* "$DASHBOARD_DIR".new.*; do
		[ -e "$path" ] || [ -L "$path" ] || continue
		suffix="${path##*.new.}"
		case "$suffix" in ''|*[!0-9]*) continue ;; esac
		rm -rf "$path" || return 1
		[ ! -e "$path" ] && [ ! -L "$path" ] || return 1
	done
	for path in "$RUN_DIR"/resources-update.??????; do
		[ -e "$path" ] || [ -L "$path" ] || continue
		rm -rf "$path" || return 1
		[ ! -e "$path" ] && [ ! -L "$path" ] || return 1
	done
}
if ! prune_staging || ! prune_backups "$RESOURCES_DIR" || ! prune_backups "$DASHBOARD_DIR"; then
	mark_failed cleanup
	finish 1
fi
# Never let a reused PID's preexisting proof authorize this transaction.
for path in "$RESOURCE_BACKUP.cleanup-ready" "$DASHBOARD_BACKUP.cleanup-ready"; do
	if [ -e "$path" ] || [ -L "$path" ]; then
		mark_failed cleanup
		finish 1
	fi
done
TMP_DIR="$(mktemp -d "$RUN_DIR/resources-update.XXXXXX")" || finish 1

if [ "$MODE" = rules ]; then
BUNDLED_DIR="${HOMEPROXY_BUNDLED_DIR:-/rom/etc/homeproxy/resources}"
for kind in geoip geosite; do
	[ "$SCOPE" = bundled ] || [ "$SCOPE" = all ] || [ "$SCOPE" = manual ] || [ "$SCOPE" = "$kind" ] || continue
	case "$kind" in
	geoip) source="$GEOIP_SOURCE"; version_url="$GEOIP_VERSION_URL"; digest_url="$GEOIP_DIGEST_URL" ;;
	geosite) source="$GEOSITE_SOURCE"; version_url="$GEOSITE_VERSION_URL"; digest_url="$GEOSITE_DIGEST_URL" ;;
	esac
	resource="${kind}_cn"
	set_result "$resource" 1
	if [ "$SCOPE" = bundled ]; then
		bundled_rule
		case "$?" in
		0) ;;
		3) set_result "$resource" 3; continue ;;
		*) mark_failed "$resource"; continue ;;
		esac
	else
		if ! version="$(fetch_version "$version_url")"; then
			mark_failed "$resource"; continue
		fi
		commit="${version##* }"
		if ! blob="$(fetch_sha "$digest_url?ref=$commit")"; then
			mark_failed "$resource"; continue
		fi
		downloaded=''
		if verify_blob "$RESOURCES_DIR/$resource.srs" "$blob" && validate_rule_set "$RESOURCES_DIR/$resource.srs"; then
			if [ "$(cat "$RESOURCES_DIR/$resource.ver" 2>/dev/null)" = "$version" ]; then
				set_result "$resource" 3
				continue
			fi
		elif download "$source/$commit/$kind-cn.srs" "$TMP_DIR/$resource.srs" &&
		     verify_blob "$TMP_DIR/$resource.srs" "$blob" && validate_rule_set "$TMP_DIR/$resource.srs"; then
			downloaded="$TMP_DIR/$resource.srs"
			RULE_BYTES_CHANGED=1
		else
			mark_failed "$resource"; continue
		fi
	fi
	# Only allocate flash staging after a changed rule has passed validation.
	# Keep the directory transaction. Link unchanged managed blobs, so a
	# metadata-only publication keeps their inodes and uses no extra flash.
	if [ "$CORE_UPDATED" -eq 0 ] && ! stage_resources; then
		fail_staging "$resource"
	fi
	# Only a fully staged directory is installed, keeping SRS and version paired.
	if { [ -n "$downloaded" ] && ! (rm -f "$RESOURCE_STAGE/$resource.srs" &&
	     cp "$downloaded" "$RESOURCE_STAGE/$resource.srs" && chmod 0644 "$RESOURCE_STAGE/$resource.srs"); } ||
	   ! printf '%s\n' "$version" > "$RESOURCE_STAGE/$resource.ver" ||
	   ! chmod 0644 "$RESOURCE_STAGE/$resource.ver" ||
	   ! verify_staged "$RESOURCE_STAGE/$resource.srs" ||
	   [ "$(cat "$RESOURCE_STAGE/$resource.ver" 2>/dev/null)" != "$version" ]; then
		fail_staging "$resource"
	fi
	CORE_UPDATED=1
	set_result "$resource" 0
	mark_updated "$resource"
done
fi
if [ "$MODE" = dashboard-remove ]; then
	[ "$DASHBOARD_EXISTED" -eq 1 ] || finish 3
	DASHBOARD_UPDATED=1
	mark_updated dashboard
elif [ "$MODE" = dashboard-update ] || { [ "$SCOPE" = manual ] && dashboard_index_ready "$DASHBOARD_DIR/index.html"; }; then
	DASHBOARD_RESULT=1
	version="$(fetch_version "$DASHBOARD_VERSION_URL")" || fail_staging dashboard
	if [ "$(cat "$DASHBOARD_DIR/dashboard.ver" 2>/dev/null)" = "$version" ] && dashboard_index_ready "$DASHBOARD_DIR/index.html"; then
		DASHBOARD_RESULT=3 # Keep any staged rule updates.
	else
		commit="${version##* }"
		# Immutable archive, then validate its file names/types before extraction.
		if ! download "$DASHBOARD_SOURCE/$commit" "$TMP_DIR/dashboard.zip" ||
		   ! dashboard_archive_budget "$TMP_DIR/dashboard.zip" ||
		   ! unzip -Z1 "$TMP_DIR/dashboard.zip" > "$TMP_DIR/entries" ||
		   ! ucode -l fs -e '
			let entries = split(trim(fs.readfile(ARGV[0]) || ""), "\n");
			let root = "";
			for (let p in entries) {
				if (!length(p) || match(p, /(^\/|\\|(^|\/)\.\.?(\/|$))/)) exit(1);
				let r = split(p, "/")[0];
				if (root && root != r) exit(1);
				root = r;
			}
			if (!root) exit(1);
		   ' "$TMP_DIR/entries" ||
		   ! mkdir "$TMP_DIR/dashboard" ||
		   ! unzip -q "$TMP_DIR/dashboard.zip" -d "$TMP_DIR/dashboard"; then
			fail_staging dashboard
		fi
		# Reject symlinks and special files; only a single complete web root is valid.
		if [ -n "$(find "$TMP_DIR/dashboard" ! -type f ! -type d -print)" ]; then
			fail_staging dashboard
		fi
		for index in "$TMP_DIR"/dashboard/*/index.html; do
			dashboard_index_ready "$index" || continue
			if cp -a "${index%/index.html}" "$DASHBOARD_STAGE" &&
			   printf '%s\n' "$version" > "$DASHBOARD_STAGE/dashboard.ver" && chmod -R a+rX "$DASHBOARD_STAGE"; then
				DASHBOARD_UPDATED=1
			fi
			break
		done
		[ "$DASHBOARD_UPDATED" -eq 1 ] || fail_staging dashboard
		DASHBOARD_RESULT=0
		mark_updated dashboard
	fi
fi

# Fail closed: never publish a partial resource generation.
[ -z "$FAILED_BRANCHES" ] || fail_staging
[ -n "$UPDATED_BRANCHES" ] || finish 3
if ! lock_service; then
	APPLY_FAILED=1
	fail_staging service-lock
fi
# Confirm procd's definition before changing any public paths. A
# metadata-only publication keeps the verified SRS inodes and needn't reload.
"$HOMEPROXY_INIT" transaction_state >/dev/null 2>&1
service_state=$?
case "$service_state" in
10|11|12) ;;
*)
	APPLY_FAILED=1
	fail_staging service-state
	;;
esac
install_failed=0
if [ "$CORE_UPDATED" -eq 1 ]; then
	if [ "$RESOURCE_EXISTED" -eq 0 ]; then
		if save_absence "$RESOURCE_BACKUP"; then RESOURCE_ABSENCE=1; else install_failed=1; fi
	fi
	if [ "$install_failed" -eq 0 ]; then
		RESOURCE_SWAPPED=1
		if [ "$RESOURCE_ABSENCE" -eq 1 ] || mv "$RESOURCES_DIR" "$RESOURCE_BACKUP"; then
			mv "$RESOURCE_STAGE" "$RESOURCES_DIR" || install_failed=1
		else install_failed=1; fi
	fi
fi
if [ "$install_failed" -eq 0 ] && [ "$DASHBOARD_UPDATED" -eq 1 ]; then
	if [ "$DASHBOARD_EXISTED" -eq 0 ]; then
		if save_absence "$DASHBOARD_BACKUP"; then DASHBOARD_ABSENCE=1; else install_failed=1; fi
	fi
	if [ "$install_failed" -eq 0 ]; then
		DASHBOARD_SWAPPED=1
		if [ "$DASHBOARD_ABSENCE" -eq 1 ] || mv "$DASHBOARD_DIR" "$DASHBOARD_BACKUP"; then
			if [ "$MODE" != dashboard-remove ]; then
				mv "$DASHBOARD_STAGE" "$DASHBOARD_DIR" || install_failed=1
			fi
		else install_failed=1; fi
	fi
fi
if [ "$install_failed" -eq 1 ]; then
	rollback
	clear_restored_absence || :
	mark_failed install
	CORE_UPDATED=0 DASHBOARD_UPDATED=0 UPDATED_BRANCHES=""
	finish 1
fi
if [ "$service_state" -eq 12 ] && { [ "$RULE_BYTES_CHANGED" -eq 1 ] || [ "$DASHBOARD_UPDATED" -eq 1 ]; }; then
	RELOAD_STARTED=1
	"$HOMEPROXY_INIT" reload >/dev/null 2>&1
	case "$?" in
	0) ;;
	2) CLEANUP_FAILED=1 ;;
	1)
		APPLY_FAILED=1
		rollback
		# Reapply only if the old files were restored. An incomplete file
		# rollback must not publish a mixed generation to the running service.
		if [ "$ROLLBACK_FAILED" -eq 0 ]; then
			"$HOMEPROXY_INIT" reload >/dev/null 2>&1 || ROLLBACK_FAILED=1
		fi
		clear_restored_absence || :
		mark_failed reload
		CORE_UPDATED=0 DASHBOARD_UPDATED=0 UPDATED_BRANCHES=""
		finish 1
		;;
	*)
		# Outcome is unknown. Preserve both generations; do not replay.
		RESOURCE_SWAPPED=0 DASHBOARD_SWAPPED=0 ROLLBACK_FAILED=1
		mark_failed reload
		finish 1
		;;
	esac
fi
RESOURCE_SWAPPED=0 DASHBOARD_SWAPPED=0
proof=committed
[ "$CLEANUP_FAILED" -eq 0 ] || proof=runtime-cleanup
for path in "$RESOURCE_BACKUP" "$DASHBOARD_BACKUP"; do
	[ -e "$path" ] || [ -L "$path" ] || continue
	# Keep commit proof outside inherited resource contents, bound to this
	# generation's directory identity. noclobber also rejects existing links.
	identity="$(backup_identity "$path")"
	if [ -z "$identity" ] ||
	   ! (set -C; printf '%s %s %s\n' "$proof" "$path" "$identity" > "$path.cleanup-ready"); then
		CLEANUP_FAILED=1
		log "[RESOURCES] Failed to record commit proof for recovery backup: $path"
	elif [ "$proof" = committed ] &&
	     { ! rm -rf "$path" || [ -e "$path" ] || [ -L "$path" ] ||
	       ! rm -f "$path.cleanup-ready" || [ -e "$path.cleanup-ready" ] || [ -L "$path.cleanup-ready" ]; }; then
		CLEANUP_FAILED=1
		log "[RESOURCES] Failed to remove committed recovery backup: $path"
	fi
done
if [ "$CLEANUP_FAILED" -eq 1 ]; then
	mark_failed cleanup
	finish 1
fi
finish 0
