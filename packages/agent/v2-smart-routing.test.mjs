import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { selectBestOwnerLocally, selectTaskOwnerWithModel } from "./task-router.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("fresh workspace starts clean with only customizable general starter agent and zero hardcoded roles", () => {
  const dataDir = makeTempDir("keyline-clean-starter-");
  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const agents = store.workspace.listAgents(false);
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, "agent:general");
    assert.equal(agents[0].slug, "general");
    assert.equal(agents[0].name, "通用助手");
    assert.equal(agents.some((a) => a.id === "agent:coordinator"), false);

    // Auto-routed task on a clean workspace cleanly assigns the starter agent
    const matter = engine.handle("matter_create", {
      requestId: "req:clean-starter-matter",
      title: "梳理新项目架构",
      text: "帮我整理一下新项目的核心模块划分",
    });
    assert.equal(matter.ownerAgentId, "agent:general");
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("smart task router automatically picks best specialty owner and respects explicit mentions or custom user bots", () => {
  const dataDir = makeTempDir("keyline-smart-router-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    // Add a custom user-defined bot with a domain-specific specialty
    const legalBot = store.workspace.upsertAgent({
      slug: "legal",
      name: "合同法务",
      roleTitle: "法务与合规审核",
      description: "专注审查商业合同条款、保密协议 NDA 与知识产权风险。",
      systemPrompt: "你是用户的合同法务助手，负责审核合同条款、违约责任与合规风险。",
    });

    // 1. Coding bug task without ownerAgentId -> routes to @coder
    const codeMatter = engine.handle("matter_create", {
      requestId: "req:auto-code",
      title: "排查 TypeScript 构建报错",
      text: "帮我修复 src/app.ts 里的 TypeError 异常并补充单元测试",
    });
    assert.equal(codeMatter.ownerAgentId, "agent:coder");
    assert.match(codeMatter.bossSummary, /自动指派/);

    // 2. Presentation deck task without ownerAgentId -> routes to @ppt
    const pptMatter = engine.handle("matter_create", {
      requestId: "req:auto-ppt",
      title: "整理季度汇报 PPT 大纲",
      text: "根据产品数据输出 10 页高管演示文稿 slides 大纲和视觉排版建议",
    });
    assert.equal(pptMatter.ownerAgentId, "agent:ppt");

    // 3. Video script task without ownerAgentId -> routes to @video
    const videoMatter = engine.handle("matter_create", {
      requestId: "req:auto-video",
      title: "制作产品宣传视频分镜脚本",
      text: "为新版本写 60 秒口播脚本与镜头分镜，导出字幕文案",
    });
    assert.equal(videoMatter.ownerAgentId, "agent:video");

    // 4. Custom user bot task without ownerAgentId -> routes to custom @legal bot!
    const legalMatter = engine.handle("matter_create", {
      requestId: "req:auto-legal",
      title: "审阅供应商保密协议 NDA",
      text: "检查这份商业合同条款里的违约责任与知识产权归属风险",
    });
    assert.equal(legalMatter.ownerAgentId, legalBot.id);

    // 5. Explicit @slug mention inside text routes directly to mentioned bot
    const mentionMatter = engine.handle("matter_create", {
      requestId: "req:auto-mention",
      title: "复核这份代码改动",
      text: "请 @reviewer 帮我看一下今天的修改有没有边界问题",
    });
    assert.equal(mentionMatter.ownerAgentId, "agent:reviewer");

    // 6. Explicit ownerAgentId overrides automatic routing deterministically
    const explicitMatter = engine.handle("matter_create", {
      requestId: "req:explicit-owner",
      title: "排查 TypeScript 报错",
      text: "虽然是代码问题，但我想先让合同法务看下开源协议风险",
      ownerAgentId: legalBot.id,
    });
    assert.equal(explicitMatter.ownerAgentId, legalBot.id);
    assert.match(explicitMatter.bossSummary, /合同法务/);
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("selectTaskOwnerWithModel uses LLM decision when valid and falls back cleanly on invalid output or failure", async () => {
  const dataDir = makeTempDir("keyline-llm-router-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  try {
    const opsBot = store.workspace.upsertAgent({
      slug: "ops",
      name: "运维小助手",
      description: "处理服务器部署、Docker、监控告警与日志分析。",
    });
    const agents = store.workspace.listAgents(false);

    // Mock API returning valid JSON choosing custom opsBot + coder collaborator
    const fakeApiValid = {
      model: { contextWindow: 128_000, maxTokens: 4096 },
      apiKey: "test-key",
      transport: fetch,
      models: {
        completeSimple: async () => ({
          stopReason: "stop",
          content: [{
            type: "text",
            text: JSON.stringify({
              ownerAgentId: opsBot.id,
              collaboratorIds: ["agent:coder"],
              reason: "涉及容器部署与日志排查，由运维小助手牵头最合适",
            }),
          }],
        }),
      },
    };
    const llmDecision = await selectTaskOwnerWithModel(
      fakeApiValid,
      agents,
      "线上容器内存飙升排查",
      "定位生产环境容器 OOM 原因并修复",
    );
    assert.equal(llmDecision.method, "llm");
    assert.equal(llmDecision.owner.id, opsBot.id);
    assert.deepEqual(llmDecision.collaboratorIds, ["agent:coder"]);
    assert.match(llmDecision.reason, /运维小助手/);

    // Mock API failing -> gracefully falls back to local heuristic router
    const fakeApiBroken = {
      model: { contextWindow: 128_000, maxTokens: 4096 },
      apiKey: "test-key",
      transport: fetch,
      models: {
        completeSimple: async () => { throw new Error("network timeout"); },
      },
    };
    const fallbackDecision = await selectTaskOwnerWithModel(
      fakeApiBroken,
      agents,
      "排查 Docker 部署与监控告警",
      "服务器容器日志报错需要处理",
    );
    assert.equal(fallbackDecision.method, "heuristic");
    assert.equal(fallbackDecision.owner.id, opsBot.id);

    // Local selector handles sole-agent roster cleanly
    const sole = selectBestOwnerLocally([opsBot], "任意任务", "随便帮我做件事");
    assert.equal(sole.method, "sole");
    assert.equal(sole.owner.id, opsBot.id);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("archiving coordinator removes it from active roster and cleanly rebinds default channel to a remaining bot", () => {
  const dataDir = makeTempDir("keyline-archive-coord-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    // Archive built-in agent:coordinator (user doesn't want hardcoded "项目总控")
    const archived = engine.handle("agent_archive", { id: "agent:coordinator", archived: true });
    assert.equal(archived.archived, true);

    const active = store.workspace.listAgents(false);
    assert.equal(active.some((a) => a.id === "agent:coordinator"), false);

    // Default channel must no longer point to the archived coordinator
    const secChannel = store.workspace.getChannel("channel:secretary");
    assert.notEqual(secChannel.primaryAgentId, "agent:coordinator");
    assert.ok(active.some((a) => a.id === secChannel.primaryAgentId));

    // Creating an auto-routed task still succeeds seamlessly without coordinator
    const matter = engine.handle("matter_create", {
      requestId: "req:after-archive",
      title: "修复登录接口报错",
      text: "帮我排查登录 API 返回 500 的 TypeError 报错",
    });
    assert.equal(matter.ownerAgentId, "agent:coder");
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("agents can be created without explicit slug and mentioned via Chinese name or pinyin", () => {
  const dataDir = makeTempDir("keyline-pinyin-mention-");
  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = store.workspace.upsertOrganization({ name: "个人工作室", activate: true });
    const chief = store.workspace.upsertAgent({
      orgId: org.id,
      name: "幕僚长",
      description: "统筹组织目标与复杂事项推进",
    });
    const steward = store.workspace.upsertAgent({
      orgId: org.id,
      name: "大管家",
      description: "日常事务安排与资料整理",
    });
    const steward2 = store.workspace.upsertAgent({
      orgId: org.id,
      name: "大管家",
      description: "第二位管家",
    });

    assert.equal(chief.slug, "muliaozhang");
    assert.equal(steward.slug, "daguanjia");
    assert.equal(steward2.slug, "daguanjia-2");

    // Resolve by Chinese name, full pinyin, and pinyin initials
    assert.equal(store.workspace.findAgentByMention("幕僚长", org.id)?.id, chief.id);
    assert.equal(store.workspace.findAgentByMention("muliaozhang", org.id)?.id, chief.id);
    assert.equal(store.workspace.findAgentByMention("mlz", org.id)?.id, chief.id);
    assert.equal(store.workspace.findAgentByMention("大管家", org.id)?.id, steward.id);
    assert.equal(store.workspace.findAgentByMention("daguanjia", org.id)?.id, steward.id);
    assert.equal(store.workspace.findAgentByMention("dgj", org.id)?.id, steward.id);

    // Task routing respects @name and @pinyin mentions
    const byName = engine.handle("matter_create", {
      orgId: org.id,
      requestId: "req:mention-zh",
      title: "季度规划",
      text: "请 @幕僚长 统筹下季度路线图",
    });
    assert.equal(byName.ownerAgentId, chief.id);

    const byPinyin = engine.handle("matter_create", {
      orgId: org.id,
      requestId: "req:mention-py",
      title: "整理周报",
      text: "让 @dgj 帮我汇总一下本周进展",
    });
    assert.equal(byPinyin.ownerAgentId, steward.id);
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
