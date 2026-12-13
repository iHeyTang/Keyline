import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  buildMacOsSeatbeltProfile,
  isMacOsSandboxAvailable,
  normalizeOsSandboxSettings,
  wrapCommandWithOsSandbox,
} from "./os-sandbox.ts";

test("buildMacOsSeatbeltProfile enforces readonly, workspace_write, network policy, and sensitive path denial", () => {
  const readonlyProfile = buildMacOsSeatbeltProfile({
    safetyMode: "readonly",
    protectSensitivePaths: true,
    networkPolicy: "deny",
    homeDir: "/Users/tester",
  });
  assert.match(readonlyProfile, /\(deny file-write\*\)/);
  assert.match(readonlyProfile, /\(deny network-outbound\)/);
  assert.match(readonlyProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.ssh"\)\)/);
  assert.match(readonlyProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.aws"\)\)/);

  const wsProfile = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    allowedWriteDirs: ["/tmp/work-a"],
    networkPolicy: "localhost_only",
    homeDir: "/Users/tester",
  });
  assert.match(wsProfile, /\(allow file-write\* \(subpath "\/tmp\/work-a"\)\)/);
  assert.match(wsProfile, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.match(wsProfile, /\(allow network-outbound \(remote unix-socket\)\)/);
});

test("macOS sandbox-exec genuinely blocks reads on denied sensitive paths and writes outside workspace", () => {
  if (!isMacOsSandboxAvailable()) return;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-sb-live-")));
  const secretDir = join(root, "secret-vault");
  const allowedDir = join(root, "allowed-work");
  const outsideDir = join(root, "outside");
  mkdirSync(secretDir, { recursive: true });
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const secretFile = join(secretDir, "id_rsa");
  writeFileSync(secretFile, "TOP-SECRET-KEY");

  try {
    // 1. Reading denied path must be rejected by kernel
    const readBlocked = wrapCommandWithOsSandbox("/bin/cat", [secretFile], {
      enabled: true,
      safetyMode: "readonly",
      deniedPaths: [secretDir],
      protectSensitivePaths: false,
    });
    assert.equal(readBlocked.active, true);
    const readRes = spawnSync(readBlocked.command, readBlocked.args, { encoding: "utf8" });
    readBlocked.cleanup();
    assert.notEqual(readRes.status, 0, "sandbox-exec must block reading denied path");
    assert.equal(readRes.stdout.includes("TOP-SECRET-KEY"), false);

    // 2. Writing outside allowed dir must fail in workspace_write mode
    const outsideTarget = join(outsideDir, "escaped.txt");
    const writeBlocked = wrapCommandWithOsSandbox("/bin/sh", ["-c", `echo pwn > "${outsideTarget}"`], {
      enabled: true,
      safetyMode: "readonly",
      allowedWriteDirs: [allowedDir],
      protectSensitivePaths: false,
    });
    const writeOutRes = spawnSync(writeBlocked.command, writeBlocked.args, { encoding: "utf8" });
    writeBlocked.cleanup();
    assert.notEqual(writeOutRes.status, 0, "sandbox-exec must block writing outside allowed dir");
    assert.equal(existsSync(outsideTarget), false);

    // 3. Writing inside allowed dir must succeed (including under localhost_only network policy)
    const insideTarget = join(allowedDir, "ok.txt");
    const writeOk = wrapCommandWithOsSandbox("/bin/sh", ["-c", `echo ok > "${insideTarget}"`], {
      enabled: true,
      safetyMode: "readonly",
      allowedWriteDirs: [allowedDir],
      protectSensitivePaths: false,
      networkPolicy: "localhost_only",
    });
    const writeInRes = spawnSync(writeOk.command, writeOk.args, { encoding: "utf8" });
    writeOk.cleanup();
    assert.equal(writeInRes.status, 0, `sandbox-exec should allow writing inside allowedDir: ${writeInRes.stderr}`);
    assert.equal(existsSync(insideTarget), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SecurityAuditStore scrubs secrets, filters, summarizes, exports CSV/JSON, and integrates with Engine RPCs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-audit-test-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    store.audit.record({
      category: "secret_access",
      action: "boss_request_secret:approved",
      actorType: "agent",
      actorId: "agent:coder",
      actorName: "代码伙伴",
      target: "github-token ghp_1234567890abcdefghij123456",
      riskLevel: "high",
      outcome: "approved",
      detail: { apiKey: "sk-live-secret-99999999", note: "configured via blind card" },
    });
    store.audit.record({
      category: "subprocess_exec",
      action: "tool.exec:python3",
      actorType: "micro_tool",
      actorId: "tool:demo",
      target: "script.py",
      riskLevel: "medium",
      outcome: "denied",
      detail: { reason: "outside whitelist" },
    });

    const listRes = await engine.handle("audit_trail_list", { riskLevel: "high" });
    assert.equal(listRes.events.length, 1);
    assert.equal(listRes.events[0].target.includes("ghp_123456"), false, "inline token must be redacted");
    assert.equal(listRes.events[0].detail.apiKey, "[REDACTED]", "secret field must be redacted");

    const summary = await engine.handle("audit_trail_summary", { days: 30 });
    assert.equal(summary.total, 2);
    assert.equal(summary.highRiskCount, 1);
    assert.equal(summary.deniedOrRejectedCount, 1);

    const csvRes = await engine.handle("audit_trail_export", { format: "csv" });
    assert.equal(csvRes.format, "csv");
    assert.ok(csvRes.content.includes("secret_access"));
    assert.equal(csvRes.content.includes("sk-live-secret"), false);

    // Sandbox settings RPC updates & records an audit event
    const sbUpdated = await engine.handle("os_sandbox_settings_update", {
      networkPolicyForMicroTools: "localhost_only",
    });
    assert.equal(sbUpdated.networkPolicyForMicroTools, "localhost_only");
    const normalized = normalizeOsSandboxSettings({ networkPolicyForMicroTools: "deny" });
    assert.equal(normalized.networkPolicyForMicroTools, "deny");

    const afterPolicyEvents = await engine.handle("audit_trail_list", { category: "sandbox_policy" });
    assert.equal(afterPolicyEvents.events.length, 1);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
