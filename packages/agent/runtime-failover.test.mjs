import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentEngine } from "./engine.ts";
import {
  buildFailoverHandoffPrompt,
  isFailoverEligibleError,
  resolveProviderChain,
} from "./runtime-failover.ts";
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

describe("runtime failover & retry-with-runtime", () => {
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
        config: {},
      });
      const agent = store.workspace.upsertAgent({
        name: "Codex 额度回归", runtimeProviderId: codex.id, workspacePolicy: "isolated_dir",
      });
      await engine.handle("runtime_pool_settings_update", {
        engineKey: runtimeEngineKey(codex),
        failoverPolicy: { backupEngineKeys: [runtimeEngineKey(backup)], reservePercent: 10 },
      });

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
    assert.equal(isFailoverEligibleError("SyntaxError in user code"), false);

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
      assert.deepEqual(settings.settings.failoverByEngine[engineKey], { backupEngineKeys: [backupKey], reservePercent: 5 });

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

  it("requires explicit sameEngineFallbackModel config, respects over-budget economy limits, and selects same-engine vs external backup across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-agy-dualpool-"));
    const callLogPath = join(dir, "agy-calls.log");
    const mockAgy = makeMockCli(dir, "mock-agy.mjs", `
      import fs from "node:fs";
      const args = process.argv.slice(2);
      const modelIdx = args.indexOf("--model");
      const model = modelIdx >= 0 ? args[modelIdx + 1] : "default";
      fs.appendFileSync(${JSON.stringify(callLogPath)}, model + "\\n", "utf8");
      if (model.includes("claude")) {
        console.error("RESOURCE_EXHAUSTED: Claude/GPT quota exceeded");
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "REVIEW_DONE_BY:" + model }] } }));
      console.log(JSON.stringify({ type: "result", subtype: "success", result: "REVIEW_DONE_BY:" + model }));
    `);
    const mockCodex = makeMockCli(dir, "mock-codex.mjs", `
      import fs from "node:fs";
      fs.appendFileSync(${JSON.stringify(callLogPath)}, "codex-fallback\\n", "utf8");
      console.log("CODEX_FALLBACK_USED");
    `);

    const waitMatter = async (store, taskId) => {
      const deadline = Date.now() + 12_000;
      let d = store.getMatterXray(taskId);
      while (Date.now() < deadline && d.matter.task.status !== "completed" && d.matter.task.status !== "failed") {
        await new Promise((r) => setTimeout(r, 60));
        d = store.getMatterXray(taskId);
      }
      return d;
    };

    let store = new AgentStore(dir);
    let engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const agy = store.workspace.upsertProvider({
        id: "rt:agy",
        name: "Antigravity CLI",
        kind: "cli_process",
        preset: "agy",
        command: mockAgy,
        config: {
          argsTemplate: ["--output-format", "stream-json", "-p={{prompt}}"],
          promptMode: "arg",
          outputMode: "jsonl",
          mcpInjectMode: "env_only",
          model: "gemini-2.5-pro",
        },
        available: true,
      });
      const codex = store.workspace.upsertProvider({
        id: "rt:codex",
        name: "Codex CLI",
        kind: "cli_process",
        preset: "codex",
        command: mockCodex,
        config: { argsTemplate: ["{prompt}"] },
        available: true,
      });
      const reviewer = store.workspace.upsertAgent({
        id: "agent:cr-dualpool",
        name: "代码审查",
        runtimeProviderId: agy.id,
        runtimeOverride: { model: "claude-sonnet-4-5" },
        workspacePolicy: "isolated_dir",
      });

      const agyKey = runtimeEngineKey(agy);
      const codexKey = runtimeEngineKey(codex);

      // 1. Unconfigured sameEngineFallbackModel preserves existing external backup engine behavior
      await engine.handle("runtime_pool_settings_update", {
        engineKey: agyKey,
        failoverPolicy: { backupEngineKeys: [codexKey], reservePercent: 0 },
      });
      const mUnconfigured = await engine.handle("matter_create", {
        title: "未配置同引擎备用模型测试",
        text: "审查改动 0",
        ownerAgentId: reviewer.id,
      });
      const d0 = await waitMatter(store, mUnconfigured.task.id);
      assert.equal(d0.matter.task.status, "completed", `Unconfigured run failed: ${d0.matter.task.error}`);
      assert.match(d0.matter.task.result?.text ?? "", /CODEX_FALLBACK_USED/);
      assert.deepEqual(readFileSync(callLogPath, "utf8").trim().split("\n"), ["claude-sonnet-4-5", "codex-fallback"]);

      // Clear cooldown & log before testing explicit sameEngineFallbackModel
      store.workspace.setWorkspaceSettingJson("runtime_quota_stream_cache_v1", { version: 1, providers: {} });
      await engine.close();
      store.close();
      writeFileSync(callLogPath, "", "utf8");

      // 2. Explicit sameEngineFallbackModel: mid-run switches Claude -> Gemini instead of external Codex
      store = new AgentStore(dir);
      engine = new AgentEngine(store, async () => ({ output: null }), () => {});
      await engine.handle("runtime_pool_settings_update", {
        engineKey: agyKey,
        failoverPolicy: {
          backupEngineKeys: [codexKey],
          sameEngineFallbackModel: "gemini-2.5-pro",
          reservePercent: 0,
        },
      });
      // Seed healthy Gemini group record so fresh probe is not needed for mock CLI
      engine.runtimeQuota.streamStateByProvider.set(agy.id, {
        windows: [
          { id: "gemini-5h", label: "Gemini 5h", group: "Gemini", usedPercent: 10, remainingPercent: 90, resetsAt: Date.now() + 3600_000, status: "ok" },
        ],
        updatedAt: Date.now(),
      });
      engine.runtimeQuota.persistStreamState();

      const m1 = await engine.handle("matter_create", {
        title: "显式同引擎备用首次降级",
        text: "审查改动 1",
        ownerAgentId: reviewer.id,
      });
      const d1 = await waitMatter(store, m1.task.id);
      assert.equal(d1.matter.task.status, "completed", `Run 1 failed: ${d1.matter.task.error}`);
      assert.match(d1.matter.task.result?.text ?? "", /REVIEW_DONE_BY:gemini-2\.5-pro/);
      assert.deepEqual(readFileSync(callLogPath, "utf8").trim().split("\n"), ["claude-sonnet-4-5", "gemini-2.5-pro"]);
      const mails1 = store.workspace.listMail({ rootTaskId: m1.task.id, limit: 20 });
      assert.ok(mails1.some((m) => m.subject.includes("gemini-2.5-pro")), "Expected Gemini failover mail");

      // 3. Restart: persisted Claude/GPT cooldown + healthy Gemini + explicit config selects same-engine Gemini directly
      await engine.close();
      store.close();
      store = new AgentStore(dir);
      engine = new AgentEngine(store, async () => ({ output: null }), () => {});
      const m2 = await engine.handle("matter_create", {
        title: "重启后同引擎备用预检直切",
        text: "审查改动 2",
        ownerAgentId: reviewer.id,
      });
      const d2 = await waitMatter(store, m2.task.id);
      assert.equal(d2.matter.task.status, "completed", `Run 2 failed: ${d2.matter.task.error}`);
      assert.match(d2.matter.task.result?.text ?? "", /REVIEW_DONE_BY:gemini-2\.5-pro/);
      assert.deepEqual(readFileSync(callLogPath, "utf8").trim().split("\n"), ["claude-sonnet-4-5", "gemini-2.5-pro", "gemini-2.5-pro"]);

      // 4. Restart with Gemini also rate-limited -> selects configured external backup engine (Codex)
      engine.runtimeQuota.recordRateLimitAlert(agy.id, { message: "Gemini 429", detectedAt: Date.now() }, 600_000, "Gemini");
      await engine.close();
      store.close();
      store = new AgentStore(dir);
      engine = new AgentEngine(store, async () => ({ output: null }), () => {});
      const m3 = await engine.handle("matter_create", {
        title: "重启后双池均限流切外部备用引擎",
        text: "审查改动 3",
        ownerAgentId: reviewer.id,
      });
      const d3 = await waitMatter(store, m3.task.id);
      assert.equal(d3.matter.task.status, "completed", `Run 3 failed: ${d3.matter.task.error}`);
      assert.match(d3.matter.task.result?.text ?? "", /CODEX_FALLBACK_USED/);
      assert.deepEqual(
        readFileSync(callLogPath, "utf8").trim().split("\n"),
        ["claude-sonnet-4-5", "gemini-2.5-pro", "gemini-2.5-pro", "codex-fallback"],
      );

      // 5. Over-budget economy-only run must NOT switch to sameEngineFallbackModel or external backup
      engine.runtimeQuota.clearRateLimitAlert(agy.id, "Gemini");
      engine.runtimeQuota.clearRateLimitAlert(agy.id, "Claude/GPT");
      writeFileSync(callLogPath, "", "utf8");
      store.workspace.recordUsageLedger({
        runId: d1.matter.task.runId,
        agentId: reviewer.id,
        providerId: agy.id,
        inputTokens: 1000,
        outputTokens: 1000,
        estimatedCostUsd: 5,
        durationMs: 100,
      });
      engine.listRuntimeModels = async (id) => ({
        providerId: id,
        source: "live_cli",
        models: [
          { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" },
          { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
          { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
        ],
      });
      store.workspace.setWorkspaceSettingJson("budget_routing_policy", {
        dailyBudgetUsd: 1,
        onExceedAction: "downgrade_model",
        economyModelByPreset: { agy: "claude-haiku-4-5" },
      });
      // Mid-run over-budget economy failure must stay bounded (no switch to gemini-2.5-pro or codex)
      const mBudget1 = await engine.handle("matter_create", {
        title: "超预算经济档运行中禁切备用",
        text: "预算限制测试 1",
        ownerAgentId: reviewer.id,
      });
      const dBudget1 = await waitMatter(store, mBudget1.task.id);
      assert.equal(dBudget1.matter.task.status, "failed");
      assert.deepEqual(readFileSync(callLogPath, "utf8").trim().split("\n"), ["claude-haiku-4-5"]);

      // Preflight over-budget economy run when Claude/GPT is already rate-limited must also stay bounded
      const mBudget2 = await engine.handle("matter_create", {
        title: "超预算经济档预检禁切备用",
        text: "预算限制测试 2",
        ownerAgentId: reviewer.id,
      });
      const dBudget2 = await waitMatter(store, mBudget2.task.id);
      assert.equal(dBudget2.matter.task.status, "failed");
      assert.deepEqual(readFileSync(callLogPath, "utf8").trim().split("\n"), ["claude-haiku-4-5", "claude-haiku-4-5"]);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
