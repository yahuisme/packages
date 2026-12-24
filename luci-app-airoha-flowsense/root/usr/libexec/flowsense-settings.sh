# Private, persistent FlowSense staging; never uses LuCI's shared UCI savedir.
. /usr/share/libubox/jshn.sh
fs_settings_dir=/etc/flowsense

settings_parse() {
    json_load "$1" >/dev/null 2>&1 || return 1
    settings_fields
}
settings_fields() {
    local names name type value
    json_get_keys names
    for name in $names; do
        case "$name" in hardware|vlan|pppoe|ap|enabled|target|ubus_rpc_session) ;; expected) [ "$1" = saveSettings ] || return 1;; *) return 1;; esac
    done
    for name in hardware vlan pppoe ap enabled; do
        json_get_type type "$name"; json_get_var value "$name"
        [ "$type" = int ] || return 1
        case "$value" in -1|0|1) ;; *) return 1;; esac
        export "settings_$name=$value"
    done
    json_get_type type target; json_get_var settings_target target
    [ "$type" = string ] || return 1
    if [ "$settings_enabled" = -1 ]; then [ -z "$settings_target" ] || return 1
    else fs_target "$settings_target" || return 1; fi
}
settings_json() {
    printf '{"hardware":%s,"vlan":%s,"pppoe":%s,"ap":%s,"enabled":%s,"target":"%s"}' "$settings_hardware" "$settings_vlan" "$settings_pppoe" "$settings_ap" "$settings_enabled" "$settings_target"
}
# Only reuse our own canonical, single-link file in a private directory.
# BusyBox ls is available even without stat; check size too, since command
# substitution strips trailing newlines. Unknown metadata forces a fresh write.
settings_match() {
    local dir=$1 file=$1/pending.json desired current meta
    [ -f "$file" ] && [ -O "$file" ] || return 1
    meta=$(ls -ldn "$dir") || return 1
    [ "${meta%% *}" = drwx------ ] || return 1
    desired=$(settings_json) || return 1
    meta=$(ls -ldn "$file") || return 1
    set -- $meta
    [ "$1:$2:$5" = "-rw-------:1:${#desired}" ] &&
        current=$(cat "$file") && [ "$current" = "$desired" ]
}
settings_write() {
    local tmp
    tmp=$(mktemp "$fs_settings_dir/.pending.XXXXXX") || return 1
    settings_json > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$fs_settings_dir/pending.json" && return 0
    rm -f "$tmp"; return 1
}
settings_error() { printf '{"success":false,"error":"%s"}' "$1"; }
settings_result() {
    json_init
    [ "$success" = true ] && json_add_boolean success 1 || json_add_boolean success 0
    json_add_string acceleration "$acceleration"; json_add_string monitor "$monitor"
    [ -z "$storage_error" ] || json_add_string error "$storage_error"
    [ -z "$acceleration_error" ] || json_add_string acceleration_error "$acceleration_error"
    [ -z "$monitor_error" ] || json_add_string monitor_error "$monitor_error"
    json_dump
}
settings_checkpoint_error() { success=false; storage_error=storage; settings_result; }
settings_rpc() (
    local input result value expected expected_json= expected_type acceleration=unchanged monitor=unchanged success=true acceleration_error= monitor_error= storage_error=
    umask 077
    if [ "$1" = getSettings ]; then
        local pending=null error=
        if [ -L "$fs_settings_dir" ]; then error=storage
        elif [ -f "$fs_settings_dir/pending.json" ] && [ ! -L "$fs_settings_dir/pending.json" ]; then
            if ! input=$(cat "$fs_settings_dir/pending.json"); then error=storage
            elif settings_parse "$input"; then pending=$(settings_json)
            else error=invalid; fi
        elif [ -e "$fs_settings_dir/pending.json" ] || [ -L "$fs_settings_dir/pending.json" ]; then error=storage; fi
        # Read committed monitor independently, including on pending read errors.
        # Settings does not need uptime, jitter or physical-interface telemetry.
        printf '{"monitor":'; get_monitor
        if [ -n "$error" ]; then printf ',"success":false,"error":"%s"}' "$error"
        else printf ',"success":true,"pending":%s}' "$pending"; fi
        exit
    fi
    settings_lock || { settings_error busy; exit; }
    trap 'exit 1' HUP INT TERM
    # Check paths and compare pending under the same lock as publication.
    [ ! -L "$fs_settings_dir" ] && [ ! -L "$fs_settings_dir/pending.json" ] || { settings_error storage; exit; }
    [ ! -e "$fs_settings_dir" ] || { [ -d "$fs_settings_dir" ] && [ -O "$fs_settings_dir" ]; } || { settings_error storage; exit; }
    [ ! -e "$fs_settings_dir/pending.json" ] || [ -f "$fs_settings_dir/pending.json" ] || { settings_error storage; exit; }
    read -r input
    json_load "$input" >/dev/null 2>&1 || { settings_error invalid; exit; }
    json_get_type expected_type expected
    if [ -n "$expected_type" ]; then
        [ "$expected_type" = string ] || { settings_error invalid; exit; }
        json_get_var expected expected
        # Save distinguishes a reviewed absence from a legacy, unconditional write.
        if [ "$1:$expected" = saveSettings:null ]; then
            [ ! -e "$fs_settings_dir/pending.json" ] || { settings_error busy; exit; }
        else
            settings_parse "$expected" || { settings_error invalid; exit; }
            expected_json=$(settings_json) || { settings_error invalid; exit; }
            [ -f "$fs_settings_dir/pending.json" ] || { settings_error busy; exit; }
        fi
    fi
    # Both replacing a reviewed record and applying it require the same lock.
    if [ "$1" = applySettings ] || [ -n "$expected_json" ]; then
        [ -f "$fs_settings_dir/pending.json" ] || { printf '{"success":true,"acceleration":"unchanged","monitor":"unchanged"}'; exit; }
        value=$(cat "$fs_settings_dir/pending.json") || { settings_error storage; exit; }
        settings_parse "$value" || { settings_error invalid; exit; }
        [ -z "$expected_type" ] || [ "$(settings_json)" = "$expected_json" ] || { settings_error busy; exit; }
    fi
    case "$1" in
        saveSettings)
            if [ -n "$expected_json" ]; then
                json_load "$input" >/dev/null 2>&1 || { settings_error invalid; exit; }
            fi
            settings_fields saveSettings || { settings_error invalid; exit; }
            # An empty checkpoint still matters if there's a previous record.
            if [ ! -f "$fs_settings_dir/pending.json" ] &&
               [ "$settings_hardware:$settings_vlan:$settings_pppoe:$settings_ap:$settings_enabled" = '-1:-1:-1:-1:-1' ]; then
                printf '{"success":true}'; exit
            fi
            if ! settings_match "$fs_settings_dir"; then
                mkdir -p "$fs_settings_dir" && chmod 700 "$fs_settings_dir" && settings_write || { settings_error storage; exit; }
            fi
            printf '{"success":true}';;
        applySettings)
            chmod 700 "$fs_settings_dir" || { settings_error storage; exit; }
            if [ "$settings_hardware:$settings_vlan:$settings_pppoe:$settings_ap" != '-1:-1:-1:-1' ]; then
                result=$(printf '{"hardware":%s,"vlan":%s,"pppoe":%s,"ap":%s}\n' "$settings_hardware" "$settings_vlan" "$settings_pppoe" "$settings_ap" | set_acceleration)
                json_load "$result"; json_get_var value success
                if [ "$value" = 1 ]; then
                    acceleration=applied
                    settings_hardware=-1; settings_vlan=-1; settings_pppoe=-1; settings_ap=-1
                    settings_write || { settings_checkpoint_error; exit; }
                else acceleration=failed; success=false; json_get_var acceleration_error error; fi
            fi
            if [ "$settings_enabled" != -1 ]; then
                result=$(printf '{"target":"%s","enabled":%s}\n' "$settings_target" "$settings_enabled" | set_monitor_locked)
                json_load "$result"; json_get_var value success
                if [ "$value" = 1 ]; then
                    monitor=applied; settings_enabled=-1; settings_target=
                    settings_write || { settings_checkpoint_error; exit; }
                else monitor=failed; success=false; json_get_var monitor_error error; fi
            fi
            if [ "$success" = true ]; then rm -f "$fs_settings_dir/pending.json" || { settings_checkpoint_error; exit; }; fi
            settings_result;;
    esac
)
