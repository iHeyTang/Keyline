import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setExtraRuntimeBinDirs } from "./runtime-adapter.ts";
import test from "node:test";
import { detectCodexMcp } from "./plugins/codex-mcp-options.ts";

const url = "https://mcp.example.org/workspace/mcp";
const transport = { type: "streamable_http", url, http_headers: { authorization: "private-header" } };
const row = { name: "research-1", enabled: true, auth_status: "o_auth", transport };

function mockCli(t, onPath = true) {
  const dir = mkdtempSync(join(tmpdir(), "Keyline MCP 检测 "));
  const path = process.env.PATH;
  t.after(() => {
    if (onPath) process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  if (onPath) process.env.PATH = dir + delimiter + path;
  const win = process.platform === "win32";
  const command = join(dir, win ? "codex.cmd" : "codex");
  if (win) writeFileSync(command, 'node "%~dp0codex.cjs" %*\r\n');
  writeFileSync(win ? join(dir, "codex.cjs") : command, `#!/usr/bin/env node
    const fs = require("node:fs");
    if (process.cwd() !== require("node:os").homedir() || process.argv.slice(2).join(" ") !== "mcp list --json") process.exit(1);
    const output = fs.readFileSync(require("node:path").join(__dirname, "result"), "utf8");
    if (output === "error") { console.error("private-stderr"); process.exit(1); }
    console.log(output);
  `, { mode: 0o755 });
  const output = data => writeFileSync(join(dir, "result"), typeof data === "string" ? data : JSON.stringify(data));
  return { command, output };
}

test("local MCP discovery matches exact OAuth endpoints, projects only names, and rechecks logout", async t => {
  const { command, output } = mockCli(t);
  output([
    row, { ...row, name: "team.2" },
    { ...row, name: "disabled", enabled: false },
    { ...row, name: "pending", auth_status: "unknown" },
    { ...row, name: "key", auth_status: "bearer_token" },
    { ...row, name: "local", transport: { ...transport, type: "stdio" } },
    { ...row, name: "other", transport: { ...transport, url: "https://mcp.example.org/another/mcp" } },
    { ...row, name: "dup" }, { ...row, name: "dup", transport: { ...transport, url: url + "/" } },
    { ...row, name: "name\nwith controls" }, null,
  ]);
  assert.deepEqual(await detectCodexMcp(url), {
    command, sources: [{ provider: "codex", name: "research-1" }, { provider: "codex", name: "team.2" }],
  });
  output([{ ...row, auth_status: "not_logged_in" }]);
  assert.deepEqual(await detectCodexMcp(url), { sources: [] });
  output([{ ...row, auth_status: "unknown" }]);
  assert.deepEqual(await detectCodexMcp(url), { sources: [], unavailable: true });
});

test("managed Codex discovery never falls back to PATH and requires its own exact authorized endpoint", async t => {
  const managed = mockCli(t, false);
  const primary = mockCli(t);
  primary.output([row]);
  const signal = AbortSignal.timeout(5_000);
  t.after(() => setExtraRuntimeBinDirs([]));
  setExtraRuntimeBinDirs([]);
  assert.deepEqual(await detectCodexMcp(url, signal, "managed"), { sources: [] });
  setExtraRuntimeBinDirs([dirname(managed.command)]);
  assert.equal((await detectCodexMcp(url, signal)).command, primary.command);
  managed.output([{...row, transport: {...transport, url: url + "/different"}}]);
  assert.deepEqual(await detectCodexMcp(url, signal, "managed"), { sources: [] });
  managed.output([{...row, auth_status: "not_logged_in"}]);
  assert.deepEqual(await detectCodexMcp(url, signal, "managed"), { sources: [] });
  managed.output([row]);
  assert.equal((await detectCodexMcp(url, signal, "managed")).command, managed.command);
});

test("local MCP discovery skips unsafe URLs and cancellation, redacts invalid and oversized CLI responses", async t => {
  const { output } = mockCli(t);
  output("error");
  for (const unsafe of [url + "?", url + "#foo", url + "?key=value", "http://example.org/mcp", "https://user@example.org/mcp"]) {
    assert.deepEqual(await detectCodexMcp(unsafe), { sources: [] });
  }
  assert.deepEqual(await detectCodexMcp(url, AbortSignal.abort()), { sources: [] });
  for (const invalid of ["error", "{private-response", {}, [{ ...row, payload: "x".repeat(1024 * 1024) }]]) {
    output(invalid);
    assert.deepEqual(await detectCodexMcp(url), { sources: [], unavailable: true });
  }
});
