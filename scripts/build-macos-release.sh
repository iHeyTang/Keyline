#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" != build ]]; then
  exec npm run tauri -- "$@"
fi

case "${KEYLINE_RELEASE_TARGET:-}" in
  aarch64-apple-darwin|x86_64-apple-darwin) ;;
  *) echo "Set KEYLINE_RELEASE_TARGET to the macOS target being built." >&2; exit 1 ;;
esac

# tauri-action passes the build command and target. Sign the sidecar separately
# before notarizing the bundle that the action will archive for the draft.
env -u APPLE_ID -u APPLE_PASSWORD -u APPLE_SIGNING_IDENTITY npm run tauri -- "$@" --no-sign
node scripts/installer-macos.mjs --sign-app --target="$KEYLINE_RELEASE_TARGET"
