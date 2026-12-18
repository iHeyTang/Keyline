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

  it("honors manual selection and quota reservation for all slots in the main engine", () => {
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
      reservePercent: 5,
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
    health.set(main.id, { status: "warning", maxUsedPercent: 95 });
    assert.equal(resolve().chain[0].id, extra.id, "a sibling above the threshold remains eligible");
    health.set(extra.id, { status: "warning", maxUsedPercent: 96 });
    const reserved = resolve();
    assert.deepEqual(reserved.chain.map((runtime) => runtime.id), [firstBackup.id, otherBackup.id]);
    assert.match(reserved.preflightSwitch.reason, /5%/);
    assert.equal(resolve({ primaryProviderId: extra.id, pinProviderSlot: true }).chain[0].id, firstBackup.id);

    health.set(main.id, { status: "ok", maxUsedPercent: 10 });
    assert.equal(resolve().chain[0].id, main.id, "automatic routing returns after quota recovers");
    const manualPolicy = { ...policy, preferredEngineKey: "preset:claude" };
    assert.deepEqual(resolve({}, manualPolicy).chain.map((runtime) => runtime.id), [otherBackup.id, firstBackup.id]);
    assert.equal(resolve({ overrideProviderId: main.id }, manualPolicy).chain[0].id, main.id);

    health.set(firstBackup.id, { status: "rate_limited" });
    health.set(otherBackup.id, { status: "unavailable" });
    assert.ok(resolve({}, manualPolicy).chain.every((runtime) => runtime.preset !== "gemini"),
      "manual mode preserves the main quota even if all backups are unavailable");
    health.set(main.id, { status: "warning", maxUsedPercent: 95 });
    assert.equal(resolve().chain[0].preset, "gemini", "automatic routing can still run when neither backup is healthy");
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
});
