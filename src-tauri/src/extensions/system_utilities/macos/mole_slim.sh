# Use the installed Mole's scanner, signature checks, and Trash-based replacement.
# Only the noninteractive selection boundary belongs to Keyline.
MOLE_TEST_MODE=1
source "$1"
unset MOLE_TEST_MODE MOLE_TEST_NO_AUTH
mode=$2
shift 2
slim_preflight

plan_digest() {
    LC_ALL=C sort "$1" | shasum -a 256 | cut -d ' ' -f 1
}

progress() {
    printf '%s: %s\n' "$1" "$(mole_terminal_safe_text "$2")" >&2
}

if [[ "$mode" == inventory ]]; then
    # Match Mole's discovery scope without doing an unbounded batch inspection.
    while IFS= read -r root; do
        [[ -d "$root" ]] || continue
        for dir in "$root" "$root"/*; do
            if [[ "$dir" != "$root" ]]; then
                [[ "$dir" != *.app && -d "$dir" && ! -L "$dir" ]] || continue
            fi
            for app in "$dir"/*.app; do
                [[ -e "$app" || -L "$app" ]] && printf '%s\0' "$app"
            done
        done
    done < <(slim_app_roots)
    exit 0
fi

if [[ "$mode" == probe ]]; then
    app=$1
    [[ -z "$(slim_skip_reason "$app" false)" ]] || exit 0
    team=$(slim_signing_team "$app") || exit 0
    plan_file=$(create_temp_file)
    bytes=$(slim_plan_app "$app" "$plan_file") || exit 0
    [[ "$bytes" =~ ^[0-9]+$ && "$bytes" -gt 0 ]] || exit 0
    identity=$(mole_deletion_identity "$app") || exit 0
    gatekeeper=0
    run_with_timeout "$SLIM_SCAN_GATEKEEPER_TIMEOUT_SEC" spctl --assess --type execute "$app" \
        >/dev/null 2>&1 </dev/null || gatekeeper=$?
    [[ "$gatekeeper" -ne 3 ]] || exit 0
    name=${app##*/}
    printf '%s\0' "$app" "${name%.app}" "$bytes" "$identity" "$team" "$(plan_digest "$plan_file")"
    exit 0
fi

log_operation_session_start slim
while [[ $# -ge 5 ]]; do
    app=$1 bytes=$2 identity=$3 team=$4 digest=$5
    shift 5
    progress '正在核对应用' "$app"
    name=${app##*/}
    reason=$(slim_skip_reason "$app")
    if [[ -z "$reason" ]]; then
        current_identity=$(mole_deletion_identity "$app") || current_identity=""
        current_team=$(slim_signing_team "$app") || current_team=""
        plan_file=$(create_temp_file)
        if [[ "$current_identity" != "$identity" || "$current_team" != "$team" ]] ||
            ! current_bytes=$(slim_plan_app "$app" "$plan_file") ||
            [[ "$current_bytes" != "$bytes" || "$(plan_digest "$plan_file")" != "$digest" ]]; then
            reason="changed since scan"
        fi
    fi
    if [[ -z "$reason" ]]; then
        progress '正在精简并验证' "$app"
        SLIM_APP_PATHS=("$app")
        SLIM_APP_NAMES=("${name%.app}")
        SLIM_APP_BYTES=("$bytes")
        SLIM_APP_IDENTITIES=("$identity")
        SLIM_APP_TEAMS=("$team")
        SLIM_APP_PLANS=("$plan_file")
        before=$total_slimmed
        slim_one_app 0 >/dev/null || exit $?
        if [[ $total_slimmed -gt $before ]]; then
            printf '%s\0' "$app" "$bytes" ""
            progress '已完成' "$app"
            continue
        fi
        reason=${SLIM_FAILED_REASONS[total_failed-1]:-unknown error}
    fi
    printf '%s\0' "$app" 0 "$reason"
done
log_operation_session_end slim "$total_slimmed" "$((total_freed_bytes / 1024))"
