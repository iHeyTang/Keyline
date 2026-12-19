import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isPackageFile } from "./plugins/package-path.ts";

test("package files stay inside the canonical root on Windows and macOS", () => {
  for (const [paths, root] of [
    [path.win32, "C:\\工作 区\\plugin"],
    [path.win32, "\\\\nas\\share\\工作 区\\plugin"],
    [path.posix, "/工作 区/plugin"],
  ]) {
    assert.ok(isPackageFile(root, paths.join(root, "页面", "index.html"), paths));
    for (const invalid of [root, paths.dirname(root), paths.join(root, "..", "evil.js"), paths.join(root + "-copy", "style.css")]) {
      assert.equal(isPackageFile(root, invalid, paths), false, invalid);
    }
  }
  assert.equal(isPackageFile("C:\\plugin", "D:\\plugin\\index.html", path.win32), false);
  assert.equal(isPackageFile("C:\\plugin", "c:\\Plugin\\index.html", path.win32), true);
});

test("CLI starts from a directory containing spaces, Unicode and a URL fragment character", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "Keyline 工作区 #"));
  try {
    const entry = path.join(dir, "keyline-cli.mjs");
    copyFileSync(new URL("../../scripts/keyline-cli.mjs", import.meta.url), entry);
    const output = execFileSync(process.execPath, [entry, "open", "settings", "--settings-page", "usage", "--print-url"], { encoding: "utf8" });
    assert.equal(output.trim(), "keyline://open?section=settings&settingsPage=usage");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
