#!/bin/sh
# Shared validation and numeric helpers. No hardware writes.
fs_default_target='223.5.5.5'

fs_uint() {
    case "$1" in ''|*[!0-9]*|0[0-9]*|????????????????*) return 1;; esac
}
fs_counter_read() {
    local value
    read -r value < "$1" 2>/dev/null || { printf null; return; }
    case "$value" in ''|*[!0-9]*|0[0-9]*|?????????????????????*) printf null;; *) printf '%s' "$value";; esac
}
fs_target() {
    [ "$1" = "$fs_default_target" ] && return 0
    [ -n "$1" ] && [ "${#1}" -le 253 ] || return 1
    case "$1" in *[!a-zA-Z0-9.-]*) return 1;; esac
    printf '%s\n' "$1" | awk '
    /^[0-9.]+$/ { n=split($0,a,"."); if(n!=4) exit 1; for(i=1;i<=n;i++) if(a[i]=="" || a[i]+0>255 || a[i] !~ /^(0|[1-9][0-9]*)$/) exit 1; exit 0 }
    { n=split($0,a,"."); if(n<1) exit 1; for(i=1;i<=n;i++) if(length(a[i])>63 || a[i] !~ /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/) exit 1 }'
}
# UCI show quotes values (including newlines), with escaped apostrophes
# outside the quotes. Emit keys by default, or pass the key and raw first
# line of its value to a callback without evaluating any configuration text.
fs_uci_key() { printf '%s ' "$1"; }
fs_uci_options() {
    local section line quoted=0 quote="'" backslash='\'
    {
        IFS= read -r section || return 1
        case "$section" in *=*) section=${section%%=*};; *) return 1;; esac
        [ -n "$section" ] || return 1
        while IFS= read -r line; do
            if [ "$quoted" = 0 ]; then
                case "$line" in
                    "$section".*=*)
                        line=${line#"$section".}
                        "${2:-fs_uci_key}" "${line%%=*}" "${line#*=}" || return 1;;
                    *) return 1;;
                esac
            fi
            while [ "${line#*"$quote"}" != "$line" ]; do
                case "$quoted:${line%%"$quote"*}" in
                    0:*"$backslash") ;;
                    *) quoted=$((1 - quoted));;
                esac
                line=${line#*"$quote"}
            done
        done
    } <<EOF
$1
EOF
    [ "$quoted" = 0 ]
}
# Read committed options only. A successful start lookup returns the validated
# daemon target, or an empty string for explicit off (no target required).
fs_monitor_config() (
    local committed section options target=$fs_default_target enabled=1
    umask 077
    committed=$(mktemp -d /tmp/flowsense-committed.XXXXXX) || return 1
    trap 'rm -rf "$committed"' EXIT
    trap 'exit 1' HUP INT TERM
    section=$(uci -c /etc/config -C "$committed" -t "$committed" -q show npu-monitor.@jitter[0]) || return 1
    options=$(fs_uci_options "$section") || return 1
    # Only a confirmed absent option inherits the default.
    case " $options" in *' enabled '*)
        enabled=$(uci -c /etc/config -C "$committed" -t "$committed" -q get npu-monitor.@jitter[0].enabled) || return 1;;
    esac
    case "$enabled" in 0) [ "$1" != start ] || return 0;; 1) :;; *) return 1;; esac
    case " $options" in *' target '*)
        target=$(uci -c /etc/config -C "$committed" -t "$committed" -q get npu-monitor.@jitter[0].target) || return 1;;
    esac
    if ! fs_target "$target"; then
        [ "$1" != start ] && [ "$enabled" = 0 ] || return 1
        printf '{"enabled":false,"target":null}'
        return 0
    fi
    if [ "$1" = start ]; then
        printf '%s' "$target"
    else
        [ "$enabled" = 1 ] && enabled=true || enabled=false
        printf '{"enabled":%s,"target":"%s"}' "$enabled" "$target"
    fi
)
fs_read() {
    local value
    read -r value < "$1" 2>/dev/null || { printf null; return; }
    if fs_uint "$value"; then printf '%s' "$value"; else printf null; fi
}
