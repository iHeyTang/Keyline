import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { requiresPartnerAdmin, selectBestOwnerLocally } from "./task-router.ts";

test("fresh v32 workspace starts clean with only customizable general starter partner and routes matters directly to it", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-clean-starter-"));
  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const agents = store.workspace.listAgents(false);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].id, "agent:general");
  assert.equal(agents[0].slug, "general");
  assert.equal(agents[0].name, "通用助手");

  const matter = engine.handle("matter_create", {
    requestId: "req:clean-starter-matter",
    title: "梳理新项目架构",
    text: "帮我整理一下新项目的核心模块划分",
  });
  assert.equal(matter.task.assigneeAgentId, "agent:general");

  const localDecision = selectBestOwnerLocally(agents, "排查 TypeScript 报错", "帮我修复构建异常");
  assert.equal(localDecision.owner.id, "agent:general");
  assert.equal(localDecision.method, "sole");

  // Multi-specialist routing is retired: each workspace organization allows at most one active partner.
  const org = store.workspace.upsertOrganization({ name: "单伙伴工作区" });
  const partner = store.workspace.upsertAgent({ orgId: org.id, name: "总伙伴" });
  assert.equal(store.workspace.getPrimaryPartner(org.id)?.id, partner.id);
  assert.throws(
    () => store.workspace.upsertAgent({ orgId: org.id, slug: "legal", name: "合同法务" }),
    /唯一一位总伙伴/,
  );
});

test("requiresPartnerAdmin detects partner/engine/catalog administration intents", () => {
  assert.equal(requiresPartnerAdmin("切换伙伴底层引擎", "把伙伴的底层引擎替换成 Claude Code"), true);
  assert.equal(requiresPartnerAdmin("配置外部 MCP 服务", "添加一个新的外部 MCP 服务"), true);
  assert.equal(requiresPartnerAdmin("修复构建错误", "帮我排查 TypeScript 编译失败"), false);
});
