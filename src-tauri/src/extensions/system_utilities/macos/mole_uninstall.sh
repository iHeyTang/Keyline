# Loaded with Mole's version-checked uninstall.sh as the first argument.
keyline_target=$2
keyline_state=$3
keyline_mode=$4
if [[ "$keyline_mode" == preview ]]; then
    export MOLE_DRY_RUN=1
fi
source "$1"

# Mole's batch workflow selects from its own inventory. Bind that selection
# to the exact path from the app row instead of doing a separate name search.
match_apps_by_name() {
    selected_apps=()
    local row path
    for row in "${apps_data[@]+"${apps_data[@]}"}"; do
        IFS='|' read -r _ path _ <<< "$row"
        if [[ "$path" == "$keyline_target" ]]; then
            selected_apps+=("$row")
        fi
    done
    [[ ${#selected_apps[@]} -eq 1 ]] || exit 42
}

if [[ "$keyline_mode" == preview ]]; then
    keyline_exclusions=()
    while IFS= read -r -d '' path; do
        keyline_exclusions+=("$path")
    done < "$keyline_state/exclusions"
    definition=$(declare -f _uninstall_collect_live_sibling_candidate)
    eval "keyline_original_$definition"
    _uninstall_collect_live_sibling_candidate() {
        local path
        for path in "${keyline_exclusions[@]+"${keyline_exclusions[@]}"}"; do
            [[ "$1" == "$path" ]] && return 1
        done
        keyline_original__uninstall_collect_live_sibling_candidate "$@"
    }
fi

definition=$(declare -f _batch_preview_and_confirm)
eval "keyline_original_$definition"
_batch_preview_and_confirm() {
    [[ ${#app_details[@]} -eq 1 ]] || exit 42
    if [[ "$keyline_mode" == preview ]]; then
        keyline_original__batch_preview_and_confirm || return $?
        printf '%s\n' "${app_details[0]}" > "$keyline_state/snapshot"
        # End after Mole renders the file list, before its pre-removal scan.
        return 2
    fi

    # Ignore the estimated size, which can change while the app is running.
    # Compare identities and removal scope before Mole can request sudo or
    # start teardown. Mole still performs its own final checks.
    local expected review expected_scope review_scope
    IFS= read -r expected < "$keyline_state/expected" || exit 42
    review=${app_details[0]}
    expected_scope=$(printf '%s' "$expected" | cut -d'|' -f1-3,5-)
    review_scope=$(printf '%s' "$review" | cut -d'|' -f1-3,5-)
    [[ "$expected_scope" == "$review_scope" ]] || exit 42
    keyline_original__batch_preview_and_confirm
}

if [[ "$keyline_mode" == preview ]]; then
    main --dry-run "$keyline_target"
else
    main "$keyline_target"
fi
