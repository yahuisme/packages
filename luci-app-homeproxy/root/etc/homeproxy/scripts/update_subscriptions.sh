#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

SCRIPTS_DIR="/etc/homeproxy/scripts"
RUN_DIR="/var/run/homeproxy"
LOG_PATH="$RUN_DIR/homeproxy.log"
JOB_DIR="${RUN_DIR}.subscriptions"
LOCK_PATH="$JOB_DIR/update_subscriptions.lock"

umask 077
valid_job() {
	[ "${#1}" -eq 32 ] || return 1
	case "$1" in *[!0123456789abcdef]*) return 1 ;; esac
}
# Keep root task controls outside runtime cleanup and retained legacy paths.
# Reject preexisting links, foreign owners and permissive modes.
if [ "$1" != "--status" ]; then
	mkdir -p "$RUN_DIR" || exit 1
	[ -d "$JOB_DIR" ] || mkdir -m 0700 "$JOB_DIR" || [ -d "$JOB_DIR" ] || exit 1
elif [ ! -e "$JOB_DIR" ] && [ ! -L "$JOB_DIR" ]; then
	case "$#" in
	1) printf '{"state":"idle"}\n'; exit 0 ;;
	2)
		valid_job "$2" || exit 1
		printf '{"state":"unknown","job":"%s"}\n' "$2"; exit 0 ;;
	*) exit 1 ;;
	esac
fi
ucode -l fs -e 'let s=fs.lstat(ARGV[0]), p=fs.stat(ARGV[1]); exit(s?.type != "directory" || s.uid != 0 || p?.uid != 0 || (s.mode & 0o7777) != 0o700);' "$JOB_DIR" "${JOB_DIR%/*}" || exit 1

log() {
	printf '%s [SUBSCRIBE] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_PATH"
}

RESULT_PATH="$JOB_DIR/update_subscriptions.result"
MANUAL_PATH="$JOB_DIR/manual.result"

publish() {
	# Only the lock holder writes into the private task directory.
	rm -f "$1.new" && printf '%s\n' "$2" >"$1.new" && mv -fT "$1.new" "$1"
}

read_manual() {
	job= result= extra=
	[ -f "$MANUAL_PATH" ] && [ ! -L "$MANUAL_PATH" ] &&
		read -r job result extra <"$MANUAL_PATH" && [ -z "$extra" ]
}

# The detached worker inherits the same single-flight lock as cron.
if [ "$1" = "--worker" ]; then
	# Refuse a direct worker call without the inherited lock descriptor.
	[ "$#" -eq 2 ] && valid_job "$2" || exit 1
	flock -n 9 >"/dev/null" 2>&1 || exit 1
	read_manual && [ "$job" = "$2" ] && [ "$result" = running ] || exit 1
else
	case "$1:$#" in
		:0|--start:1|--status:1) ;;
		--status:2) valid_job "$2" || exit 1 ;;
		*) exit 1 ;;
	esac
	exec 9>>"$LOCK_PATH" || exit 1
	busy=0
	if ! flock -n 9 >"/dev/null" 2>&1; then
		busy=1
	fi
fi

case "$1" in
	--status)
		if [ "$#" -eq 2 ]; then
			# Read one atomic snapshot after the lock probe. An old ID can
			# never describe a later job, even while the lock is held.
			if read_manual && [ "$job" = "$2" ]; then
				case "$result" in
					running)
						if [ "$busy" -eq 1 ]; then
							printf '{"state":"running","job":"%s"}\n' "$2"; exit 0
						fi ;;
					0|[1-9]|[1-9][0-9]|[1-9][0-9][0-9])
						if [ "$result" -le 255 ]; then
							printf '{"state":"done","job":"%s","code":%s}\n' "$2" "$result"; exit 0
						fi ;;
				esac
			fi
			printf '{"state":"unknown","job":"%s"}\n' "$2"
		elif [ "$busy" -eq 1 ]; then
			printf '{"state":"running"}\n'
		else
			# Legacy synchronous status is never used as a manual result.
			status=''
		[ ! -f "$RESULT_PATH" ] || IFS= read -r status < "$RESULT_PATH"
			case "$status" in
				''|*[!0-9]*) printf '{"state":"idle"}\n' ;;
				*) printf '{"state":"done","code":%s}\n' "$status" ;;
			esac
		fi
		exit 0 ;;
	--start)
		if [ "$busy" -eq 1 ]; then
			printf '{"state":"busy"}\n'; exit 0
		fi
		job="$(ucode -l fs -e 'let f=fs.open("/dev/urandom","r"); let s=f?.read(16); if(length(s)!=16) exit(1); print(hexenc(s));')" || exit 1
		valid_job "$job" && publish "$MANUAL_PATH" "$job running" || exit 1
		printf '{"state":"started","job":"%s"}\n' "$job"
		# Close captured RPC pipes before forking; the worker must not inherit
		# them even briefly, or rpcd can miss EOF and time out after success.
		exec >/dev/null 2>&1
		/bin/sh "$0" --worker "$job" </dev/null &
		exit 0 ;;
	--worker) ;;
	'')
		if [ "$busy" -eq 1 ]; then
			log "Subscription update did not complete; another task may be running."
			exit 2
		fi
		# A running record with no worker lock was interrupted. Leave
		# completed manual results alone, including across cron runs.
		if read_manual && [ "$result" = running ]; then
			rm -f "$MANUAL_PATH" || exit 1
		fi
		rm -f "$RESULT_PATH" || exit 1 ;;
esac

ucode "$SCRIPTS_DIR/update_subscriptions.uc" 2>>"$LOG_PATH"
status="$?"
if [ "$1" = "--worker" ]; then
	publish "$MANUAL_PATH" "$2 $status" || exit 1
else
	publish "$RESULT_PATH" "$status" || exit 1
fi
if [ "$status" -ne 0 ]; then
	log "Subscription update failed with exit code $status."
fi
exit "$status"
