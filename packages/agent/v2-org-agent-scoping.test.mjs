import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { matchContextAgents } from "../../src/shared/agent-context-routing.ts";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "keyline-org-scope-"));
}

test("agents_list and channels_list strictly scope to active organization and never leak legacy agent:general", async () => {
  const dir = makeTempDir();
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});

  try {
    // Create two organizations and activate Org A
    const orgA = engine.handle("organization_upsert", {
      name: "个人空间",
      mission: "日常个人研发",
      activate: true,
    });
    const orgB = engine.handle("organization_upsert", {
      name: "外部项目组",
      mission: "客户交付",
      activate: false,
    });

    const chiefA = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "幕僚长",
      roleTitle: "统筹协调",
      systemPrompt: "负责统筹规划",
      isSecretary: true,
    });
    const reviewerA = engine.handle("agent_upsert", {
      orgId: orgA.id,
      name: "superun 代码审查",
      roleTitle: "代码审查员",
      systemPrompt: "只读代码审查",
      contextRules: {
        enabled: true,
        resources: ["text", "code"],
        keywords: ["MR", "review"],
      },
    });
    const helperB = engine.handle("agent_upsert", {
      orgId: orgB.id,
      name: "B 组织专员",
      roleTitle: "外部专员",
      systemPrompt: "服务 B 组织",
      isSecretary: true,
    });

    // Unscoped RPC calls (as made by ContextPanel / ScreenshotOverlay) MUST scope to active org
    const activeAgents = engine.handle("agents_list", {});
    const activeAgentIds = activeAgents.map((a) => a.id);
    assert.ok(activeAgentIds.includes(chiefA.id));
    assert.ok(activeAgentIds.includes(reviewerA.id));
    assert.equal(activeAgentIds.includes(DEFAULT_AGENT_ID), false, "legacy agent:general must not leak");
    assert.equal(activeAgentIds.includes(helperB.id), false, "inactive org agents must not leak");

    const activeChannels = engine.handle("channels_list", {});
    assert.equal(
      activeChannels.some((ch) => ch.id === DEFAULT_CHANNEL_ID),
      false,
      "legacy channel:general must not leak when an org is active",
    );
    assert.ok(activeChannels.every((ch) => ch.orgId === orgA.id));

    // Built-in quick actions must NOT hard-bind to legacy agent:general
    const quickActions = engine.handle("quick_actions_list", {});
    for (const qa of quickActions) {
      assert.notEqual(qa.agentId, DEFAULT_AGENT_ID, `built-in quick action ${qa.id} must not bind to agent:general`);
    }

    // Mentions inside Org A must NOT fall back to orphan agent:general or Org B
    assert.equal(store.workspace.findAgentByMention("general", orgA.id), undefined);
    assert.equal(store.workspace.findAgentByMention("通用助手", orgA.id), undefined);
    assert.equal(store.workspace.findAgentByMention("B 组织专员", orgA.id), undefined);
    assert.equal(store.workspace.findAgentByMention("幕僚长", orgA.id)?.id, chiefA.id);

    // Context routing ranks org's secretary first for generic text, and specialist first for keyword match
    const plainMatches = matchContextAgents(
      { contextId: "ctx:1", selectedText: "整理一下本周待办事项" },
      activeAgents,
      activeChannels,
    ).matches;
    assert.equal(plainMatches[0]?.agent?.id, chiefA.id);
    assert.equal(plainMatches.some((m) => m.agent?.id === DEFAULT_AGENT_ID), false);

    const reviewMatches = matchContextAgents(
      { contextId: "ctx:2", selectedText: "帮我 review 这个 MR !591" },
      activeAgents,
      activeChannels,
    ).matches;
    assert.equal(reviewMatches[0]?.agent?.id, reviewerA.id);

    // Switching active organization updates agents_list / channels_list immediately
    engine.handle("organization_set_active", { orgId: orgB.id });
    const orgBAgents = engine.handle("agents_list", {});
    assert.deepEqual(orgBAgents.map((a) => a.id), [helperB.id]);

    // matter_create ignores stale channel:general when an org is active
    const created = await engine.handle("matter_create", {
      requestId: "req:stale-channel-guard",
      title: "检查渠道绑定",
      text: "确认不会落入旧 channel:general",
      channelId: DEFAULT_CHANNEL_ID,
      ownerAgentId: helperB.id,
    });
    assert.notEqual(created.task.channelId, DEFAULT_CHANNEL_ID);
    assert.equal(created.task.orgId, orgB.id);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
