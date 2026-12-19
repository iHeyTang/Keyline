import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { nodeShimTarget, windowsBatchCommand, windowsExecutable, spawnRuntime } from "./runtime-command.ts";
import { canAutoInstallRuntime, RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { probeRuntimeCommand, resolveExecutable, runVersionProbe } from "./runtime-adapter.ts";

test("Win32 PATH skips extensionless shell wrappers and prefers native executable", () => {
  const root = String.raw`C:\Users\张 三\AppData\Roaming\npm`;
  const stem = win32.join(root, "qwen");
  const files = new Set([stem, stem + ".cmd"]);
  assert.equal(windowsExecutable(stem, path => files.has(path)), stem + ".cmd");
  files.add(stem + ".exe");
  assert.equal(windowsExecutable(stem, path => files.has(path)), stem + ".exe");
  assert.equal(windowsExecutable(stem + ".cmd", path => files.has(path)), stem + ".cmd");
  assert.equal(windowsExecutable(stem, path => path === stem), undefined);
});

test("npm global and local Windows shims resolve to a direct Node entry", () => {
  const root = String.raw`C:\Users\张 三\AppData\Local\Keyline CLI`;
  const target = String.raw`@scope\cli\bin\entry.mjs`;
  const global = '@SET "_prog=node"\r\n"%_prog%"  "%dp0%\\node_modules\\' + target + '" %*\r\n';
  const local = 'node "%~dp0..\\' + target + '" %*';
  const expected = win32.join(root, "node_modules", target);
  assert.equal(nodeShimTarget(win32.join(root, "cli.cmd"), global), expected);
  assert.equal(nodeShimTarget(win32.join(root, "node_modules", ".bin", "cli.cmd"), local), expected);
  assert.equal(nodeShimTarget(win32.join(root, "other.cmd"), "echo hello %*"), undefined);
});

test("Windows batch fallback keeps literal paths and rejects cmd expansions and line breaks", () => {
  const path = String.raw`C:\Program Files\引擎\登录.cmd`;
  const command = windowsBatchCommand(path, ["login", "张 三"]);
  assert.match(command.executable, /System32\\cmd\.exe$/i);
  assert.deepEqual(command.args, ["/d", "/v:off", "/s", "/c", `""${path}" "login" "张 三""`]);
  assert.equal(command.windowsVerbatimArguments, true);
  for (const token of ['"x"', '%PATH%', '!variable!', 'a&b', 'a|b', 'x^y', 'x\ny', '>log']) {
    assert.throws(() => windowsBatchCommand(path, [token]), /安全/);
  }
});

test("Windows offers npm and PyPI and excludes Unix script and Homebrew installation", () => {
  for (const name of ["codex", "claude", "kimi", "qwen"]) {
    assert.equal(canAutoInstallRuntime(RUNTIME_CATALOG_BY_PRESET.get(name), true), true);
  }
  for (const name of ["cursor", "droid", "opencode", "goose", "crush"]) {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(name);
    assert.equal(canAutoInstallRuntime(entry, true), false);
    assert.equal(canAutoInstallRuntime(entry, false), true);
  }
});

test("CLI version probe distinguishes an OS launch failure", async () => {
  assert.equal((await probeRuntimeCommand(join(tmpdir(), "keyline-missing-runtime.exe"))).launched, false);
  assert.equal(await runVersionProbe(process.execPath), process.version);
});

test("Runtime round-trips Unicode argv and environment via npm .cmd on Windows and direct Node on POSIX", async t => {
  const root = mkdtempSync(join(tmpdir(), "Keyline 张 三 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "node_modules", "example", "cli.mjs");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, '#!/usr/bin/env node\nconsole.log(JSON.stringify([process.argv.slice(2), process.env.KEYLINE_TEST_VAR]));', {mode:0o755});
  const stem = join(root, "example");
  writeFileSync(stem, "#!/bin/sh\nexit 1");
  writeFileSync(stem + ".cmd", '@SET "_prog=node"\r\n"%_prog%" "%dp0%\\node_modules\\example\\cli.mjs" %*\r\n');
  const path = process.platform === "win32" ? resolveExecutable(stem) : target;
  if (process.platform === "win32") assert.equal(path, stem + ".cmd");
  const args = ['{"value":"中文参数 & spaces | % !"}', "one\ntwo", "--input", root];
  const value = "引擎 & \u0027";
  const child = spawnRuntime(path, args, {env: {...process.env, KEYLINE_TEST_VAR: value}});
  let data = "";
  child.stdout.on("data", chunk => { data += chunk; });
  const status = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(data), [args, value]);
});

test("Windows generic .cmd works with spaces and a separate environment", {skip: process.platform !== "win32"}, async t => {
  const root = mkdtempSync(join(tmpdir(), "Keyline 张 三 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "probe.cmd");
  writeFileSync(script, "@echo off\r\necho %~1 %TEST_RUNTIME_VALUE%\r\n");
  const child = spawnRuntime(script, ["value with spaces"], {
    env: { ...process.env, TEST_RUNTIME_VALUE: "environment" },
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const status = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
  assert.equal(status, 0);
  assert.equal(output.trim(), "value with spaces environment");
});
