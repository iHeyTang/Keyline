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

  it("persists fallbackRuntimeProviderIds, fails over mid-run on 429 keeping workspace state, and supports matter_retry_with_runtime", async () => {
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

      const agent = store.workspace.upsertAgent({
        id: "agent:failover-dev",
        name: "接力测试伙伴",
        runtimeProviderId: p1.id,
        fallbackRuntimeProviderIds: [p2.id],
        workspacePolicy: "isolated_dir",
      });
      assert.deepEqual(store.workspace.getAgent(agent.id).fallbackRuntimeProviderIds, [p2.id]);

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
