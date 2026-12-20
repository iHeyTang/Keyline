import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPartnerCapabilityMap,
  formatPartnerRosterLine,
} from "./partner-capabilities.ts";
import { RuntimeQuotaService } from "./runtime-quota.ts";
import { selectBestOwnerLocally, selectTaskOwnerWithRunner } from "./task-router.ts";

function makeAgent(overrides) {
  const now = Date.now();
  return {
    id: overrides.id ?? "agent:test",
    slug: overrides.slug ?? "test",
    name: overrides.name ?? "测试伙伴",
    roleTitle: overrides.roleTitle,
    description: overrides.description ?? "",
    avatar: { icon: "sparkles" },
    runtimeProviderId: overrides.runtimeProviderId ?? "rt:codex",
    systemPrompt: overrides.systemPrompt ?? "",
    defaultCwd: overrides.defaultCwd,
    workspacePolicy: overrides.workspacePolicy ?? "isolated_dir",
    skillIds: overrides.skillIds ?? [],
    extensionIds: [],
    mcpPolicy: {
      team: true,
      artifacts: true,
      memoryRead: true,
      memoryWrite: true,
      extensions: true,
      ...(overrides.mcpPolicy ?? {}),
    },
    memoryMode: "shared_global",
    maxConcurrency: overrides.maxConcurrency ?? 2,
    isSecretary: Boolean(overrides.isSecretary),
    isBuiltin: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makeProvider(overrides) {
  const now = Date.now();
  return {
    id: overrides.id ?? "rt:codex",
    name: overrides.name ?? "Codex",
    kind: "cli_process",
    preset: overrides.preset ?? "codex",
    command: overrides.command ?? "codex",
    config: {},
    available: overrides.available ?? true,
    createdAt: now,
    updatedAt: now,
  };
}

describe("partner capability roster & routing", () => {
  it("builds rich partner capability profiles including skills, MCP servers, connectors, and live runtime health", () => {
    const quota = new RuntimeQuotaService({
      getLocalUsageByProvider: () => ({}),
      nowFn: () => 1_700_000_000_000,
    });
    quota.recordRateLimitAlert("rt:codex", {
      message: "5小时额度已达上限",
      detectedAt: 1_700_000_000_000,
      resetsAt: 1_700_000_360_000,
    });

    const motionAgent = makeAgent({
      id: "agent:motion",
      slug: "motion",
      name: "小动",
      roleTitle: "视频动效师",
      description: "负责交互演示与视觉包装",
      runtimeProviderId: "rt:claude",
      skillIds: ["vibe-reel"],
      mcpPolicy: { serverIds: ["mcp:figma"] },
      defaultCwd: "/tmp/video-studio",
    });
    const codeAgent = makeAgent({
      id: "agent:coder",
      slug: "coder",
      name: "老码",
      roleTitle: "后端工程师",
      description: "专注后端服务开发",
      runtimeProviderId: "rt:codex",
      skillIds: ["security-audit"],
    });

    const caps = buildPartnerCapabilityMap({
      agents: [motionAgent, codeAgent],
      skills: [
        { id: "vibe-reel", name: "vibe-reel", description: "将网页与代码转为 1080p 60fps 宣传动效视频", enabled: true },
        { id: "security-audit", name: "security-audit", description: "代码安全漏洞与权限审查", enabled: true },
      ],
      mcpServers: [
        {
          id: "mcp:figma",
          name: "Figma",
          transport: "stdio",
          args: [],
          envKeys: [],
          requireApprovalOnWrite: false,
          enabled: true,
          status: "connected",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      connectors: [
        {
          binding: {
            id: "b1",
            agentId: "agent:motion",
            endpointId: "e1",
            modes: ["owner_dm", "group"],
            enabled: true,
          },
          endpoint: {
            id: "e1",
            platform: "feishu",
            label: "研发群机器人",
            status: "connected",
          },
        },
      ],
      providers: [
        makeProvider({ id: "rt:claude", name: "Claude Code", preset: "claude", available: true }),
        makeProvider({ id: "rt:codex", name: "Codex", preset: "codex", available: true }),
      ],
      getRuntimeHealth: (p) => quota.getQuickHealth(p),
    });

    assert.equal(caps["agent:motion"].skills.length, 1);
    assert.deepEqual(caps["agent:motion"].mcpServers, ["Figma"]);
    assert.equal(caps["agent:motion"].connectors[0].platform, "feishu");
    assert.equal(caps["agent:motion"].runtimeHealth?.status, "ok");
    assert.equal(caps["agent:coder"].runtimeHealth?.status, "rate_limited");

    const motionLine = formatPartnerRosterLine(motionAgent, caps["agent:motion"], 0);
    assert.match(motionLine, /职衔: 视频动效师/);
    assert.match(motionLine, /Claude Code \[可用\]/);
    assert.match(motionLine, /技能: vibe-reel/);
    assert.match(motionLine, /外部MCP: Figma/);
    assert.match(motionLine, /通道: 飞书\(私聊\/群聊\)/);

    const coderLine = formatPartnerRosterLine(codeAgent, caps["agent:coder"], 1);
    assert.match(coderLine, /Codex \[已限流\]/);
    assert.match(coderLine, /负载: 1\//);

    // stableForSystemPrompt omits volatile load and live quota/health tags so prompt caches stay warm
    const stableLineA = formatPartnerRosterLine(codeAgent, caps["agent:coder"], 0, undefined, { stableForSystemPrompt: true });
    const stableLineB = formatPartnerRosterLine(codeAgent, caps["agent:coder"], 2, undefined, { stableForSystemPrompt: true });
    assert.equal(stableLineA, stableLineB);
    assert.doesNotMatch(stableLineA, /负载:/);
    assert.doesNotMatch(stableLineA, /已限流|额度紧张/);
    assert.match(stableLineA, /引擎: Codex/);
  });

  it("routes tasks using bound skill capabilities and deprioritizes rate-limited/unavailable peers", () => {
    const secretary = makeAgent({
      id: "agent:sec",
      slug: "sec",
      name: "总助",
      description: "综合统筹伙伴",
      isSecretary: true,
      runtimeProviderId: "rt:claude",
    });
    const peerA = makeAgent({
      id: "agent:a",
      slug: "alpha",
      name: "阿甲",
      description: "综合开发伙伴",
      runtimeProviderId: "rt:codex",
      skillIds: ["vibe-reel"],
    });
    const peerB = makeAgent({
      id: "agent:b",
      slug: "beta",
      name: "阿乙",
      description: "综合开发伙伴",
      runtimeProviderId: "rt:claude",
      skillIds: ["vibe-reel"],
    });

    const quota = new RuntimeQuotaService({
      getLocalUsageByProvider: () => ({}),
      nowFn: () => 1_700_000_000_000,
    });
    quota.recordRateLimitAlert("rt:codex", {
      message: "429 rate limit exceeded",
      detectedAt: 1_700_000_000_000,
    });

    const caps = buildPartnerCapabilityMap({
      agents: [secretary, peerA, peerB],
      skills: [{ id: "vibe-reel", name: "vibe-reel", description: "生成产品宣传动效视频与封面", enabled: true }],
      mcpServers: [],
      connectors: [],
      providers: [
        makeProvider({ id: "rt:codex", name: "Codex", preset: "codex", available: true }),
        makeProvider({ id: "rt:claude", name: "Claude Code", preset: "claude", available: true }),
      ],
      getRuntimeHealth: (p) => quota.getQuickHealth(p),
    });

    // Both peerA and peerB have the skill, but peerA's Codex runtime is rate-limited -> picks peerB
    const decision = selectBestOwnerLocally(
      [secretary, peerA, peerB],
      "做一个产品宣传动效视频",
      "用 vibe-reel 给首页做一个 15 秒宣传片",
      {},
      caps,
    );
    assert.equal(decision.owner.id, "agent:b");

    // Explicit @mention still overrides rate-limit penalty
    const explicit = selectBestOwnerLocally(
      [secretary, peerA, peerB],
      "指定任务",
      "请 @alpha 帮我看看这个视频脚本",
      {},
      caps,
    );
    assert.equal(explicit.owner.id, "agent:a");
  });

  it("includes skills, MCP servers, connectors, and runtime health in the LLM router payload", async () => {
    const a1 = makeAgent({ id: "agent:sec", slug: "sec", name: "总助", isSecretary: true, runtimeProviderId: "rt:claude" });
    const a2 = makeAgent({ id: "agent:feishu", slug: "feishu", name: "飞书专员", runtimeProviderId: "rt:claude", skillIds: ["feishu-liaison"] });
    const caps = buildPartnerCapabilityMap({
      agents: [a1, a2],
      skills: [{ id: "feishu-liaison", name: "feishu-liaison", description: "飞书文档与群聊协同", enabled: true }],
      mcpServers: [],
      connectors: [
        {
          binding: { id: "b1", agentId: "agent:feishu", endpointId: "e1", modes: ["owner_dm"], enabled: true },
          endpoint: { id: "e1", platform: "feishu", label: "主飞书", status: "connected" },
        },
      ],
      providers: [makeProvider({ id: "rt:claude", name: "Claude Code", preset: "claude", available: true })],
    });

    let capturedPayload = null;
    const decision = await selectTaskOwnerWithRunner(
      async (_sys, usr) => {
        capturedPayload = JSON.parse(usr);
        return JSON.stringify({ ownerAgentId: "agent:feishu", collaboratorIds: [], reason: "已绑定飞书通道与飞书技能" });
      },
      [a1, a2],
      "汇总飞书群需求",
      "把今天飞书群里的产品讨论整理成待办",
      {},
      undefined,
      caps,
    );

    assert.equal(decision.owner.id, "agent:feishu");
    assert.equal(decision.method, "llm");
    const feishuEntry = capturedPayload.agents.find((a) => a.id === "agent:feishu");
    assert.equal(feishuEntry.skills[0].name, "feishu-liaison");
    assert.equal(feishuEntry.connectors[0].platform, "feishu");
    assert.equal(feishuEntry.runtime.status, "ok");
  });
});
