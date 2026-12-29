import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentEngine } from "./engine.ts";
import {
  buildFailoverHandoffPrompt,
  describeFailoverReason,
  isFailoverEligibleError,
  isProviderWideFailoverError,
  isRuntimeAuthFailureError,
  resolveProviderChain,
} from "./runtime-failover.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { detectMcpHotContext } from "./mcp/toolset-registry.ts";
import { RuntimePoolScheduler } from "./runtime-pool.ts";
import { runtimeEngineKey } from "./runtime-catalog.ts";
import { RuntimeQuotaService } from "./runtime-quota.ts";
import { AgentStore } from "./store.ts";

function makeMockCli(dir, name, scriptBody) {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function openFailoverMcp(store, engine, agent, dir, overrides = {}) {
  const { id: runId } = store.begin({
    requestId: randomUUID(),
    text: "配置备用模型",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "test", apiKey: null, baseUrl: "http://127.0.0.1:1/v1" },
  }, "配置备用模型");
  const { token, url } = await engine.mcp.issueToken({
    runId,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    agent,
    role: "owner",
    taskDir: dir,
    cwd: dir,
    hotContext: detectMcpHotContext({ promptText: "查看备用模型并配置额度不足时的切换" }),
    ...overrides,
  });
  const call = async (method, params) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    if (error) throw new Error(error.message);
    return result;
  };
  const toolResult = (name, args) => call("tools/call", { name, arguments: args });
  return {
    list: async () => (await call("tools/list")).tools.map((tool) => tool.name),
    toolResult,
    tool: async (name, args) => {
      const result = await toolResult(name, args);
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    revoke: () => engine.mcp.revokeToken(token),
  };
}

describe("runtime failover & retry-with-runtime", () => {
  it("pauses explicitly selected Matter models without automatic failover and resumes only after user action", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-locked-model-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    const calls = [];
    const provider = (name, available = true) => store.workspace.upsertProvider({
      id: `rt:locked-${name}`, name, kind: "cli_process", preset: "custom",
      command: process.execPath, available,
    });
    const main = provider("primary");
    const backup = provider("backup");
    const unavailable = provider("offline", false);
    const agent = store.workspace.upsertAgent({ name: "锁定模型测试", runtimeProviderId: main.id, workspacePolicy: "shared" });
    const task = (id) => store.backgroundDetail(id, false).task;
    const waitFor = async (condition) => {
      for (let i = 0; i < 300; i++) {
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail("Matter did not reach the expected state");
    };
    const create = (runtime = {}) => engine.handle("matter_create", {
      title: "核查主模型", text: "继续审核", ownerAgentId: agent.id, ...runtime,
    }).task.id;
    let primaryError = "";
    engine.mcp.issueToken = async () => undefined;
    engine.adapterFor = (target) => ({
      async run(launch, emit) {
        calls.push([target.id, launch.agent.runtimeOverride?.model]);
        if (target.id === main.id && primaryError) {
          emit({ type: "failed", error: primaryError, recoverable: false });
        } else {
          emit({ type: "completed", finalText: "审核结论已回传。" });
        }
      },
    });
    try {
      for (const target of [main, unavailable]) {
        await engine.handle("runtime_pool_settings_update", {
          engineKey: runtimeEngineKey(target),
          failoverPolicy: {
            backupEngineKeys: [runtimeEngineKey(backup)],
            backupModels: { [runtimeEngineKey(backup)]: "backup-model" },
          },
        });
      }
      const locked = { runtimeProviderId: main.id, runtimeModel: "locked-model" };
      const scenarios = [
        { error: "HTTP 401 unauthorized", runtime: locked, expectedCalls: [[main.id, "locked-model"]] },
        { error: "HTTP 429 rate limit exceeded", runtime: locked, expectedCalls: [[main.id, "locked-model"]] },
        { error: "", runtime: { ...locked, runtimeProviderId: unavailable.id }, expectedCalls: [] },
      ];
      for (const scenario of scenarios) {
        primaryError = scenario.error;
        const start = calls.length;
        const id = create(scenario.runtime);
        await waitFor(() => task(id).waitingMeta?.lockedRuntimeTaskId === id);
        const paused = task(id);
        assert.equal(paused.status, "failed");
        assert.equal(paused.disposition, "needs_action");
        assert.match(paused.error, /主模型已锁定/);
        assert.deepEqual(calls.slice(start), scenario.expectedCalls);
        const switches = store.db.prepare("SELECT 1 FROM events WHERE kind = 'runtime_failover' AND run_id = ?").all(paused.runId ?? "");
        assert.equal(switches.length, 0);

        const requestId = `async-subagent:${id}`;
        engine.orchestrator.enqueueMatterInstruction(id, "Codex 只读审核已返回", [], {
          requestId, triggerMeta: { triggerKind: "async_subagent_completed" }, deferTick: true,
        });
        const callback = store.findBackgroundRequest(requestId);
        assert.equal(task(callback.id).status, "queued");
        assert.equal(task(id).waitingMeta.lockedRuntimeTaskId, id);
        assert.ok(!engine.orchestrator.selectRunnableTasks().some(({ task }) => task.id === callback.id));

        // Choosing an engine in the recovery UI is a user-authorized new turn.
        engine.runtimeQuota.clearRateLimitAlert(main.id, { model: "locked-model" });
        primaryError = "";
        engine.handle("matter_retry_with_runtime", { taskId: id, runtimeProviderId: backup.id, runtimeModel: "chosen-model" });
        await waitFor(() => calls.slice(start).some(([id, model]) => id === backup.id && model === "chosen-model"));
        await waitFor(() => engine.backgroundRuns.size === 0 && task(callback.id).status !== "queued");
        assert.equal(task(id).waitingMeta, undefined);
      }

      // A Matter using inherited model settings still follows the existing backup policy.
      primaryError = "HTTP 401 unauthorized";
      const start = calls.length;
      const unlockedId = create();
      await waitFor(() => task(unlockedId).status === "completed");
      assert.deepEqual(calls.slice(start).map(([id]) => id), [main.id, backup.id]);
      assert.equal(task(unlockedId).waitingMeta, undefined);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restricts configuration writes, preserves sibling rules, and protects metered backup edits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-chat-failover-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const addProvider = (id, authMode) => store.workspace.upsertProvider({
        id: "rt:" + id, name: id, kind: "cli_process", preset: "custom", available: true,
        command: process.execPath, config: { authMode },
      });
      const main = addProvider("main-test", "default");
      const backup = addProvider("backup-test", "default");
      const metered = addProvider("api-test", "api_key");
      const engineKey = runtimeEngineKey(main);
      const backupSpec = { engineKey: runtimeEngineKey(backup) };
      const meteredSpec = { engineKey: runtimeEngineKey(metered) };
      const agent = store.workspace.upsertAgent({ name: "设置测试", runtimeProviderId: main.id, mcpPolicy: { partnerAdmin: true } });
      const owner = await openFailoverMcp(store, engine, agent, dir);
      const read = () => owner.tool("keyline_toolset_read", { tool: "runtime_failover_get", input: { engineKey } });
      const edit = (input) => owner.tool("runtime_failover_update", { engineKey, ...input });
      const waitForApproval = async () => {
        let pending;
        for (let i = 0; i < 50 && !pending; i += 1) {
          [pending] = store.workspace.listApprovals({ status: "pending" });
          if (!pending) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(pending?.actionKind, "budget_override");
        return pending;
      };
      const settle = async (status) => {
        const pending = await waitForApproval();
        await engine.handle("approval_resolve", { approvalId: pending.id, status });
      };
      assert.equal((await read()).quotaReadable, false);
      const deniedGrants = [
        { executionSafetyMode: "readonly" },
        { externalTrustScope: "trusted_external" },
        { automated: true },
        { agent: { ...agent, mcpPolicy: { ...agent.mcpPolicy, partnerAdmin: false } } },
      ];
      for (const grant of deniedGrants) {
        const restricted = await openFailoverMcp(store, engine, agent, dir, grant);
        assert.ok(!(await restricted.list()).includes("runtime_failover_update"));
        const denial = await restricted.toolResult("runtime_failover_update", { engineKey, backups: [backupSpec] });
        assert.equal(denial.isError, true);
        assert.equal(JSON.parse(denial.content[0].text).code, "policy_denied");
        if (grant.executionSafetyMode === "readonly") {
          const verified = await restricted.tool("runtime_failover_get", { engineKey, verify: true });
          assert.equal(verified.verification.mode, "cached_health_simulation");
        }
      }
      const saved = await edit({ ruleId: "pro", sourceModels: ["pro"], backups: [backupSpec], reservePercent: 15 });
      assert.equal(saved.status, "saved");
      const groupRule = saved.rules[0];
      await edit({ backups: [backupSpec], reservePercent: 5, preferredBackupIndex: 0 });
      await edit({ reservePercent: 9, preferredBackupIndex: -1 });
      const beforeMetering = (await read()).rules;
      assert.deepEqual(beforeMetering[0], groupRule);
      assert.equal(beforeMetering[1].preferredBackup, undefined);
      assert.equal(beforeMetering[1].reservePercent, 9);
      await assert.rejects(edit({ ruleId: "overlap", sourceModels: ["PRO"], backups: [backupSpec] }), /重复/);
      await assert.rejects(edit({ reservePercent: 100 }), /0 至 99/);
      assert.deepEqual((await edit({ backups: [meteredSpec], preview: true })).meteredTargets, [metered.name]);
      assert.deepEqual((await read()).rules, beforeMetering);

      const rejected = owner.toolResult("runtime_failover_update", { engineKey, backups: [meteredSpec] });
      await settle("rejected");
      const rejectedResult = await rejected;
      assert.equal(rejectedResult.isError, true);
      assert.equal(JSON.parse(rejectedResult.content[0].text).code, "user_denied");
      assert.deepEqual((await read()).rules, beforeMetering);

      const approved = edit({ backups: [meteredSpec] });
      await settle("approved");
      assert.equal((await approved).status, "saved");
      assert.deepEqual((await read()).rules[1].backups, [meteredSpec]);

      const stale = assert.rejects(edit({ reservePercent: 17 }), /已变化/);
      await waitForApproval();
      await edit({ remove: true });
      await settle("approved");
      await stale;
      assert.deepEqual((await read()).rules, [groupRule]);

      const revocable = await openFailoverMcp(store, engine, agent, dir);
      const revoked = assert.rejects(
        revocable.tool("runtime_failover_update", { engineKey, backups: [meteredSpec] }), /已撤销/,
      );
      await waitForApproval();
      revocable.revoke();
      await settle("approved");
      await revoked;
      assert.deepEqual((await read()).rules, [groupRule]);
    } finally {
      await engine.close();
      try { store.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts Codex on credits and only switches for a spending cap, exhausted credits or a 429", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-codex-credits-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const fixture = join(dir, "quota.json");
      const codex = store.workspace.upsertProvider({
        id: "rt:codex", name: "Codex", kind: "cli_process", preset: "codex", available: true,
        command: makeMockCli(dir, "mock-codex.mjs", `
          import { readFileSync } from "node:fs";
          import { createInterface } from "node:readline";
          const { rateLimits, rejectTurn } = JSON.parse(readFileSync(${JSON.stringify(fixture)}, "utf8"));
          const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
          const threadId = "thread-credits";
          const turnId = "turn-credits";
          createInterface({ input: process.stdin }).on("line", (line) => {
            const { id, method } = JSON.parse(line);
            const reply = (result) => send({ id, result });
            const notify = (method, params) => send({ method, params });
            if (method === "initialize") reply({ userAgent: "codex/test" });
            else if (method === "account/read") reply({ account: { type: "chatgpt", planType: "pro" } });
            else if (method === "account/rateLimits/read") {
              reply({ rateLimits, ordinaryUsageAllowed: rateLimits.primary.usedPercent < 100 });
            } else if (method === "thread/start") reply({ thread: { id: threadId } });
            else if (method === "turn/start") {
              reply({ turn: { id: turnId, status: "inProgress", items: [] } });
              notify("account/rateLimits/updated", { rateLimits });
              if (!rejectTurn) {
                notify("item/agentMessage/delta", { threadId, turnId, itemId: "message", delta: "CODEX" });
              }
              notify("turn/completed", {
                threadId, turn: { id: turnId, items: [], status: rejectTurn ? "failed" : "completed",
                  error: rejectTurn ? { message: "HTTP 429 rate limit exceeded" } : null },
              });
            } else if (id != null) reply({});
          });
        `),
        config: { argsTemplate: ["exec", "--json", "-"], mcpInjectMode: "none" },
      });
      const backup = store.workspace.upsertProvider({
        id: "rt:backup", name: "Backup", kind: "cli_process", preset: "custom", available: true,
        command: makeMockCli(dir, "backup.mjs", 'console.log("BACKUP");'),
        config: { authMode: "default" },
      });
      const agent = store.workspace.upsertAgent({
        name: "Codex 额度回归", runtimeProviderId: codex.id, workspacePolicy: "isolated_dir",
        mcpPolicy: { partnerAdmin: true },
      });
      const mcp = await openFailoverMcp(store, engine, agent, dir);
      const engineKey = runtimeEngineKey(codex);
      assert.ok((await mcp.list()).includes("runtime_failover_update"));
      assert.equal((await mcp.tool("runtime_list_providers", { providerId: codex.id, includeModels: false })).providers[0].engineKey, engineKey);
      const saved = await mcp.tool("keyline_toolset_exec", {
        tool: "runtime_failover_update",
        input: { engineKey, backups: [{ engineKey: runtimeEngineKey(backup) }], reservePercent: 10 },
      });
      assert.equal(saved.status, "saved");
      const settings = await engine.handle("runtime_pool_settings_get", {});
      assert.deepEqual(settings.settings.failoverByEngine[engineKey].rules, saved.rules);
      assert.deepEqual((await mcp.tool("runtime_failover_get", { engineKey })).rules, saved.rules);

      const run = async (title, expectedProviders) => {
        const matter = await engine.handle("matter_create", { title, text: "请继续任务", ownerAgentId: agent.id });
        const deadline = Date.now() + 12_000;
        let task = store.getMatterXray(matter.task.id).matter.task;
        while (Date.now() < deadline && !["completed", "failed"].includes(task.status)) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          task = store.getMatterXray(matter.task.id).matter.task;
        }
        assert.equal(task.status, "completed", task.error);
        const starts = store.db.prepare("SELECT payload FROM events WHERE kind = 'started' AND run_id = ? ORDER BY seq")
          .all(task.runId).map(({ payload }) => JSON.parse(payload).provider);
        assert.deepEqual(starts, expectedProviders, title);
        assert.equal(task.result.text, starts.at(-1) === codex.id ? "CODEX" : "BACKUP");
      };
      const readQuota = async ({ balance = "41447.49", usedPercent = 100, spendControlReached = false, rejectTurn = false } = {}) => {
        writeFileSync(fixture, JSON.stringify({
          rejectTurn,
          rateLimits: {
            primary: { usedPercent, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
            credits: { hasCredits: true, balance },
            spendControlReached,
            rateLimitReachedType: usedPercent === 100 ? "rate_limit_reached" : null,
          },
        }));
        const [snapshot] = await engine.handle("runtime_quota_status", { providerId: codex.id, force: true });
        return snapshot;
      };

      const verify = () => mcp.tool("runtime_failover_get", { engineKey, verify: true });
      await readQuota({ balance: "0", usedPercent: 89 });
      assert.equal((await verify()).verification.next.providerId, codex.id);
      await run("剩余 11%，仍然使用主引擎", [codex.id]);
      await readQuota({ balance: "0", usedPercent: 90 });
      const atThreshold = await verify();
      assert.equal(atThreshold.verification.next.providerId, backup.id);
      assert.match(atThreshold.verification.reason, /10%/);
      await run("剩余 10%，提前切换备用", [backup.id]);

      const credits = await readQuota();
      await run("正积分，7 天窗口耗尽", [codex.id]);
      assert.equal(credits.windows[0]?.remainingPercent, 0);
      assert.ok(!credits.limitReached);
      assert.equal(engine.runtimeQuota.getQuickHealth(codex).status, "warning");
      await run("额度推送和回合完成后仍使用积分", [codex.id]);

      assert.equal((await readQuota({ usedPercent: 15, spendControlReached: true })).limitReached, true);
      await run("支出上限，周期窗口尚有余额", [backup.id]);
      assert.equal((await readQuota({ balance: "0" })).limitReached, true);
      await run("积分与周期窗口均耗尽", [backup.id]);

      await readQuota({ rejectTurn: true });
      await run("Codex 运行中返回 429", [codex.id, backup.id]);
      assert.match((await readQuota()).rateLimitAlert?.message ?? "", /429/);
      await run("真实限流期间事前切换", [backup.id]);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies failover-eligible errors and promotes healthy fallback in preflight resolution", () => {
    assert.equal(isFailoverEligibleError("HTTP 429 Too Many Requests: rate limit exceeded"), true);
    assert.equal(isFailoverEligibleError("Unauthorized: invalid api key"), true);
    assert.equal(isFailoverEligibleError("spawn codex ENOENT"), true);
    assert.equal(
      isFailoverEligibleError("Antigravity 执行器初始化失败，模型表未就绪（unknown model key MODEL_PLACEHOLDER_M535: model not found）。"),
      true,
    );
    assert.equal(isFailoverEligibleError("Unknown model ID: gemini-4-neon-xhigh"), true);
    assert.equal(isFailoverEligibleError("SyntaxError in user code"), false);
    assert.equal(
      isRuntimeAuthFailureError("401 Authentication required. Please use /login command to sign in to your account"),
      true,
    );
    assert.equal(isRuntimeAuthFailureError("401 Unauthorized"), true);
    assert.equal(isRuntimeAuthFailureError("invalid_token: Session has been revoked"), true);
    assert.equal(isRuntimeAuthFailureError("HTTP 401"), true);
    assert.equal(isRuntimeAuthFailureError("status code 401"), true);
    assert.equal(isRuntimeAuthFailureError("登录已失效，请重新授权"), true);
    assert.equal(isRuntimeAuthFailureError("SyntaxError at line 401"), false);
    assert.equal(isRuntimeAuthFailureError("Timed out after 401 ms"), false);
    assert.equal(isRuntimeAuthFailureError("HTTP 429 Too Many Requests"), false);
    assert.equal(isRuntimeAuthFailureError("HTTP 403 Forbidden: insufficient workspace permission"), false);
    assert.equal(isRuntimeAuthFailureError("spawn codex ENOENT"), false);
    assert.equal(
      isProviderWideFailoverError("Antigravity 执行器初始化失败，模型表未就绪（unknown model key MODEL_PLACEHOLDER_M535: model not found）。"),
      false,
    );
    assert.equal(
      describeFailoverReason("Antigravity 执行器初始化失败，模型表未就绪（unknown model key MODEL_PLACEHOLDER_M535: model not found）。"),
      "模型表未就绪或模型不可用",
    );
    assert.equal(describeFailoverReason("Unknown model ID: gemini-4-neon-xhigh"), "模型表未就绪或模型不可用");
    assert.equal(describeFailoverReason("spawn codex ENOENT"), "引擎命令不可用");
    assert.equal(describeFailoverReason("command not found: agy"), "引擎命令不可用");

    const quota = new RuntimeQuotaService({
      getLocalUsageByProvider: () => ({}),
      nowFn: () => 1_700_000_000_000,
    });
    quota.recordRateLimitAlert("rt:p1", {
      message: "5小时额度已达上限",
      detectedAt: 1_700_000_000_000,
    });

    const p1 = { id: "rt:p1", name: "Codex", kind: "cli_process", preset: "codex", command: "codex", config: {}, available: true, createdAt: 1, updatedAt: 1 };
    const p2 = { id: "rt:p2", name: "Claude Code", kind: "cli_process", preset: "claude", command: "claude", config: {}, available: true, createdAt: 1, updatedAt: 1 };

    const preflight = resolveProviderChain({
      primaryProviderId: "rt:p1",
      fallbackProviderIds: ["rt:p2"],
      allProviders: [p1, p2],
      getHealth: (p) => quota.getQuickHealth(p),
    });
    assert.equal(preflight.chain[0].id, "rt:p2");
    assert.equal(preflight.preflightSwitch?.fromProvider.id, "rt:p1");
    assert.equal(preflight.preflightSwitch?.toProvider.id, "rt:p2");

    const handoff = buildFailoverHandoffPrompt({
      originalPrompt: "实现登录接口",
      fromProviderName: "Codex",
      reason: "触发限流",
      partialText: "已完成路由定义",
    });
    assert.match(handoff, /Codex/);
    assert.match(handoff, /已完成路由定义/);
    assert.match(handoff, /实现登录接口/);
  });

  it("prefers backups at the quota threshold but keeps healthy main slots for automatic retries", () => {
    const provider = (id, preset, config = {}) => ({
      id, preset, config, name: id, kind: "cli_process", available: true, createdAt: 1, updatedAt: 1,
    });
    const main = provider("rt:gemini", "gemini");
    const extra = provider("rt:gemini:paid", "gemini", { authMode: "api_key" });
    const firstBackup = provider("rt:codex", "codex");
    const otherBackup = provider("rt:claude", "claude");
    const health = new Map();
    const scheduler = new RuntimePoolScheduler();
    const policy = {
      backupEngineKeys: ["preset:codex", "preset:claude"],
      reservePercent: 20,
    };
    const resolve = (overrides = {}, failoverPolicy = policy) => scheduler.resolveEngineProviderChain({
      primaryProviderId: main.id,
      allProviders: [main, extra, firstBackup, otherBackup],
      poolSettings: { byPreset: {}, failoverByEngine: { "preset:gemini": failoverPolicy } },
      getHealth: (runtime) => health.get(runtime.id),
      advanceCursor: false,
      ...overrides,
    });

    assert.equal(resolve().chain[0].id, main.id, "missing quota data does not enable the threshold");
    health.set(main.id, { status: "ok", maxUsedPercent: 79 });
    health.set(extra.id, { status: "ok", maxUsedPercent: 79 });
    assert.equal(resolve().chain[0].id, main.id, "21% remaining stays on the main engine");
    health.set(main.id, { status: "ok", maxUsedPercent: 80 });
    assert.deepEqual(resolve().chain, [extra, firstBackup, otherBackup, main],
      "a sibling above the threshold runs first, and the slot at 20% remains a last resort");
    health.set(extra.id, { status: "ok", maxUsedPercent: 81 });
    const reserved = resolve();
    assert.deepEqual(reserved.chain, [firstBackup, otherBackup, main, extra]);
    assert.match(reserved.preflightSwitch.reason, /20%/);
    assert.deepEqual(resolve({ primaryProviderId: extra.id, pinProviderSlot: true }).chain,
      [firstBackup, otherBackup, extra], "19% remaining still allows the pinned slot after backups fail");
    assert.equal(resolve({}, { ...policy, reservePercent: 0 }).chain[0].id, main.id);

    const manualPolicy = { ...policy, preferredEngineKey: "preset:claude" };
    assert.deepEqual(resolve({}, manualPolicy).chain, [otherBackup, firstBackup]);
    assert.equal(resolve({ overrideProviderId: main.id }, manualPolicy).chain[0].id, main.id);

    health.set(firstBackup.id, { status: "rate_limited" });
    assert.deepEqual(resolve().chain, [otherBackup, main, extra, firstBackup],
      "only healthy backups take priority over low-quota slots");
    health.set(otherBackup.id, { status: "unavailable" });
    assert.ok(resolve({}, manualPolicy).chain.every((runtime) => runtime.preset !== "gemini"),
      "manual mode preserves the main quota even if all backups are unavailable");
    assert.deepEqual(resolve().chain, [main, extra, firstBackup, otherBackup],
      "automatic routing can still run when neither backup is healthy");
    health.delete(firstBackup.id);
    health.set(main.id, { status: "rate_limited", maxUsedPercent: 100 });
    assert.deepEqual(resolve().chain, [firstBackup, extra, otherBackup],
      "an exhausted slot cannot serve as a low-quota fallback");
    health.set(main.id, { status: "ok", maxUsedPercent: 10 });
    assert.equal(resolve().chain[0].id, main.id, "automatic routing returns after quota recovers");
  });

  for (const scenario of ["no backup", "switch on error", "return to low-quota main", "quoted warning"]) {
    it(`handles an Antigravity credit warning delivered as a successful reply: ${scenario}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "keyline-agy-credits-"));
      const store = new AgentStore(dir);
      const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
      try {
        const quoted = scenario === "quoted warning";
        const lowMain = scenario === "return to low-quota main";
        const warning = "\n⚠ Your AI credits balance is too low to continue.\n";
        const script = makeMockCli(dir, "mock-agy.mjs", `
          import { createInterface } from "node:readline";
          const send = (value) => console.log(JSON.stringify(value));
          const warning = ${JSON.stringify(warning)};
          if (process.argv.includes("--help")) {
            console.log(${lowMain} ? "print" : "  acp  Agent Client Protocol");
          } else if (!process.argv.includes("acp")) {
            send({ event: "result", result: { status: "SUCCESS", response: warning } });
          } else {
            createInterface({ input: process.stdin }).on("line", (line) => {
              const { id, method } = JSON.parse(line);
              const reply = result => send({ jsonrpc: "2.0", id, result });
              if (method === "initialize") reply({ protocolVersion: 1 });
              else if (method === "session/new") reply({ sessionId: "agy-test" });
              else if (method === "session/prompt") {
                const chunks = ${quoted} ? [warning, "这是上游返回的提示。"]
                  : ${scenario === "no backup"} ? [warning] : [warning.slice(0, 9), warning.slice(9)];
                for (const text of chunks) {
                  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-test",
                    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
                }
                reply({ stopReason: "end_turn" });
              } else if (id != null) reply({});
            });
          }
        `);
        const agy = store.workspace.upsertProvider({
          id: "rt:agy", name: "Antigravity", kind: "cli_process", preset: "agy",
          command: script, config: {}, available: true,
        });
        const other = store.workspace.upsertProvider({
          id: "rt:other", name: "Other", kind: "cli_process", preset: "custom", available: true,
          command: makeMockCli(dir, "other.mjs", `
            import { readFileSync } from "node:fs";
            const prompt = readFileSync(0, "utf8");
            if (!prompt.includes("继续本轮任务")) throw new Error("Missing original task");
            console.log(prompt.includes("Your AI credits") ? "LEAKED" : "CONTINUED");
          `),
          config: { promptMode: "stdin" },
        });
        const [main, backup] = lowMain ? [other, agy] : [agy, other];
        if (lowMain) {
          engine.runtimeQuota.recordStreamQuota(main.id, {
            windows: [{ id: "weekly", label: "7 天", usedPercent: 80, remainingPercent: 20, status: "warning" }],
          });
        }
        if (scenario !== "no backup") {
          await engine.handle("runtime_pool_settings_update", {
            engineKey: runtimeEngineKey(main),
            failoverPolicy: { backupEngineKeys: [runtimeEngineKey(backup)], reservePercent: lowMain ? 20 : 0 },
          });
        }
        const agent = store.workspace.upsertAgent({
          name: "接力测试", runtimeProviderId: main.id, workspacePolicy: "isolated_dir",
        });
        const matter = await engine.handle("matter_create", {
          title: "测试额度接力", text: "继续本轮任务", ownerAgentId: agent.id,
        });
        const deadline = Date.now() + 12_000;
        let task = store.getMatterXray(matter.task.id).matter.task;
        while (Date.now() < deadline && !["completed", "failed"].includes(task.status)) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          task = store.getMatterXray(matter.task.id).matter.task;
        }
        const switches = store.db.prepare("SELECT payload FROM events WHERE kind = 'runtime_failover' AND run_id = ? ORDER BY seq")
          .all(task.runId).map(({ payload }) => JSON.parse(payload)).map((e) => [e.stage, e.fromProviderId, e.toProviderId]);
        if (scenario === "no backup") {
          assert.equal(task.status, "failed");
          assert.match(task.error, /AI 积分不足/);
          assert.ok(!task.result?.text?.includes("Your AI credits"));
          assert.deepEqual(switches, []);
        } else if (quoted) {
          assert.equal(task.status, "completed", task.error);
          assert.equal(task.result.text, warning.trimStart() + "这是上游返回的提示。");
          assert.deepEqual(switches, []);
        } else {
          assert.equal(task.status, "completed", task.error);
          assert.equal(task.result.text, "CONTINUED");
          assert.deepEqual(switches, [
            ...(lowMain ? [["preflight", other.id, agy.id]] : []),
            ["mid_run", agy.id, other.id],
          ]);
        }
        assert.equal(engine.runtimeQuota.getQuickHealth(agy).status, quoted ? "ok" : "rate_limited");
      } finally {
        await engine.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  for (const scenario of ["transient cold-start recovery", "persistent switch to backup", "persistent no backup"]) {
    it(`handles Antigravity empty-model-catalog executor warning: ${scenario}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "keyline-agy-executor-failover-"));
      const store = new AgentStore(dir);
      const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
      try {
        const counterFile = join(dir, "spawns.txt");
        writeFileSync(counterFile, "0", "utf8");
        const warning = "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n";
        const transient = scenario === "transient cold-start recovery";
        const script = makeMockCli(dir, "mock-agy-executor.mjs", `
          import { readFileSync, writeFileSync } from "node:fs";
          import { createInterface } from "node:readline";
          const counterFile = ${JSON.stringify(counterFile)};
          const warning = ${JSON.stringify(warning)};
          const transient = ${JSON.stringify(transient)};
          const send = (value) => console.log(JSON.stringify(value));
          if (process.argv.includes("--help")) {
            console.log("  acp  Agent Client Protocol");
          } else {
            const count = Number(readFileSync(counterFile, "utf8").trim() || "0") + 1;
            writeFileSync(counterFile, String(count), "utf8");
            const broken = !transient || count === 1;
            createInterface({ input: process.stdin }).on("line", (line) => {
              const { id, method, params } = JSON.parse(line);
              const reply = (payload) => send({ jsonrpc: "2.0", id, ...payload });
              if (method === "initialize") reply({ result: { protocolVersion: 1 } });
              else if (method === "session/new") reply({ result: { sessionId: "agy-exec-" + count } });
              else if (method === "session/set_model") {
                if (broken) reply({ error: { code: -32602, message: "Unknown model ID: " + params.modelId } });
                else reply({ result: { currentModelId: params.modelId } });
              } else if (method === "session/prompt") {
                const text = broken ? warning : "AGY_RECOVERED";
                send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
                reply({ result: { stopReason: "end_turn" } });
              } else if (id != null) reply({ result: {} });
            });
          }
        `);
        const agy = store.workspace.upsertProvider({
          id: "rt:agy", name: "Antigravity", kind: "cli_process", preset: "agy",
          command: script, config: {}, available: true,
        });
        const backup = store.workspace.upsertProvider({
          id: "rt:backup", name: "Backup", kind: "cli_process", preset: "custom", available: true,
          command: makeMockCli(dir, "backup.mjs", `
            import { readFileSync } from "node:fs";
            const prompt = readFileSync(0, "utf8");
            if (!prompt.includes("继续执行")) throw new Error("Missing original task");
            console.log(prompt.includes("MODEL_PLACEHOLDER_M535") || prompt.includes("failed to construct executor") ? "LEAKED" : "BACKUP_OK");
          `),
          config: { promptMode: "stdin" },
        });
        if (scenario !== "persistent no backup") {
          await engine.handle("runtime_pool_settings_update", {
            engineKey: runtimeEngineKey(agy),
            failoverPolicy: { backupEngineKeys: [runtimeEngineKey(backup)], reservePercent: 0 },
          });
        }
        const agent = store.workspace.upsertAgent({
          name: "AGY 空模型表恢复测试", runtimeProviderId: agy.id,
          runtimeOverride: { model: "gemini-4-neon-xhigh" }, workspacePolicy: "isolated_dir",
        });
        const matter = await engine.handle("matter_create", {
          title: `测试 ${scenario}`, text: "继续执行", ownerAgentId: agent.id,
        });
        const deadline = Date.now() + 12_000;
        let task = store.getMatterXray(matter.task.id).matter.task;
        while (Date.now() < deadline && !["completed", "failed"].includes(task.status)) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          task = store.getMatterXray(matter.task.id).matter.task;
        }
        const switches = store.db.prepare("SELECT payload FROM events WHERE kind = 'runtime_failover' AND run_id = ? ORDER BY seq")
          .all(task.runId).map(({ payload }) => JSON.parse(payload));
        assert.equal(Number(readFileSync(counterFile, "utf8").trim()), 2, "should spawn once + 1x cold-start retry");
        assert.equal(engine.runtimeQuota.getQuickHealth(agy).status, "ok", "executor init error must not falsely mark quota rate_limited");
        if (transient) {
          assert.equal(task.status, "completed", task.error);
          assert.equal(task.result.text, "AGY_RECOVERED");
          assert.deepEqual(switches, []);
        } else if (scenario === "persistent switch to backup") {
          assert.equal(task.status, "completed", task.error);
          assert.equal(task.result.text, "BACKUP_OK");
          assert.equal(switches.length, 1);
          assert.equal(switches[0].fromProviderId, agy.id);
          assert.equal(switches[0].toProviderId, backup.id);
          assert.equal(switches[0].reason, "模型表未就绪或模型不可用");
        } else {
          assert.equal(task.status, "failed");
          assert.match(task.error, /模型表未就绪.*MODEL_PLACEHOLDER_M535/);
          assert.ok(!task.result?.text?.includes("failed to construct executor"));
          assert.deepEqual(switches, []);
        }
      } finally {
        await engine.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("applies the backup model to the CLI and started events for manual, quota and mid-run switches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-backup-model-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const provider = (name, script) => store.workspace.upsertProvider({
        id: `rt:${name}`, name, kind: "cli_process", preset: "custom", available: true,
        command: makeMockCli(dir, `${name}.mjs`, script),
        config: { model: `${name}-default`, argsTemplate: ["{{model}}", "{{prompt}}"], promptMode: "arg" },
      });
      const main = provider("main", `
        if (process.argv[2] !== "partner-model") throw new Error("Unexpected main model");
        console.error("HTTP 429 rate limit exceeded");
        process.exit(1);
      `);
      const backup = provider("backup", 'console.log("received:" + process.argv[2]);');
      const backupKey = runtimeEngineKey(backup);
      const agent = store.workspace.upsertAgent({
        name: "备用模型测试", runtimeProviderId: main.id, runtimeOverride: { model: "partner-model" },
        workspacePolicy: "isolated_dir",
      });

      const check = async (mode, model) => {
        await engine.handle("runtime_pool_settings_update", {
          engineKey: runtimeEngineKey(main),
          failoverPolicy: {
            backupEngineKeys: [backupKey], backupModels: { [backupKey]: model },
            reservePercent: mode === "quota" ? 20 : 0,
            ...(mode === "manual" ? { preferredEngineKey: backupKey } : {}),
          },
        });
        const matter = await engine.handle("matter_create", {
          title: `测试备用模型 ${mode}`, text: "请确认执行模型", ownerAgentId: agent.id,
        });
        const deadline = Date.now() + 12_000;
        let task = store.getMatterXray(matter.task.id).matter.task;
        while (Date.now() < deadline && !["completed", "failed"].includes(task.status)) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          task = store.getMatterXray(matter.task.id).matter.task;
        }
        assert.equal(task.status, "completed", task.error);
        const expected = model || "backup-default";
        assert.equal(task.result.text, `received:${expected}`, mode);
        const starts = store.db.prepare("SELECT payload FROM events WHERE kind = 'started' AND run_id = ? ORDER BY seq")
          .all(task.runId).map(({ payload }) => JSON.parse(payload));
        assert.deepEqual(starts.map((e) => [e.provider, e.model]), [
          ...(mode === "mid_run" ? [[main.id, "partner-model"]] : []),
          [backup.id, expected],
        ], mode);
        assert.equal(store.workspace.getAgent(agent.id).runtimeOverride.model, "partner-model");
        assert.equal(store.workspace.getProvider(main.id).config.model, "main-default");
        assert.equal(store.workspace.getProvider(backup.id).config.model, "backup-default");
      };

      await check("manual", "selected-manual");
      await check("manual", "");
      engine.runtimeQuota.recordStreamQuota(main.id, {
        windows: [{ id: "week", label: "7 天", usedPercent: 80, remainingPercent: 20, status: "warning" }],
      });
      await check("quota", "selected-quota");
      await check("mid_run", "selected-on-error");
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the engine settings for mid-run 429 and subsequent agents while preserving explicit retries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-failover-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {

      const primaryScript = makeMockCli(dir, "mock-primary.mjs", `
        import fs from "node:fs";
        fs.writeFileSync("from-primary.txt", "partial-work", "utf8");
        console.error("HTTP 429 rate limit exceeded, try again later");
        process.exit(1);
      `);
      const backupScript = makeMockCli(dir, "mock-backup.mjs", `
        import fs from "node:fs";
        const hadPartial = fs.existsSync("from-primary.txt");
        fs.writeFileSync("from-backup.txt", hadPartial ? "continued-cleanly" : "fresh", "utf8");
        console.log("BACKUP_COMPLETED:" + (hadPartial ? "with-state" : "fresh"));
      `);

      const p1 = store.workspace.upsertProvider({
        id: "rt:mock-primary",
        name: "Mock Primary",
        kind: "cli_process",
        preset: "custom",
        command: primaryScript,
        config: { argsTemplate: ["{prompt}"] },
        available: true,
      });
      const p2 = store.workspace.upsertProvider({
        id: "rt:mock-backup",
        name: "Mock Backup",
        kind: "cli_process",
        preset: "custom",
        command: backupScript,
        config: { argsTemplate: ["{prompt}"] },
        available: true,
      });

      const engineKey = runtimeEngineKey(p1);
      const backupKey = runtimeEngineKey(p2);
      const settings = await engine.handle("runtime_pool_settings_update", {
        engineKey,
        failoverPolicy: { backupEngineKeys: [backupKey], reservePercent: 5 },
      });
      assert.deepEqual(settings.settings.failoverByEngine[engineKey], {
        rules: [{ id: "default", sourceModels: [], backups: [{ engineKey: backupKey }], reservePercent: 5 }],
        backupEngineKeys: [backupKey],
        reservePercent: 5,
      });

      const agent = store.workspace.upsertAgent({
        id: "agent:failover-dev",
        name: "接力测试伙伴",
        runtimeProviderId: p1.id,
        workspacePolicy: "isolated_dir",
      });
      assert.equal(store.workspace.getAgent(agent.id).fallbackRuntimeProviderIds, undefined);

      const matter = await engine.handle("matter_create", {
        title: "测试限流接力",
        text: "请完成测试文件写入",
        ownerAgentId: agent.id,
      });
      const rootId = matter.task.id;

      // Wait for failover run to complete
      const deadline = Date.now() + 12_000;
      let detail = store.getMatterXray(rootId);
      while (Date.now() < deadline && detail.matter.task.status !== "completed" && detail.matter.task.status !== "failed") {
        await new Promise((r) => setTimeout(r, 80));
        detail = store.getMatterXray(rootId);
      }

      assert.equal(detail.matter.task.status, "completed", `Expected completed after failover, got: ${detail.matter.task.error}`);
      assert.match(detail.matter.task.result?.text ?? "", /BACKUP_COMPLETED:with-state/);
      // Verify failover mail logged on timeline
      const mails = store.workspace.listMail({ rootTaskId: rootId, limit: 20 });
      assert.ok(mails.some((m) => m.subject.includes("引擎自动接力")), "Expected failover status mail on timeline");

      const secondAgent = store.workspace.upsertAgent({
        name: "同引擎伙伴",
        runtimeProviderId: p1.id,
        workspacePolicy: "isolated_dir",
      });
      const second = await engine.handle("matter_create", {
        title: "测试其他伙伴共用引擎冷却状态",
        text: "请完成另一个测试",
        ownerAgentId: secondAgent.id,
      });
      const secondDeadline = Date.now() + 12_000;
      let secondTask = store.getMatterXray(second.task.id).matter.task;
      while (Date.now() < secondDeadline && !["completed", "failed"].includes(secondTask.status)) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        secondTask = store.getMatterXray(second.task.id).matter.task;
      }
      assert.equal(secondTask.status, "completed", secondTask.error);
      assert.match(secondTask.result?.text ?? "", /BACKUP_COMPLETED:fresh/);

      // Now test explicit "换引擎重做" (matter_retry_with_runtime)
      const retried = await engine.handle("matter_retry_with_runtime", {
        taskId: rootId,
        runtimeProviderId: p2.id,
        instruction: "再补一份验证",
      });
      assert.equal(retried.matter.disposition, "in_progress");

      const retryDeadline = Date.now() + 12_000;
      let latest = store.getMatterXray(rootId);
      while (Date.now() < retryDeadline) {
        const followups = store.listFollowupsForMatter(rootId, false);
        if (followups.some((f) => f.runtimeProviderId === p2.id && f.status === "completed")) break;
        await new Promise((r) => setTimeout(r, 80));
        latest = store.getMatterXray(rootId);
      }
      const followups = store.listFollowupsForMatter(rootId, false);
      const retryFollowup = followups.find((f) => f.runtimeProviderId === p2.id);
      assert.ok(retryFollowup, "Expected followup task with explicit runtimeProviderId");
      assert.equal(retryFollowup.status, "completed");
      assert.match(retryFollowup.result?.text ?? "", /BACKUP_COMPLETED/);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes model-scoped rules across same-engine and multi-model cross-engine backups with model-scoped cooldowns and quota groups", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-model-failover-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const stateFile = join(dir, "behavior.json");
      writeFileSync(stateFile, JSON.stringify({ failModels: ["claude-opus-4-6"] }), "utf8");
      const script = makeMockCli(dir, "mock-multi.mjs", `
        import { readFileSync } from "node:fs";
        const model = process.argv[2];
        const cfg = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
        if (cfg.authFailEngine && process.env.ENGINE_TAG === cfg.authFailEngine) {
          console.error("HTTP 401 Unauthorized: invalid api key");
          process.exit(1);
        }
        if ((cfg.failModels || []).includes(model)) {
          console.error("HTTP 429 rate limit exceeded for " + model);
          process.exit(1);
        }
        console.log(process.env.ENGINE_TAG + ":" + model);
      `);
      const main = store.workspace.upsertProvider({
        id: "rt:agy", name: "Antigravity", kind: "cli_process", preset: "agy", available: true,
        command: script,
        config: { argsTemplate: ["{{model}}", "{{prompt}}"], promptMode: "arg", env: { ENGINE_TAG: "agy" } },
      });
      const secondary = store.workspace.upsertProvider({
        id: "rt:codex", name: "Codex", kind: "cli_process", preset: "codex", available: true,
        command: script,
        config: { argsTemplate: ["{{model}}", "{{prompt}}"], promptMode: "arg", env: { ENGINE_TAG: "codex" } },
      });

      await engine.handle("runtime_pool_settings_update", {
        engineKey: runtimeEngineKey(main),
        failoverPolicy: {
          rules: [
            {
              id: "claude-rule",
              sourceModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
              backups: [
                { engineKey: runtimeEngineKey(main), model: "gemini-2.5-pro" },
                { engineKey: runtimeEngineKey(secondary), model: "gpt-5.4" },
                { engineKey: runtimeEngineKey(secondary), model: "gpt-5.4-mini" },
              ],
              reservePercent: 20,
            },
            {
              id: "gemini-rule",
              sourceModels: ["gemini-2.5-pro"],
              backups: [
                { engineKey: runtimeEngineKey(main), model: "gemini-2.5-flash" },
              ],
              reservePercent: 20,
            },
          ],
        },
      });

      const claudePartner = store.workspace.upsertAgent({
        name: "Claude 伙伴", runtimeProviderId: main.id, runtimeOverride: { model: "claude-opus-4-6" }, workspacePolicy: "isolated_dir",
      });
      const geminiPartner = store.workspace.upsertAgent({
        name: "Gemini 伙伴", runtimeProviderId: main.id, runtimeOverride: { model: "gemini-2.5-pro" }, workspacePolicy: "isolated_dir",
      });

      const runTask = async (ownerAgentId, title) => {
        const matter = await engine.handle("matter_create", { title, text: "执行测试", ownerAgentId });
        const deadline = Date.now() + 12_000;
        let task = store.getMatterXray(matter.task.id).matter.task;
        while (Date.now() < deadline && !["completed", "failed"].includes(task.status)) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          task = store.getMatterXray(matter.task.id).matter.task;
        }
        assert.equal(task.status, "completed", task.error);
        const starts = store.db.prepare("SELECT payload FROM events WHERE kind = 'started' AND run_id = ? ORDER BY seq")
          .all(task.runId).map(({ payload }) => JSON.parse(payload)).map((e) => [e.provider, e.model]);
        const switches = store.db.prepare("SELECT payload FROM events WHERE kind = 'runtime_failover' AND run_id = ? ORDER BY seq")
          .all(task.runId).map(({ payload }) => JSON.parse(payload));
        return { task, starts, switches };
      };

      // 1. Mid-run 429 on agy/claude-opus-4-6 switches to same-engine agy/gemini-2.5-pro
      const r1 = await runTask(claudePartner.id, "同引擎切换备用模型");
      assert.equal(r1.task.result.text, "agy:gemini-2.5-pro");
      assert.deepEqual(r1.starts, [[main.id, "claude-opus-4-6"], [main.id, "gemini-2.5-pro"]]);
      assert.equal(r1.switches[0]?.fromModel, "claude-opus-4-6");
      assert.equal(r1.switches[0]?.toModel, "gemini-2.5-pro");

      // 2. Subsequent run on claude-opus-4-6 preflight-switches because claude-opus-4-6 kept its cooldown
      const r2 = await runTask(claudePartner.id, "主模型冷却期间事前切换");
      assert.equal(r2.task.result.text, "agy:gemini-2.5-pro");
      assert.deepEqual(r2.starts, [[main.id, "gemini-2.5-pro"]]);
      assert.equal(r2.switches[0]?.stage, "preflight");

      // 3. Gemini partner on the SAME engine is NOT blocked by claude-opus-4-6 cooldown!
      const r3 = await runTask(geminiPartner.id, "同引擎其他模型不受影响");
      assert.equal(r3.task.result.text, "agy:gemini-2.5-pro");
      assert.deepEqual(r3.starts, [[main.id, "gemini-2.5-pro"]]);
      assert.deepEqual(r3.switches, []);

      // 4. Quota-group awareness: Gemini drops to 15% remaining while Claude/GPT stays 100%
      engine.runtimeQuota.clearRateLimitAlert(main.id);
      writeFileSync(stateFile, JSON.stringify({ failModels: [] }), "utf8");
      engine.runtimeQuota.recordStreamQuota(main.id, {
        windows: [
          { id: "gem-5h", group: "Gemini", label: "Gemini · 5 小时", usedPercent: 85, remainingPercent: 15, status: "warning" },
          { id: "cg-5h", group: "Claude/GPT", label: "Claude/GPT · 5 小时", usedPercent: 0, remainingPercent: 100, status: "ok" },
        ],
      });
      const r4 = await runTask(geminiPartner.id, "Gemini 额度低于阈值切换");
      assert.equal(r4.task.result.text, "agy:gemini-2.5-flash");
      assert.equal(r4.switches[0]?.stage, "preflight");
      const r5 = await runTask(claudePartner.id, "Claude 额度充足不切换");
      assert.equal(r5.task.result.text, "agy:claude-opus-4-6");
      assert.deepEqual(r5.switches, []);

      // 5. Provider-wide 401 on agy skips same-engine backup and chains across multiple models on codex (gpt-5.4 429 -> gpt-5.4-mini)
      engine.runtimeQuota.purgeProviderState(main.id);
      writeFileSync(stateFile, JSON.stringify({ authFailEngine: "agy", failModels: ["gpt-5.4"] }), "utf8");
      const r6 = await runTask(claudePartner.id, "认证失败跨引擎且同备用引擎多模型接力");
      assert.equal(r6.task.result.text, "codex:gpt-5.4-mini");
      assert.deepEqual(r6.starts, [
        [main.id, "claude-opus-4-6"],
        [secondary.id, "gpt-5.4"],
        [secondary.id, "gpt-5.4-mini"],
      ]);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
