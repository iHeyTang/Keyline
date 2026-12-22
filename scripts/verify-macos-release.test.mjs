import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkArchivePaths, compareRuntimes } from "./verify-macos-release.mjs";

test("macOS release verification requires an explicit assets directory", () => {
  const cli = fileURLToPath(new URL("./verify-macos-release.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--assets/);
});

test("only the macOS setup bundle and its nested app are accepted for extraction", () => {
  const setup = "Install Keyline.app/Contents/";
  const names = setup + "Info.plist\n" + setup + "Helpers/Keyline.app/Contents/Info.plist";
  checkArchivePaths(names, "-rwxr-xr-x");
  assert.throws(() => checkArchivePaths(setup + "Info.plist", ""), /Missing/);
  for (const other of ["Other.app/", setup + "../../../out", setup + "a\\b", "/absolute"]) {
    assert.throws(() => checkArchivePaths(names + "\n" + other, ""), /Unexpected path/);
  }
  assert.throws(() => checkArchivePaths(names, "-rw-r--r--\nlrwxr-xr-x"), /symlink/);
});

test("the installed app must contain the expected Agent, MCP bridge, and runtime broker", t => {
  const root = mkdtempSync(join(tmpdir(), "keyline-runtime-compare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installed = join(root, "installed");
  mkdirSync(installed);
  const files = ["agent-runner.mjs", "mcp-stdio-bridge.mjs", "runtime-broker.mjs"];
  for (const name of files) {
    writeFileSync(join(root, name), name);
    writeFileSync(join(installed, name), name);
  }
  compareRuntimes(root, installed);
  for (const name of files) {
    writeFileSync(join(installed, name), "wrong");
    assert.throws(() => compareRuntimes(root, installed), /Runtime mismatch/);
    writeFileSync(join(installed, name), name);
  }
});
