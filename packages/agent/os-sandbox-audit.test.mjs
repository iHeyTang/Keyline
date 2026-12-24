import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  buildMacOsSeatbeltProfile,
  defaultSensitivePaths,
  isMacOsSandboxAvailable,
  normalizeOsSandboxSettings,
  pruneStaleSandboxProfiles,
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

test("buildMacOsSeatbeltProfile supports allowHostKeychain for external CLI/ACP master processes while keeping strict default", () => {
  const fakeHome = "/Users/tester";
  assert.ok(defaultSensitivePaths(fakeHome).includes("/Users/tester/Library/Keychains"));
  assert.equal(defaultSensitivePaths(fakeHome, { includeKeychains: false }).includes("/Users/tester/Library/Keychains"), false);
  assert.ok(defaultSensitivePaths(fakeHome, { includeKeychains: false }).includes("/Users/tester/.ssh"));

  // Strict default (micro-tools, plugins, built-in shell): blocks Keychains and plaintext secrets
  const strictProfile = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    protectSensitivePaths: true,
    homeDir: fakeHome,
  });
  assert.match(strictProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
  assert.match(strictProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.ssh"\)\)/);

  // External CLI/ACP master process (`allowHostKeychain: true`): allows Keychain read/write in both workspace_write & readonly,
  // while still kernel-denying ~/.ssh, ~/.aws, browser cookies, etc.
  for (const mode of ["workspace_write", "readonly"]) {
    const cliProfile = buildMacOsSeatbeltProfile({
      safetyMode: mode,
      protectSensitivePaths: true,
      allowHostKeychain: true,
      homeDir: fakeHome,
    });
    assert.doesNotMatch(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
    assert.match(cliProfile, /\(allow file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
    assert.match(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.ssh"\)\)/);
    assert.match(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/\.aws"\)\)/);
    assert.match(cliProfile, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Cookies"\)\)/);
  }

  // Explicit user-configured deniedPaths MUST still override allowHostKeychain
  const explicitDeny = buildMacOsSeatbeltProfile({
    safetyMode: "workspace_write",
    protectSensitivePaths: true,
    allowHostKeychain: true,
    deniedPaths: ["/Users/tester/Library/Keychains"],
    homeDir: fakeHome,
  });
  assert.match(explicitDeny, /\(deny file-read\* file-write\* \(subpath "\/Users\/tester\/Library\/Keychains"\)\)/);
});

test("macOS sandbox-exec with allowHostKeychain allows Keychain read/write while still blocking .ssh and outside writes", () => {
  if (!isMacOsSandboxAvailable()) return;
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "keyline-sb-keychain-")));
  const keychainsDir = join(fakeHome, "Library", "Keychains");
  const sshDir = join(fakeHome, ".ssh");
  const workspaceDir = join(fakeHome, "workspace");
  mkdirSync(keychainsDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  const keychainDb = join(keychainsDir, "login.keychain-db");
  const sshKey = join(sshDir, "id_ed25519");
  writeFileSync(keychainDb, "MOCK-KEYCHAIN-V1");
  writeFileSync(sshKey, "SSH-PRIVATE-KEY");

  try {
    // 1. Strict default blocks reading synthetic Keychain DB
    const strictRead = wrapCommandWithOsSandbox("/bin/cat", [keychainDb], {
      enabled: true,
      safetyMode: "workspace_write",
      protectSensitivePaths: true,
      homeDir: fakeHome,
    });
    const strictRes = spawnSync(strictRead.command, strictRead.args, { encoding: "utf8" });
    strictRead.cleanup();
    assert.notEqual(strictRes.status, 0, "strict sandbox must block reading Library/Keychains");

    // 2. allowHostKeychain allows reading & updating Keychain DB (OAuth refresh + lock file), even in readonly mode
    for (const mode of ["workspace_write", "readonly"]) {
      const lockFile = join(keychainsDir, `.fl-${mode}`);
      const kcRw = wrapCommandWithOsSandbox(
        "/bin/sh",
        ["-c", `cat "${keychainDb}" > /dev/null && echo refreshed > "${lockFile}"`],
        {
          enabled: true,
          safetyMode: mode,
          protectSensitivePaths: true,
          allowHostKeychain: true,
          allowedWriteDirs: mode === "workspace_write" ? [workspaceDir] : [],
          homeDir: fakeHome,
        },
      );
      const kcRes = spawnSync(kcRw.command, kcRw.args, { encoding: "utf8" });
      kcRw.cleanup();
      assert.equal(kcRes.status, 0, `allowHostKeychain (${mode}) must allow Keychain read/write: ${kcRes.stderr}`);
      assert.equal(existsSync(lockFile), true);
    }

    // 3. Even with allowHostKeychain: true, ~/.ssh stays kernel-blocked
    const sshBlocked = wrapCommandWithOsSandbox("/bin/cat", [sshKey], {
      enabled: true,
      safetyMode: "workspace_write",
      protectSensitivePaths: true,
      allowHostKeychain: true,
      allowedWriteDirs: [workspaceDir],
      homeDir: fakeHome,
    });
    const sshRes = spawnSync(sshBlocked.command, sshBlocked.args, { encoding: "utf8" });
    sshBlocked.cleanup();
    assert.notEqual(sshRes.status, 0, "allowHostKeychain must still block reading ~/.ssh");
    assert.equal(sshRes.stdout.includes("SSH-PRIVATE-KEY"), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("pruneStaleSandboxProfiles removes expired sb-*.sb files without touching fresh or unrelated files", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-sb-prune-"));
  try {
    const staleSb = join(dir, "sb-old123456789.sb");
    const freshSb = join(dir, "sb-new123456789.sb");
    const unrelated = join(dir, "notes.txt");
    writeFileSync(staleSb, "(version 1)\n");
    writeFileSync(freshSb, "(version 1)\n");
    writeFileSync(unrelated, "keep");
    const now = Date.now();
    const oldTime = new Date(now - 48 * 60 * 60_000);
    utimesSync(staleSb, oldTime, oldTime);
    utimesSync(unrelated, oldTime, oldTime);

    const removed = pruneStaleSandboxProfiles(dir, { maxAgeMs: 24 * 60 * 60_000, nowMs: now, force: true });
    assert.equal(removed, 1);
    assert.equal(existsSync(staleSb), false);
    assert.equal(existsSync(freshSb), true);
    assert.equal(existsSync(unrelated), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
