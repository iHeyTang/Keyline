import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { requiresPartnerAdmin, selectBestOwnerLocally, selectTaskOwnerWithModel } from "./task-router.ts";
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

test("partner creation routes to partnerAdmin and incidental single-word overlaps fall back to secretary", async () => {
  const dataDir = makeTempDir("keyline-partner-admin-routing-");
  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = store.workspace.upsertOrganization({ name: "个人空间", activate: true });
    const chief = store.workspace.upsertAgent({
      orgId: org.id,
      name: "幕僚长",
      roleTitle: "Chief of Staff",
      description: "统筹组织目标、拆解复杂事项与团队协调。",
      systemPrompt: "你是个人空间的幕僚长，负责统筹目标、招募与装配伙伴、推进复杂任务。",
      mcpPolicy: { team: true, partnerAdmin: true },
    });
    store.workspace.setSecretaryAgent(chief.id);

    const motionDirector = store.workspace.upsertAgent({
      orgId: org.id,
      name: "动效导演",
      roleTitle: "视频动效与剪辑",
      description: "用纯代码编写动效、镜头与时间轴，制作竖屏片头与产品宣传动画。",
      systemPrompt: "你是动效导演，擅长用纯代码编写视频动效、镜头节奏与剪辑交付。",
      mcpPolicy: { team: true, partnerAdmin: false },
    });

    assert.equal(
      requiresPartnerAdmin(
        "创建一个新的伙伴",
        "创建一个新的伙伴，它是专门用来review我的代码的，这个专注于对 uxarts/CodeRepo/superun下的代码的review",
      ),
      true,
    );
    assert.equal(requiresPartnerAdmin("修复登录报错", "排查 TypeScript 构建异常"), false);

    // 1. Partner creation task mentioning "代码" must route to partnerAdmin (幕僚长), never 动效导演
    const recruitMatter = engine.handle("matter_create", {
      orgId: org.id,
      requestId: "req:recruit-code-reviewer",
      title: "创建一个新的伙伴，它是专门用来review我的代码的",
      text: "创建一个新的伙伴，它是专门用来review我的代码的，这个专注于对 uxarts/CodeRepo/superun下的代码的review",
    });
    assert.equal(recruitMatter.ownerAgentId, chief.id);
    assert.match(recruitMatter.bossSummary, /权限/);

    // 2. Pure code-review task with NO coding specialist must not misroute to 动效导演 on incidental "代码"
    const codeReviewMatter = engine.handle("matter_create", {
      orgId: org.id,
      requestId: "req:generic-code-review",
      title: "review 我的代码",
      text: "帮我对 uxarts/CodeRepo/superun 下的代码做一次全面 review",
    });
    assert.equal(codeReviewMatter.ownerAgentId, chief.id);

    // 3. Genuine motion-graphics task DOES route to 动效导演
    const motionMatter = engine.handle("matter_create", {
      orgId: org.id,
      requestId: "req:real-motion-video",
      title: "制作 5 秒竖屏片头动效视频",
      text: "设计一段产品宣传动画，规划镜头转场与时间轴动效",
    });
    assert.equal(motionMatter.ownerAgentId, motionDirector.id);

    // 4. LLM router hard guard overrides unprivileged pick on partner-creation tasks
    const agents = store.workspace.listAgents(false, org.id);
    const misroutedLlm = {
      model: { contextWindow: 128_000, maxTokens: 4096 },
      apiKey: "test-key",
      transport: fetch,
      models: {
        completeSimple: async () => ({
          stopReason: "stop",
          content: [{
            type: "text",
            text: JSON.stringify({
              ownerAgentId: motionDirector.id,
              collaboratorIds: [],
              reason: "提到了代码",
            }),
          }],
        }),
      },
    };
    const guarded = await selectTaskOwnerWithModel(
      misroutedLlm,
      agents,
      "创建一个新的伙伴",
      "创建一个新的伙伴，专门用来 review 我的代码",
    );
    assert.equal(guarded.owner.id, chief.id);

    // 5. matter_create persists uploaded attachments cleanly (supports unified task composer)
    const attachedMatter = engine.handle("matter_create", {
      orgId: org.id,
      requestId: "req:matter-with-attachment",
      title: "审查附件里的需求说明",
      text: "请结合附件帮我拆解任务",
      attachments: [{
        name: "spec.txt",
        mimeType: "text/plain",
        base64: Buffer.from("Keyline task attachment spec", "utf8").toString("base64"),
      }],
    });
    assert.equal(attachedMatter.ownerAgentId, chief.id);
    const queued = store.background.queuedTasks(32).find((q) => q.task.id === attachedMatter.task.id);
    assert.ok(queued);
    assert.equal(queued.attachments.length, 1);
    assert.equal(store.artifact(queued.attachments[0]).name, "spec.txt");
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
