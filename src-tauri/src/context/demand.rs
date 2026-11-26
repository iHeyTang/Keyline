use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::{extensions, raycast};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ContextField {
    Application,
    Location,
    Target,
    Window,
    WindowElements,
    Page,
    SelectedText,
    SelectedImage,
    SelectedFiles,
    PointerColor,
}

pub(crate) type ContextDemand = BTreeSet<ContextField>;

const AGENT_HANDOFF: &[ContextField] = &[
    ContextField::Application,
    ContextField::SelectedText,
    ContextField::SelectedImage,
    ContextField::SelectedFiles,
];
const MENU_RANKING: &[ContextField] = &[
    ContextField::Application,
    ContextField::Location,
    ContextField::SelectedText,
    ContextField::SelectedImage,
];

// Call each provider at most once for the whole menu and keep the result tied to the trigger.
pub(super) fn capture_plan(
    fields: &ContextDemand,
    desktop: impl FnOnce() -> super::ContextSnapshot,
    color: impl FnOnce() -> super::ColorSample,
) -> super::ContextSnapshot {
    let pointer_color = fields.contains(&ContextField::PointerColor).then(color);
    let mut snapshot = if fields
        .iter()
        .any(|field| *field != ContextField::PointerColor)
    {
        desktop()
    } else {
        super::ContextSnapshot::default()
    };
    match pointer_color {
        Some(Ok(value)) => snapshot.pointer_color = value,
        Some(Err(_)) => {
            snapshot
                .missing_permissions
                .insert(ContextField::PointerColor);
        }
        None => {}
    }
    snapshot
}

pub(super) fn for_gesture(app: &AppHandle) -> ContextDemand {
    let mut fields: ContextDemand = AGENT_HANDOFF.iter().chain(MENU_RANKING).copied().collect();
    if let Ok(enabled) = extensions::read_enablement(app) {
        extensions::add_context_demand(app, &enabled, &mut fields);
        raycast::add_context_demand(app, &enabled, &mut fields);
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn unused_providers_are_skipped_and_multiple_consumers_share_one_sample() {
        let mut fields = ContextDemand::new();
        let reads = Cell::new(0);
        let sample = || {
            reads.set(reads.get() + 1);
            Ok(Some("#123456".to_owned()))
        };
        let unused_desktop = || panic!("unrequested desktop capture");
        assert!(capture_plan(&fields, unused_desktop, sample)
            .pointer_color
            .is_none());
        fields.extend(AGENT_HANDOFF.iter().chain(MENU_RANKING).copied());
        assert!(capture_plan(&fields, Default::default, sample)
            .pointer_color
            .is_none());
        assert_eq!(reads.get(), 0);
        fields.extend([ContextField::PointerColor, ContextField::PointerColor]);
        assert_eq!(
            capture_plan(&fields, Default::default, sample)
                .pointer_color
                .as_deref(),
            Some("#123456")
        );
        assert_eq!(reads.get(), 1);
        assert!(capture_plan(&fields, Default::default, || Err(
            super::super::PermissionRequired
        ))
        .missing_permissions
        .contains(&ContextField::PointerColor));
        fields.clear();
        fields.insert(ContextField::PointerColor);
        assert!(capture_plan(&fields, unused_desktop, || Ok(None))
            .pointer_color
            .is_none());
    }
}
