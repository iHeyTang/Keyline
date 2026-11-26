use super::{
    capture_controlled, ensure_active, friendly, mole_tasks::source_command, Captured,
    ProcessDeadline, LOG_LIMIT, MOLE_SCAN_TIMEOUT,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use objc2::{rc::autoreleasepool, runtime::NSObject};
use objc2_foundation::{NSDictionary, NSString};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Seek, Write},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Stdio,
};

const UNINSTALL_HASH: &str = "aaf3e612a1d2d2c4dca494d67b43202ff48ee4fd07a2eea2840f84f58c5954bb";
const BATCH_HASH: &str = "f37d4e61451d479b318cbc6912417a1c3ede5e3f334948d2f7fd0cb9c24747e8";
const STALE: &str = "卸载清单发生变化，请重新检查此应用。";
const ADAPTER: &str = include_str!("mole_uninstall.sh");

pub(super) struct ReviewedUninstall {
    snapshot: String,
    pub(super) details: UninstallDetails,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UninstallDetails {
    entries: Vec<UninstallEntry>,
    total_bytes: Option<u64>,
    homebrew: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UninstallEntry {
    path: String,
    kind: &'static str,
}

pub(super) fn supported_script(executable: &Path) -> Option<PathBuf> {
    let root = executable
        .canonicalize()
        .ok()?
        .parent()?
        .parent()?
        .to_path_buf();
    [root.join("libexec"), root].into_iter().find_map(|layout| {
        let script = layout.join("bin/uninstall.sh");
        let batch = layout.join("lib/uninstall/batch.sh");
        (source_matches(&script, UNINSTALL_HASH) && source_matches(&batch, BATCH_HASH))
            .then_some(script)
    })
}

pub(super) fn reviewed_executable(executable: &Path) -> Option<PathBuf> {
    if supported_script(executable).is_some() {
        return Some(executable.to_owned());
    }

    // New Mole releases reserve uninstall confirmation for Terminal. Homebrew
    // can retain the release whose preview and apply protocol Keyline reviewed.
    let resolved = executable.canonicalize().ok()?;
    let cellar = resolved.parent()?.parent()?.parent()?;
    if !cellar.ends_with("Cellar/mole") {
        return None;
    }
    let compatible = cellar.join("1.54.0/bin/mo");
    supported_script(&compatible).map(|_| compatible)
}

fn source_matches(path: &Path, expected: &str) -> bool {
    fs::read(path).is_ok_and(|source| format!("{:x}", Sha256::digest(source)) == expected)
}

fn read_bundle_id(path: &Path) -> Option<String> {
    let path = NSString::from_str(path.to_str()?);
    // Property-list dictionary keys are strings. Check the untyped value's
    // class before treating it as the identifier.
    #[allow(deprecated)]
    let plist = unsafe { NSDictionary::<NSString, NSObject>::dictionaryWithContentsOfFile(&path) }?;
    let value = plist
        .objectForKey(&NSString::from_str("CFBundleIdentifier"))?
        .downcast::<NSString>()
        .ok()?;
    let value = value.to_string();
    (!value.is_empty()).then_some(value)
}

fn write_preview_exclusions(target: &Path, mut file: fs::File) -> Result<(), String> {
    // These are only hints for a read-only preview. Every unknown path, mount
    // and package receipt still goes through Mole's original candidate check.
    autoreleasepool(|_| {
        let Some(bundle_id) = read_bundle_id(&target.join("Contents/Info.plist")) else {
            return Ok(());
        };
        let mut roots = vec![
            "/Applications".into(),
            "/System/Applications".into(),
            "/Library/Input Methods".into(),
            "/opt/homebrew/Caskroom".into(),
            "/usr/local/Caskroom".into(),
        ];
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            roots.extend([
                home.join("Applications"),
                home.join("Library/Input Methods"),
                home.join("Library/Application Support/Setapp/Applications"),
            ]);
        }
        for path in roots
            .iter()
            .flat_map(|root| crate::platform::entries_under(root, "app", 2))
        {
            let manifest = path.join("Contents/Info.plist");
            if read_bundle_id(&manifest)
                .is_some_and(|other| !other.eq_ignore_ascii_case(&bundle_id))
            {
                file.write_all(path.as_os_str().as_bytes())
                    .map_err(friendly)?;
                file.write_all(&[0]).map_err(friendly)?;
            }
        }
        Ok(())
    })
}

fn decode_entries(encoded: &str, kind: &'static str) -> Result<Vec<UninstallEntry>, String> {
    let bytes = STANDARD.decode(encoded).map_err(friendly)?;
    let text = String::from_utf8(bytes).map_err(friendly)?;
    Ok(text
        .split('\n')
        .filter(|path| !path.is_empty())
        .map(|path| UninstallEntry {
            path: path.into(),
            kind,
        })
        .collect())
}

fn review(snapshot: String, expected_path: &Path) -> Result<ReviewedUninstall, String> {
    let fields: Vec<_> = snapshot.trim_end_matches('\n').split('|').collect();
    let [_, path, _, total, related, system, _, _, brew, _, diagnostics, review, _, _, _, _, _, _] =
        fields.as_slice()
    else {
        return Err("Mole 未生成可用的卸载清单。".into());
    };
    if Path::new(path) != expected_path {
        return Err(STALE.into());
    }
    let mut entries = vec![UninstallEntry {
        kind: "app",
        path: (*path).into(),
    }];
    entries.extend(decode_entries(related, "related")?);
    entries.extend(decode_entries(system, "related")?);
    entries.extend(decode_entries(diagnostics, "related")?);
    entries.extend(decode_entries(review, "reviewOnly")?);
    let details = UninstallDetails {
        entries,
        total_bytes: total
            .parse::<u64>()
            .ok()
            .and_then(|size| size.checked_mul(1024)),
        homebrew: *brew == "true",
    };
    Ok(ReviewedUninstall { snapshot, details })
}

fn run(
    script: &Path,
    target: &Path,
    expected: Option<&ReviewedUninstall>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(Captured, Option<ReviewedUninstall>), String> {
    let temp = tempfile::tempdir().map_err(friendly)?;
    let exclusions = temp.path().join("exclusions");
    let snapshot = temp.path().join("snapshot");
    let expected_snapshot = temp.path().join("expected");
    let apply = expected.is_some();
    if let Some(expected) = expected {
        fs::write(&expected_snapshot, &expected.snapshot).map_err(friendly)?;
    } else {
        write_preview_exclusions(target, fs::File::create(&exclusions).map_err(friendly)?)?;
    }
    let mut confirmation = tempfile::tempfile().map_err(friendly)?;
    confirmation.write_all(b"y\n").map_err(friendly)?;
    confirmation.rewind().map_err(friendly)?;
    let mut command = source_command(ADAPTER, script);
    command
        .env("MOLE_DELETE_MODE", "trash")
        .arg(target)
        .arg(temp.path())
        .arg(if apply { "apply" } else { "preview" });
    if !apply {
        command.env("MO_NO_OPLOG", "1");
    }
    ensure_active(cancelled)?;
    let output = capture_controlled(
        command,
        LOG_LIMIT,
        Stdio::from(confirmation),
        (!apply).then_some(ProcessDeadline {
            timeout: MOLE_SCAN_TIMEOUT,
            cancelled,
            message: "读取卸载清单超时。",
        }),
    )?;
    if output.code == 42 {
        return Err(STALE.into());
    }
    if apply {
        return Ok((output, None));
    }
    let output = output.require_success("读取卸载清单")?;
    let snapshot = fs::read_to_string(snapshot).map_err(|_| "Mole 未生成可用的卸载清单。")?;
    Ok((output, Some(review(snapshot, target)?)))
}

pub(super) fn preview(
    script: &Path,
    target: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<(Captured, ReviewedUninstall), String> {
    let (output, reviewed) = run(script, target, None, cancelled)?;
    Ok((output, reviewed.expect("preview produces a review")))
}

pub(super) fn apply(
    script: &Path,
    target: &Path,
    reviewed: &ReviewedUninstall,
    cancelled: &dyn Fn() -> bool,
) -> Result<Captured, String> {
    run(script, target, Some(reviewed), cancelled).map(|(output, _)| output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn executable_uninstall_requires_the_reviewed_paths_and_identity() {
        let fixture = tempfile::tempdir().unwrap();
        let script = fixture.path().join("uninstall.sh");
        let scope_path = script.with_extension("sh.scope");
        let app = fixture.path().join("Sample.app");
        let remnant = STANDARD.encode("/tmp/keyline-mole-test-cache");
        fs::write(
            &script,
            r#"
set -eu
keyline_fixture="$1.scope"
_uninstall_collect_live_sibling_candidate() { return 1; }
_batch_preview_and_confirm() { printf 'Files to be removed\n'; }
main() {
    local app_path="$keyline_target"
    apps_data=("0|/other/Sample.app|Sample|dev.fixture.sample" "0|$app_path|Sample|dev.fixture.sample")
    match_apps_by_name "$app_path"
    local status=0
    local scope
    IFS= read -r scope < "$keyline_fixture"
    local -a app_details=("Sample|$app_path|dev.fixture.sample|100|$scope||false|false|false|||||none|1:2:3|dev.fixture.sample||1:3:4")
    _batch_preview_and_confirm || status=$?
    case "$status" in
        0) printf 'Would execute fixture removal now\n' ;;
        2) return 0 ;;
        *) return "$status" ;;
    esac
}
"#,
        )
        .unwrap();
        fs::write(&scope_path, format!("{remnant}\n")).unwrap();

        let (previewed, review) = preview(&script, &app, &|| false).unwrap();
        assert!(!previewed.stdout.contains("Would execute"));
        assert_eq!(
            review.details.entries[1].path,
            "/tmp/keyline-mole-test-cache"
        );
        let result = apply(&script, &app, &review, &|| false).unwrap();
        assert!(result.stdout.contains("Would execute"));

        fs::write(scope_path, "\n").unwrap();
        let error = apply(&script, &app, &review, &|| false).err().unwrap();
        assert_eq!(error, STALE);
    }
}
