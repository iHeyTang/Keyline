import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { nodeShimTarget, runtimeCommand, windowsBatchCommand, windowsExecutable, spawnRuntime } from "./runtime-command.ts";
import { localRuntimePath } from "./windows-path.ts";
import { canAutoInstallRuntime, RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { probeRuntimeCommand, resolveExecutable, runVersionProbe, setExtraRuntimeBinDirs } from "./runtime-adapter.ts";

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
  const buddy = String.raw`@tencent-ai\codebuddy-code\bin\codebuddy`;
  assert.equal(nodeShimTarget(win32.join(root, "codebuddy.cmd"), global.replace(target, buddy)), win32.join(root, "node_modules", buddy));
});

test("managed npm CLI uses the agent Node without changing user-project executable resolution", {
  skip: process.platform === "win32",
}, t => {
  const root = mkdtempSync(join(tmpdir(), "keyline-managed-command-"));
  t.after(() => {
    setExtraRuntimeBinDirs([]);
    rmSync(root, { recursive: true, force: true });
  });
  const managedBin = join(root, "managed", "node_modules", ".bin");
  const entry = join(managedBin, "..", "example", "cli");
  const executable = join(managedBin, "example");
  const projectCli = join(root, "project", "node_modules", ".bin", "example");
  mkdirSync(managedBin, { recursive: true });
  mkdirSync(dirname(entry), { recursive: true });
  mkdirSync(dirname(projectCli), { recursive: true });
  writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
  symlinkSync(entry, executable);
  symlinkSync(entry, projectCli);
  setExtraRuntimeBinDirs([managedBin]);

  assert.deepEqual(runtimeCommand(executable, ["--version"]), {
    executable: process.execPath, args: [realpathSync(entry), "--version"],
  });
  assert.deepEqual(runtimeCommand(projectCli, ["--version"]), {
    executable: projectCli, args: ["--version"],
  });
});

test("Only ordinary Win32 drive paths lose the verbatim prefix", () => {
  const local = "C:\\Users\\张 三\\node_modules\\.bin\\助手.cmd";
  const extended = win32.toNamespacedPath(local);
  assert.equal(localRuntimePath(extended), process.platform === "win32" ? local : extended);
  for (const path of [
    local, "\\\\?\\UNC\\server\\share\\cli.cmd", "\\\\.\\pipe\\test", "\\\\?\\Volume{123}\\cli",
    "\\\\?\\C:\\NUL.txt", "\\\\?\\C:\\aux\\cli", "\\\\?\\C:\\name.\\x", "\\\\?\\C:\\space \\x",
    "\\\\?\\C:\\..\\x", "\\\\?\\C:\\" + "a\\".repeat(140) + "b",
  ]) assert.equal(localRuntimePath(path), path);
});

test("Native npm launchers forward JSON and multiline prompts directly to the binary", {skip: process.platform !== "win32"}, t => {
  const root = mkdtempSync(join(tmpdir(), "Keyline 本机 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "node_modules", "@scope", "cli", "bin", "cli.exe");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, "");
  const bin = join(root, "node_modules", ".bin");
  mkdirSync(bin);
  const path = join(bin, "cli.cmd");
  const shim = [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0",
    '"%dp0%\\..\\@scope\\cli\\bin\\cli.exe"   %*', "",
  ].join("\r\n");
  const args = ["--append-system-prompt", '中 文\n{"value":"& | % !"}'];
  writeFileSync(path, shim);
  assert.deepEqual(runtimeCommand(win32.toNamespacedPath(path), args), {executable: target, args});
  writeFileSync(path, "@set MODE=custom\r\n" + shim);
  assert.throws(() => runtimeCommand(path, args), /安全/);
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
  for (const name of ["codex", "claude", "kimi", "qwen", "crush", "aider"]) {
    assert.equal(canAutoInstallRuntime(RUNTIME_CATALOG_BY_PRESET.get(name), true), true);
  }
  for (const name of ["grok", "droid", "goose", "opencode"]) {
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
  const child = spawnRuntime(process.platform === "win32" ? win32.toNamespacedPath(path) : path,
    args, {env: {...process.env, KEYLINE_TEST_VAR: value}});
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
