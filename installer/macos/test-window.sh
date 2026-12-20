#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp="$(mktemp -d -t keyline-installer-window)"
trap 'rm -rf -- "$tmp"' EXIT
node --input-type=module - "$tmp/mac.html" <<'NODE'
import { installerHtml } from "./scripts/installer-ui.mjs";
import fs from "node:fs";
fs.writeFileSync(process.argv[2], installerHtml("mac"));
NODE
xcrun swiftc -D INSTALLER_WINDOW_TEST -swift-version 5 -warnings-as-errors -parse-as-library \
  -target "$(uname -m)-apple-macos13.0" installer/macos/InstallTransaction.swift installer/macos/Installer.swift \
  installer/macos/tests/WindowTests.swift -framework AppKit -framework WebKit -framework Security -o "$tmp/test"
"$tmp/test" "$tmp"
