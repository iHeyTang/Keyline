#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
testdir="$(mktemp -d -t keyline-installer-tests)"
trap 'rm -rf -- "$testdir"' EXIT
for arch in arm64 x86_64; do
  xcrun swiftc -swift-version 5 -warnings-as-errors -target "$arch-apple-macos13.0" \
    -parse-as-library -typecheck InstallTransaction.swift Installer.swift
done
xcrun swiftc -swift-version 5 -warnings-as-errors -parse-as-library InstallTransaction.swift tests/Tests.swift \
  -framework Security -o "$testdir/test"
"$testdir/test" "$testdir"
