#!/bin/sh
# Bridge compatibility knobs require the corresponding br_netfilter interfaces.
. /usr/share/libubox/jshn.sh

acc_keys='call-iptables call-ip6tables call-arptables filter-vlan-tagged filter-pppoe-tagged pass-vlan-input-dev'
acc_files='12-apmode-offload.conf 14-vlan-offload.conf 15-pppoe-offload.conf'
acc_bit_file() {
    local v line invalid=0
    # Match cat's trailing-newline removal without accepting extra data lines.
    { IFS= read -r v || [ -n "$v" ]
      while IFS= read -r line || [ -n "$line" ]; do [ -z "$line" ] || invalid=1; done
    } 2>/dev/null < "$1" || { acc_bit=null; return; }
    case "$invalid:$v" in 0:0|0:1) acc_bit=$v;; *) acc_bit=null;; esac
}
acc_read() {
    local acc_bit
    acc_bit_file "/proc/sys/net/bridge/bridge-nf-$1"
    printf %s "$acc_bit"
}
acc_config_load() {
    local f
    # sysctl init applies these in this order; a missing optional file is not
    # missing support. Kernel defaults: call-*=1, filter/pass=0 (Linux 6.18).
    set -- /dev/null
    for f in /etc/sysctl.d/*.conf /etc/sysctl.conf; do
        [ ! -f "$f" ] || set -- "$@" "$f"
    done
    awk -v keys="$acc_keys" '
        BEGIN { count=split(keys,k," "); for(i=1;i<=count;i++) values[k[i]]=(k[i]~/^call-/)?1:0 }
        { sub(/[;#].*$/, ""); gsub(/^[ \t]+|[ \t]+$/, ""); n=split($0,a,"=");
          gsub(/[ \t]/,"",a[1]); gsub(/\//,".",a[1]);
          if(sub(/^net\.bridge\.bridge-nf-/, "", a[1]) && a[1] in values) {
              gsub(/[ \t]/,"",a[2]); values[a[1]]=(n==2 && a[2]~/^[01]$/)?a[2]:"null"
          } }
        END { for(i=1;i<=count;i++) print k[i] "=" values[k[i]] }' "$@" 2>/dev/null
}
acc_config() {
    local entry
    # One snapshot per getter or transaction phase, never across publication.
    for entry in $acc_config_snapshot; do
        case "$entry" in "$1="*) printf '%s' "${entry#*=}"; return;; esac
    done
    printf null
}
acc_vlan_filtering() {
    local f acc_bit result=0
    if [ -n "$acc_filtering_snapshot" ]; then printf %s "$acc_filtering_snapshot"; return; fi
    for f in /sys/class/net/*/bridge/vlan_filtering; do
        [ -e "$f" ] || continue
        acc_bit_file "$f"
        case "$acc_bit" in 1) result=1;; 0) :;; *) printf null; return;; esac
    done
    printf %s "$result"
}
acc_hardware() {
    local data entries entry kind family table name text flags flag value result=0
    # Official fw4 uses inet; some firmware also owns bridge fw4 flowtables.
    # Discover either without requiring a bridge table. Failed reads stay unknown.
    data=$(nft -j list flowtables 2>/dev/null) || { printf null; return; }
    json_load "$data" >/dev/null 2>&1 || { printf null; return; }
    json_get_type kind nftables
    [ "$kind" = array ] || { printf null; return; }
    json_select nftables || { printf null; return; }
    json_get_keys entries
    for entry in $entries; do
        json_select "$entry"
        json_get_type kind flowtable
        if [ "$kind" = object ]; then
            json_select flowtable
            json_get_var family family; json_get_var table table; json_get_var name name
            if [ "$table" = fw4 ] && { [ "$family" = inet ] || [ "$family" = bridge ]; }; then
                json_get_type kind flags
                if [ "$kind" = array ]; then
                    json_select flags; json_get_keys flags
                    for flag in $flags; do json_get_var value "$flag"; [ "$value" != offload ] || result=1; done
                    json_select ..
                else
                    # nft 1.1.6 omits flowtable flags from JSON output. Query
                    # the exact discovered table, not table existence or PPE load.
                    [ -n "$name" ] || { printf null; return; }
                    text=$(nft list flowtable "$family" "$table" "$name" 2>/dev/null) || { printf null; return; }
                    # An empty or truncated reply is not a table without offload.
                    value=$(printf '%s\n' "$text" | awk -v family="$family" -v name="$name" '
                        !NF { next }
                        stage==0 && $1=="table" && $2==family && $3=="fw4" && $4=="{" { stage=1; next }
                        stage==1 && $1=="flowtable" && $2==name && $3=="{" { stage=2; next }
                        (stage==2 || stage==3) && $1=="}" { stage++; next }
                        stage!=2 { exit 1 }
                        $1=="flags" { gsub(/[,;]/," "); for(i=2;i<=NF;i++) if($i=="offload") found=1 }
                        END { if(stage!=4) exit 1; print found ? 1 : 0 }') || { printf null; return; }
                    case "$value" in 1) result=1;; 0) :;; *) printf null; return;; esac
                fi
            fi
            json_select ..
        fi
        json_select ..
    done
    printf %s "$result"
}
# Set acc_hw_config's local flags only for complete quoted fw4 booleans.
# Multiline flags (including trailing newlines) lack a closing quote here.
acc_hw_flag() {
    case "$1" in flow_offloading|flow_offloading_hw) ;; *) return 0;; esac
    case "$2" in
        "'1'"|"'on'"|"'true'"|"'yes'")
            if [ "$1" = flow_offloading ]; then sw=1; else hw=1; fi;;
        "'0'"|"'off'"|"'false'"|"'no'") :;;
        *) return 1;;
    esac
}
acc_hw_config() (
    # A normal UCI read includes other sessions' saved deltas and overrides.
    # Use only committed /etc/config bytes and a private empty search path.
    local sw=0 hw=0 committed section
    umask 077
    committed=$(mktemp -d /tmp/flowsense-committed.XXXXXX) || { printf null; return; }
    trap 'rm -rf "$committed"' EXIT
    trap 'exit 1' HUP INT TERM
    section=$(uci -c /etc/config -C "$committed" -t "$committed" -q show firewall.@defaults[0]) || { printf null; return; }
    # Read both options from one committed generation, with absent flags off.
    fs_uci_options "$section" acc_hw_flag || { printf null; return; }
    case "$sw:$hw" in 1:1) printf 1;; *) printf 0;; esac
)
acc_and() {
    local v result=1
    for v in "$@"; do [ "$v" != null ] || { printf null; return; }; [ "$v" = 1 ] || result=0; done
    printf %s "$result"
}
acc_ap() {
    local reader=$1 filtering a b c
    filtering=$(acc_vlan_filtering)
    a=$($reader call-iptables); b=$($reader call-ip6tables); c=$($reader call-arptables)
    case "$filtering" in
        0) acc_and "$a" "$b" "$c";;
        1) acc_and "$a" "$b" "$c" "$($reader filter-vlan-tagged)" "$($reader pass-vlan-input-dev)";;
        *) printf null;;
    esac
}
# Emit each runtime boolean inline, without a capturing shell per feature.
acc_feature() {
    printf '"%s":{"supported":%s,"enabled":' "$1" "$2"
    boolean "$3"
    printf '%s}' "$4"
}
get_acceleration() {
    local hw=null acc_config_snapshot acc_filtering_snapshot key path acc_bit support
    local hardware_config= vlan_config= pppoe_config= ap_config=
    local vlan vlan_support pppoe pppoe_support ap_support=true ap=1
    # One pass, no per-knob subshells. Missing overrides unreadable for support.
    acc_filtering_snapshot=$(acc_vlan_filtering)
    local mode=${1:-}
    case "$acc_filtering_snapshot" in 0|1) ;; *) ap=null;; esac
    for key in $acc_keys; do
        path="/proc/sys/net/bridge/bridge-nf-$key"
        acc_bit_file "$path"
        support=true
        if [ ! -e "$path" ]; then support=false
        elif [ "$acc_bit" = null ]; then support=null; fi
        case "$key" in
            filter-pppoe-tagged) pppoe=$acc_bit; pppoe_support=$support; continue;;
            filter-vlan-tagged) vlan=$acc_bit; vlan_support=$support;;
        esac
        case "$key:$acc_filtering_snapshot" in
            filter-vlan-tagged:0|pass-vlan-input-dev:0) continue;;
            filter-vlan-tagged:null|pass-vlan-input-dev:null) support=null;;
        esac
        case "$acc_bit:$ap" in null:*) ap=null;; 0:1) ap=0;; esac
        case "$support:$ap_support" in false:*) ap_support=false;; null:true) ap_support=null;; esac
    done
    [ ! -d /sys/kernel/debug/ppe ] || { command -v nft >/dev/null && hw=true; }
    # Only the full settings/legacy getter needs committed configuration.
    if [ "$mode" != status ]; then
        acc_config_snapshot=$(acc_config_load) || acc_config_snapshot=null
        hardware_config=',"configured":'$(boolean "$(acc_hw_config)")
        vlan_config=',"configured":'$(boolean "$(acc_config filter-vlan-tagged)")
        pppoe_config=',"configured":'$(boolean "$(acc_config filter-pppoe-tagged)")
        ap_config=',"configured":'$(boolean "$(acc_ap acc_config)")
    fi
    printf '{'; acc_feature hardware "$hw" "$(acc_hardware)" "$hardware_config"
    printf ','; acc_feature vlan "$vlan_support" "$vlan" "$vlan_config"
    printf ','; acc_feature pppoe "$pppoe_support" "$pppoe" "$pppoe_config"
    printf ','; acc_feature ap "$ap_support" "$ap" "$ap_config"
    printf '}'
}
acc_error() { printf '{"success":false,"error":"%s"}' "$1"; }
acc_put() { printf '%s\n' "$2" > "/proc/sys/net/bridge/bridge-nf-$1" && [ "$(acc_read "$1")" = "$2" ]; }
acc_pending() { local changes; changes=$(uci -q changes firewall) && [ -z "$changes" ]; }
acc_private() { uci -c "$tmp/config" -C "$tmp/override" -t "$tmp/delta" "$@"; }
acc_restart_firewall() {
    # fw4 owns its flowtables and cleanup; bridge tables are not required.
    # Apply and rollback share one synchronous restart and UCI/nft readback.
    /etc/init.d/firewall restart >/dev/null 2>&1
}
acc_apply() {
    local key file acc_config_snapshot=
    if [ "$hardware" != -1 ]; then
        acc_private set "firewall.@defaults[0].flow_offloading=$hardware" &&
        acc_private set "firewall.@defaults[0].flow_offloading_hw=$hardware" && acc_private commit firewall || return 1
        acc_pending && cmp -s /etc/config/firewall "$tmp/firewall" || return 1
        published=1
        cp "$tmp/config/firewall" /etc/config/firewall || return 1
        acc_restart_firewall || return 1
    fi
    for file in $acc_files; do
        [ -f "$tmp/new/$file" ] || continue
        # Mark before copying: a failed copy can leave a partial destination.
        attempted_files="$attempted_files $file"
        cp "$tmp/new/$file" "/etc/sysctl.d/$file" || return 1
    done
    for key in $acc_keys; do
        [ -f "$tmp/want/$key" ] || continue
        # A failed store/readback may already have changed the runtime value.
        attempted_keys="$attempted_keys $key"
        acc_put "$key" "$(cat "$tmp/want/$key")" || return 1
    done
    if [ "$hardware" != -1 ]; then
        [ "$(acc_hw_config)" = "$hardware" ] && [ "$(acc_hardware)" = "$hardware" ] || return 1
    fi
    if [ -n "$attempted_keys" ]; then
        acc_config_snapshot=$(acc_config_load) || return 1
    fi
    for key in $acc_keys; do
        [ ! -f "$tmp/want/$key" ] || { [ "$(acc_read "$key")" = "$(cat "$tmp/want/$key")" ] && [ "$(acc_config "$key")" = "$(cat "$tmp/want/$key")" ]; } || return 1
    done
}
acc_rollback() {
    local file key failed=0
    for file in $attempted_files; do
        if [ -f "$tmp/old/$file" ]; then cp -p "$tmp/old/$file" "/etc/sysctl.d/$file" || failed=1
        else rm -f "/etc/sysctl.d/$file" || failed=1; fi
    done
    if [ "$published" = 1 ]; then
        cp -p "$tmp/firewall" /etc/config/firewall || failed=1
        acc_restart_firewall || failed=1
        cmp -s /etc/config/firewall "$tmp/firewall" && [ "$(acc_hardware)" = "$oldhw" ] && acc_pending || failed=1
    fi
    for key in $attempted_keys; do
        acc_put "$key" "$(cat "$tmp/old/$key")" || failed=1
    done
    for file in $attempted_files; do
        if [ -f "$tmp/old/$file" ]; then cmp -s "$tmp/old/$file" "/etc/sysctl.d/$file" || failed=1
        else [ ! -e "/etc/sysctl.d/$file" ] || failed=1; fi
    done
    return "$failed"
}
set_acceleration() (
    local acc_config_snapshot=
    local input names name type value hardware vlan pppoe ap filtering key file tmp oldhw configured_hw armed=0 published=0 attempted_files= attempted_keys=
    read -r input
    json_load "$input" >/dev/null 2>&1 || { acc_error invalid; exit; }
    json_get_keys names
    # uhttpd adds this transport metadata after checking session ACLs;
    # rpcd forwards it alongside the method arguments. It is not a setting.
    for name in $names; do
        case "$name" in hardware|vlan|pppoe|ap|ubus_rpc_session) :;; *) acc_error invalid; exit;; esac
    done
    for name in hardware vlan pppoe ap; do
        json_get_type type "$name"; json_get_var value "$name"
        [ "$type" = int ] || { acc_error invalid; exit; }
        case "$value" in -1|0|1) export "$name=$value";; *) acc_error invalid; exit;; esac
    done
    umask 077
    command -v flock >/dev/null 2>&1 || { acc_error busy; exit; }
    # fd 9 belongs to the enclosing Settings Apply. Keep both locks through
    # rollback and inherited synchronous children, releasing on last close.
    # Never unlink this inode or reuse the legacy mkdir lock's path.
    { command exec 8>> /var/run/flowsense-acceleration.flock; } 2>/dev/null || { acc_error busy; exit; }
    flock -n 8 2>/dev/null || { acc_error busy; exit; }
    tmp=$(mktemp -d /tmp/flowsense-acceleration.XXXXXX) || { acc_error prepare; exit; }
    trap '[ "$armed" = 0 ] || acc_rollback >/dev/null; rm -rf "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    mkdir "$tmp/old" "$tmp/new" "$tmp/want" "$tmp/config" "$tmp/override" "$tmp/delta" || { acc_error prepare; exit; }
    filtering=0
    if [ "$vlan:$ap" != -1:-1 ]; then
        filtering=$(acc_vlan_filtering)
        case "$filtering" in 0|1) ;; *) acc_error read; exit;; esac
        acc_filtering_snapshot=$filtering
    fi
    if [ "$vlan:$pppoe:$ap" != -1:-1:-1 ]; then
        acc_config_snapshot=$(acc_config_load) || { acc_error read; exit; }
    fi
    # Do not silently undo VLAN while enabling AP, or disable an unchanged AP.
    if [ "$filtering" = 1 ]; then
        if [ "$ap" = 1 ] && [ "$vlan" != 1 ] && { [ "$vlan" = 0 ] || [ "$(acc_read filter-vlan-tagged)" != 1 ] || [ "$(acc_config filter-vlan-tagged)" != 1 ]; }; then acc_error ap_requires_vlan; exit; fi
        if [ "$vlan" = 0 ] && [ "$ap" = -1 ] && { [ "$(acc_ap acc_read)" != 0 ] || [ "$(acc_ap acc_config)" != 0 ]; }; then acc_error ap_requires_vlan; exit; fi
    fi
    # Check shared staging before discarding even an unchanged hardware request.
    if [ "$hardware" != -1 ]; then
        acc_pending || { acc_error pending_changes; exit; }
        oldhw=$(acc_hardware)
        [ "$oldhw" != null ] || { acc_error read; exit; }
        configured_hw=$(acc_hw_config)
        [ "$configured_hw" != null ] || { acc_error read; exit; }
        [ "$oldhw:$configured_hw" != "$hardware:$hardware" ] || hardware=-1
    fi
    # Compare both sides: matching runtime alone must not hide boot-time drift.
    # Keep the original AP/VLAN conflict checks above, before normalization.
    if [ "$ap" != -1 ] && [ "$(acc_ap acc_read)" = "$ap" ] && [ "$(acc_ap acc_config)" = "$ap" ]; then
        # VLAN-on can activate an AP that is currently off only due to VLAN.
        value=0
        if [ "$ap:$vlan:$filtering" = 0:1:1 ]; then
            for name in acc_read acc_config; do
                [ "$(acc_and "$($name call-iptables)" "$($name call-ip6tables)" "$($name call-arptables)" "$($name pass-vlan-input-dev)")" = 0 ] || value=1
            done
        fi
        [ "$value" != 0 ] || ap=-1
    fi
    [ "$vlan" = -1 ] || [ "$(acc_read filter-vlan-tagged)" != "$vlan" ] || [ "$(acc_config filter-vlan-tagged)" != "$vlan" ] || vlan=-1
    [ "$pppoe" = -1 ] || [ "$(acc_read filter-pppoe-tagged)" != "$pppoe" ] || [ "$(acc_config filter-pppoe-tagged)" != "$pppoe" ] || pppoe=-1
    [ "$hardware:$vlan:$pppoe:$ap" != -1:-1:-1:-1 ] || { printf '{"success":true}'; exit; }
    if [ "$hardware" != -1 ]; then
        [ ! -L /etc/config/firewall ] && cp -p /etc/config/firewall "$tmp/firewall" && cp -p "$tmp/firewall" "$tmp/config/firewall" || { acc_error read; exit; }
    fi
    if [ "$vlan" != -1 ]; then
        printf '%s\n' "$vlan" > "$tmp/want/filter-vlan-tagged" || { acc_error prepare; exit; }
        printf 'net.bridge.bridge-nf-filter-vlan-tagged=%s\n' "$vlan" > "$tmp/new/14-vlan-offload.conf" || { acc_error prepare; exit; }
    fi
    if [ "$pppoe" != -1 ]; then
        printf '%s\n' "$pppoe" > "$tmp/want/filter-pppoe-tagged" || { acc_error prepare; exit; }
        printf 'net.bridge.bridge-nf-filter-pppoe-tagged=%s\n' "$pppoe" > "$tmp/new/15-pppoe-offload.conf" || { acc_error prepare; exit; }
    fi
    if [ "$ap" != -1 ]; then
        for key in call-iptables call-ip6tables call-arptables; do
            printf '%s\n' "$ap" > "$tmp/want/$key" || { acc_error prepare; exit; }
            printf 'net.bridge.bridge-nf-%s=%s\n' "$key" "$ap" >> "$tmp/new/12-apmode-offload.conf" || { acc_error prepare; exit; }
        done
        # Without filtering, pass-vlan-input-dev is not an AP dependency.
        if [ "$filtering" = 1 ]; then
            value=$(acc_config pass-vlan-input-dev)
            [ "$ap" != 1 ] || value=1
            [ "$value" != null ] || { acc_error read; exit; }
            printf '%s\n' "$value" > "$tmp/want/pass-vlan-input-dev" || { acc_error prepare; exit; }
            printf 'net.bridge.bridge-nf-pass-vlan-input-dev=%s\n' "$value" >> "$tmp/new/12-apmode-offload.conf" || { acc_error prepare; exit; }
        fi
        # Keep independent legacy assignments in place without copying overrides.
        file=/etc/sysctl.d/12-apmode-offload.conf
        if [ -e "$file" ] || [ -L "$file" ]; then
            [ -f "$file" ] && [ ! -L "$file" ] || { acc_error prepare; exit; }
            value=$(awk -v filtering="$filtering" '{ line=$0; sub(/[;#].*$/, "", line); sub(/=.*/, "", line)
                           gsub(/[ \t]/, "", line); gsub(/\//, ".", line)
                           if (line=="net.bridge.bridge-nf-filter-vlan-tagged" || line=="net.bridge.bridge-nf-filter-pppoe-tagged" ||
                               (!filtering && line=="net.bridge.bridge-nf-pass-vlan-input-dev")) print }' "$file") || { acc_error prepare; exit; }
            if [ -n "$value" ]; then
                printf '%s\n' "$value" >> "$tmp/new/12-apmode-offload.conf" || { acc_error prepare; exit; }
            fi
        fi
    fi
    for file in $acc_files; do
        [ -f "$tmp/new/$file" ] || continue
        [ ! -L "/etc/sysctl.d/$file" ] || { acc_error prepare; exit; }
        [ ! -e "/etc/sysctl.d/$file" ] || { [ -f "/etc/sysctl.d/$file" ] && cp -p "/etc/sysctl.d/$file" "$tmp/old/$file"; } || { acc_error prepare; exit; }
    done
    for key in $acc_keys; do
        [ -f "$tmp/want/$key" ] || continue
        value=$(acc_read "$key")
        [ "$value" != null ] && [ -w "/proc/sys/net/bridge/bridge-nf-$key" ] || { acc_error unsupported; exit; }
        printf '%s\n' "$value" > "$tmp/old/$key" || { acc_error prepare; exit; }
    done
    armed=1
    if acc_apply; then armed=0; printf '{"success":true}'
    else
        if acc_rollback; then acc_error apply; else acc_error rollback; fi
        armed=0
    fi
)
