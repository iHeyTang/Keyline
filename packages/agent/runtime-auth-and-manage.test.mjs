import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentEngine } from "./engine.ts";
import { AcpLocalAdapter, formatAcpRpcError } from "./runtime-adapter.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { RuntimeLifecycleService } from "./runtime-lifecycle.ts";
import { ensureIsolatedSlotDir } from "./runtime-pool.ts";
import { AgentStore } from "./store.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(15);
  }
  assert.fail("Timed out waiting for condition");
}

function makeEngine(t, prefix) {
  const { dir, onCleanup } = createTemporaryDirectory(t, prefix);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(async () => {
    await engine.close();
    store.close();
  });
  return { dir, store, engine, onCleanup };
}

test("RuntimeLifecycleService supports universal logout, fallback logout, isolated OAuth cleanup, TUI fallback, and reauth", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-rt-logout-");
  trackChildProcesses(t, dir, onCleanup);
  const tracePath = join(dir, "cli-trace.log");

  const codexCmd = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(tracePath)}, "codex:" + args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("codex-cli 0.180.0"); process.exit(0); }
if (args[0] === "logout") { console.log("Logged out"); process.exit(0); }
if (args[0] === "login") { console.log("Logged in"); process.exit(0); }
process.exit(0);
`);

  const claudeCmd = writeMockRuntime(dir, "claude", `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(tracePath)}, "claude:" + args.join(" ") + "\\n");
if (args[0] === "auth" && args[1] === "logout") { console.error("unknown subcommand"); process.exit(2); }
if (args[0] === "logout") { console.log("Logged out via fallback"); process.exit(0); }
process.exit(0);
`);

  const hermesCmd = writeMockRuntime(dir, "hermes", `#!/usr/bin/env node
console.log("hermes 1.0.0");
`);

  const copilotCmd = writeMockRuntime(dir, "copilot", `#!/usr/bin/env node
console.log("copilot 1.0.0");
`);

  const service = new RuntimeLifecycleService({
    dataDir: dir,
    onProviderUpsert: (input) => ({
      ...input,
      id: input.id ?? "rt:test",
      config: input.config ?? {},
      available: Boolean(input.available),
      createdAt: 1,
      updatedAt: 1,
    }),
  });
  onCleanup(() => service.shutdown());

  // 1. Codex logout via logoutArgs
  const codexProvider = {
    id: "rt:codex", preset: "codex", name: "Codex CLI", kind: "cli_process",
    command: codexCmd, config: {}, available: true, createdAt: 1, updatedAt: 1,
  };
  const codexOut = await service.logout("codex", codexProvider);
  assert.equal(codexOut.loggedOut, true);
  assert.equal((await service.checkAuthStatus(codexProvider)).status, "unauthenticated");

  // 2. Codex reauth runs logout before login
  const loginJob = service.startLogin("codex", codexProvider, "internal", "mainland-cn", { reauth: true });
  const doneJob = await waitFor(() => {
    const cur = service.getLoginJob(loginJob.jobId);
    return cur && cur.status !== "running" ? cur : null;
  });
  assert.equal(doneJob.status, "succeeded", doneJob.error);

  // 3. Claude fallbackLogoutArgs when `auth logout` exits non-zero
  const claudeProvider = {
    id: "rt:claude", preset: "claude", name: "Claude Code CLI", kind: "cli_process",
    command: claudeCmd, config: {}, available: true, createdAt: 1, updatedAt: 1,
  };
  const claudeOut = await service.logout("claude", claudeProvider);
  assert.equal(claudeOut.loggedOut, true);

  // 4. Isolated OAuth slot on TUI-only engine (Hermes) clears isolatedDir auth files
  const ensured = ensureIsolatedSlotDir({
    dataDir: dir,
    slotId: "rt:hermes:work",
    oauthSpec: { envVar: "HERMES_HOME", hint: "isolated" },
  });
  const authFile = join(ensured.isolatedDir, "auth.json");
  writeFileSync(authFile, JSON.stringify({ token: "secret" }));
  assert.equal(existsSync(authFile), true);
  const hermesSlot = {
    id: "rt:hermes:work", preset: "hermes", name: "Hermes · Work", kind: "acp_local",
    command: hermesCmd,
    config: { authMode: "oauth_isolated", isolatedDir: ensured.isolatedDir, env: ensured.env },
    available: true, createdAt: 1, updatedAt: 1,
  };
  const hermesOut = await service.logout("hermes", hermesSlot);
  assert.equal(hermesOut.loggedOut, true);
  assert.equal(hermesOut.clearedIsolatedDir, true);
  assert.equal(existsSync(authFile), false);
  assert.equal(existsSync(ensured.isolatedDir), true);

  // 5. Global TUI-only CLI without logoutArgs returns requiresTerminal
  const copilotProvider = {
    id: "rt:copilot", preset: "copilot", name: "GitHub Copilot CLI", kind: "acp_local",
    command: copilotCmd, config: {}, available: true, createdAt: 1, updatedAt: 1,
  };
  const copilotOut = await service.logout("copilot", copilotProvider);
  assert.equal(copilotOut.loggedOut, false);
  assert.equal(copilotOut.requiresTerminal, true);
  assert.equal(copilotOut.terminalCommand, "copilot");

  const traceLines = readFileSync(tracePath, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(traceLines, [
    "codex:logout",
    "codex:logout",
    "codex:login",
    "claude:auth logout",
    "claude:logout",
  ]);
});

test("RuntimeLifecycleService detects and uninstalls managed script runtimes", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-rt-uninstall-");
  const managedBinDir = join(dir, "runtimes", "grok", ".local", "bin");
  mkdirSync(managedBinDir, { recursive: true });
  const grokBin = join(managedBinDir, "grok");
  writeFileSync(grokBin, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });

  const service = new RuntimeLifecycleService({
    dataDir: dir,
    onProviderUpsert: () => { throw new Error("unexpected"); },
  });
  t.after(() => service.shutdown());

  const provider = {
    id: "rt:grok", preset: "grok", name: "Grok Build", kind: "acp_local",
    command: grokBin, config: {}, available: true, createdAt: 1, updatedAt: 1,
  };
  assert.equal(service.isManagedInstall(provider), true);
  assert.equal(service.isManagedInstall({ preset: "grok", command: "/usr/local/bin/grok" }), false);

  const res = await service.uninstallManaged("grok", provider);
  assert.equal(res.uninstalled, true);
  assert.equal(res.scope, "script");
  assert.equal(existsSync(join(dir, "runtimes", "grok")), false);
});

test("AgentEngine supports runtime logout, primary API key editing, reset, and removing/restoring available engines", async (t) => {
  const { dir, store, engine, onCleanup } = makeEngine(t, "keyline-engine-manage-");
  trackChildProcesses(t, dir, onCleanup);
  const logoutMarker = join(dir, "logged-out.txt");

  const codexCmd = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.180.0"); process.exit(0); }
if (args[0] === "logout") { writeFileSync(${JSON.stringify(logoutMarker)}, "ok"); process.exit(0); }
process.exit(0);
`);

  // Register Codex primary + backup API key slot
  store.workspace.upsertProvider({
    id: "rt:codex", name: "Codex CLI", kind: "cli_process", preset: "codex",
    command: codexCmd,
    config: { manualCommand: true, model: "gpt-5.4", env: { OPENAI_API_KEY: "sk-initial-1111" } },
    available: true, detectedVersion: "codex-cli 0.180.0",
  });
  const backupSlot = await engine.handle("runtime_slot_create", {
    preset: "codex",
    slotLabel: "API Backup",
    authMode: "api_key",
    poolRole: "fallback_only",
    command: codexCmd,
    env: { OPENAI_API_KEY: "sk-backup-2222", OPENAI_BASE_URL: "https://old.example/v1" },
  });

  // Bind a partner and active session to rt:codex
  const channel = store.workspace.createChannel({ kind: "direct", title: "Test Channel" });
  const partner = store.workspace.upsertAgent({
    id: "agent:codex-dev",
    slug: "codex-dev",
    name: "Codex Dev",
    runtimeProviderId: "rt:codex",
    runtimeOverride: { model: "gpt-5.4", pinProviderSlot: true },
  });
  store.workspace.upsertSession({
    channelId: channel.id,
    agentId: partner.id,
    runtimeProviderId: "rt:codex",
    externalSessionId: "sess-old-1",
    cwd: dir,
  });

  // 1. Modify API key on primary slot AND additional api_key slot
  const updatedPrimary = await engine.handle("runtime_slot_update", {
    providerId: "rt:codex",
    envPatch: { OPENAI_API_KEY: "sk-rotated-9999", OPENAI_BASE_URL: "https://proxy.example/v1" },
  });
  assert.equal(updatedPrimary.config.env.OPENAI_API_KEY, "sk-rotated-9999");
  assert.equal(updatedPrimary.config.env.OPENAI_BASE_URL, "https://proxy.example/v1");

  const updatedBackup = await engine.handle("runtime_slot_update", {
    providerId: backupSlot.id,
    envPatch: { OPENAI_API_KEY: "sk-backup-3333", OPENAI_BASE_URL: null },
  });
  assert.equal(updatedBackup.config.env.OPENAI_API_KEY, "sk-backup-3333");
  assert.equal(updatedBackup.config.env.OPENAI_BASE_URL, undefined);

  // 2. Logout resets active sessions and triggers CLI logout
  const logoutRes = await engine.handle("runtime_logout", { preset: "codex", providerId: "rt:codex" });
  assert.equal(logoutRes.loggedOut, true);
  assert.equal(existsSync(logoutMarker), true);
  assert.equal(store.workspace.listSessions(channel.id).filter((s) => s.status === "active").length, 0);

  // Re-create active session before testing reset
  store.workspace.upsertSession({
    channelId: channel.id,
    agentId: partner.id,
    runtimeProviderId: "rt:codex",
    externalSessionId: "sess-old-2",
    cwd: dir,
  });

  // 3. Reset engine clears custom env/API key/model/manualCommand and resets active sessions
  const resetRes = await engine.handle("runtime_engine_reset", { providerId: "rt:codex" });
  assert.equal(resetRes.resetSessionCount, 1);
  assert.equal(resetRes.provider.config.model, undefined);
  assert.equal(resetRes.provider.config.env, undefined);
  assert.equal(resetRes.provider.config.manualCommand, undefined);

  // 4. Builtin Keyline AI still refuses reset & remove
  await assert.rejects(() => engine.handle("runtime_engine_reset", { providerId: KEYLINE_RUNTIME_ID }), /不支持重置/);
  await assert.rejects(() => engine.handle("runtime_engine_remove", { providerId: KEYLINE_RUNTIME_ID }), /不能移除/);

  // 5. Remove available engine migrates partner to Keyline AI, clears incompatible model override, removes sibling slots, and records dismissal
  const removeRes = await engine.handle("runtime_engine_remove", { providerId: "rt:codex", uninstallManaged: false });
  assert.equal(removeRes.migratedAgentCount, 1);
  assert.equal(removeRes.replacementProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(removeRes.dismissed, true);
  assert.deepEqual(removeRes.removedIds.sort(), ["rt:codex", backupSlot.id].sort());
  assert.equal(store.workspace.findProvider("rt:codex"), undefined);
  assert.equal(store.workspace.findProvider(backupSlot.id), undefined);

  const migratedPartner = store.workspace.getAgent(partner.id);
  assert.equal(migratedPartner.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(migratedPartner.runtimeOverride?.model, undefined);
  assert.equal(migratedPartner.runtimeOverride?.pinProviderSlot, undefined);

  const poolState = await engine.handle("runtime_pool_settings_get", {});
  assert.ok(poolState.dismissedPresets?.includes("codex"));

  // Restoring clears dismissal
  await engine.handle("runtime_engine_restore", { preset: "codex" });
  const afterRestore = await engine.handle("runtime_pool_settings_get", {});
  assert.equal(afterRestore.dismissedPresets?.includes("codex") ?? false, false);
});

test("AcpLocalAdapter logs JSON-RPC error frames with code/data, logs process exit code, and supports evictProvider", async (t) => {
  assert.equal(
    formatAcpRpcError({ code: -32603, message: "Internal error", data: { details: "missing reasoning_content" } }),
    "Internal error (-32603): missing reasoning_content",
  );
  assert.equal(formatAcpRpcError({ code: -32000, message: "Bad request" }), "Bad request");

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-diag-");
  trackChildProcesses(t, dir, onCleanup);
  const mockAcp = join(dir, "mock-acp-err.mjs");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-diag-1" } });
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text.includes("TRIGGER_RPC_ERROR")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-diag-1", update: { sessionUpdate: "usage_update", used: 100, size: 1000 } } });
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error", data: { details: "upstream 400 reasoning_content required" } } });
    } else if (text.includes("TRIGGER_EXIT")) {
      process.exit(42);
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { text: "ok" } });
    }
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());
  const provider = {
    id: "rt:acp-diag", name: "ACP Diag", kind: "acp_local", command: mockAcp, config: { args: [] },
    available: true, createdAt: 1, updatedAt: 1,
  };
  const agent = {
    id: "agent:diag", slug: "diag", name: "Diag", description: "", systemPrompt: "",
    mcpPolicy: { team: false, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    runtimeProviderId: provider.id, workspacePolicy: "shared", executionSafetyMode: "workspace_write",
    memoryMode: "private_only", skillIds: [], extensionIds: [], maxConcurrency: 1, archived: false,
    createdAt: 1, updatedAt: 1,
  };

  const run = async (runId, prompt) => {
    const events = [];
    await adapter.run({
      runId, channelId: "ch-diag", agent, provider, cwd: dir, prompt,
      systemContext: "", attachments: [], taskDir: join(dir, runId),
      timeoutMs: 10_000, signal: new AbortController().signal,
    }, (ev) => events.push(ev));
    return events;
  };

  // 1. JSON-RPC error includes data detail AND emits [acp-error] cli_log
  const rpcErrEvents = await run("r1", "TRIGGER_RPC_ERROR");
  const failed1 = rpcErrEvents.find((e) => e.type === "failed");
  assert.ok(failed1);
  assert.match(failed1.error, /Internal error \(-32603\): upstream 400 reasoning_content required/);
  assert.ok(rpcErrEvents.some((e) => e.type === "cli_log" && e.stream === "stderr" && e.line.includes("[acp-error]") && e.line.includes("reasoning_content required")));

  // 2. Early exit includes exit code AND emits [acp-exit] cli_log
  const exitEvents = await run("r2", "TRIGGER_EXIT");
  const failed2 = exitEvents.find((e) => e.type === "failed");
  assert.ok(failed2);
  assert.match(failed2.error, /ACP 进程提前退出（退出码 42）。/);
  assert.ok(exitEvents.some((e) => e.type === "cli_log" && e.stream === "stderr" && e.line.includes("[acp-exit]") && e.line.includes("退出码 42")));

  // 3. Warm process eviction tears down pooled worker for the targeted provider
  const okEvents = await run("r3", "HELLO");
  assert.ok(okEvents.some((e) => e.type === "completed"));
  assert.equal(adapter.warmProcessCount(), 1);
  adapter.evictProvider("rt:other");
  assert.equal(adapter.warmProcessCount(), 1);
  adapter.evictProvider("rt:acp-diag");
  assert.equal(adapter.warmProcessCount(), 0);
});
