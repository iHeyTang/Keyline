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
# The in-app timer only starts after AppKit launches. Also bound a hung launch.
echo "Running native installer window test"
node --input-type=module - "$tmp" <<'NODE'
import { spawnSync } from "node:child_process";
const dir = process.argv[2];
const result = spawnSync(dir + "/test", [dir], { stdio: "inherit", timeout: 90_000, killSignal: "SIGKILL" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
NODE
