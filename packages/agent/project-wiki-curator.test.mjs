import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentEngine } from "./engine.ts";
import {
  appendUniqueMarkdownBullets,
  applyProjectWikiCuratorOperations,
  computeWikiCurationDelayMs,
  curateProjectWikiWithCompleter,
  evaluateProjectWikiSignal,
  isCuratorArchivableArtifact,
  normalizeCuratorAssetTargetPath,
  normalizeCuratorTargetPath,
  parseProjectWikiCurationOutput,
  upsertMarkdownSection,
} from "./project-wiki-curator.ts";
import { readProjectWikiFile } from "./project-wiki.ts";
import { AgentStore } from "./store.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2_000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

test("evaluateProjectWikiSignal filters trivial chatter at 0 tokens and prioritizes substantive mid-task milestones", () => {
  // Trivial conversational replies -> 0 tokens
  assert.equal(
    evaluateProjectWikiSignal({
      kind: "turn_delivered",
      projectId: "proj-1",
      text: "好的，已收到！马上帮你看看。",
    }).eligible,
    false,
  );

  // Short reply padded only with an A2UI card fence must NOT fool length checks
  assert.equal(
    evaluateProjectWikiSignal({
      kind: "turn_delivered",
      projectId: "proj-1",
      text: `已完成确认。\n\n\`\`\`a2ui\n${JSON.stringify({
        type: "Card",
        title: "状态确认",
        description: "x".repeat(400),
        actions: [{ label: "下一步", variant: "filled", prompt: "继续" }],
      })}\n\`\`\``,
    }).eligible,
    false,
  );

  // Project bootstrap task itself writes AGENTS.md + initial Wiki directly -> skip
  assert.equal(
    evaluateProjectWikiSignal({
      kind: "turn_delivered",
      projectId: "proj-1",
      taskTitle: "初始化项目「Keyline」：梳理内容、撰写 AGENTS.md 并推荐参与伙伴",
      text: "已完成巡检并写入 AGENTS.md 与 wiki/overview.md。".repeat(20),
    }).eligible,
    false,
  );

  // Agent already wrote Wiki during this turn -> skip duplicate auto-curation
  assert.equal(
    evaluateProjectWikiSignal({
      kind: "turn_delivered",
      projectId: "proj-1",
      agentAlreadyWroteWiki: true,
      text: "# 架构决策\n\n本次完成了数据库迁移方案与端口约定。".repeat(15),
    }).eligible,
    false,
  );

  // Mechanical approval (secret input / capability grant) -> skip
  assert.equal(
    evaluateProjectWikiSignal({
      kind: "decision_resolved",
      projectId: "proj-1",
      approvalActionKind: "secret_input",
      approvalStatus: "approved",
      approvalTitle: "录入 GitHub Token",
    }).eligible,
    false,
  );

  // Owner escalation decision -> high priority!
  const decisionEval = evaluateProjectWikiSignal({
    kind: "decision_resolved",
    projectId: "proj-1",
    approvalActionKind: "owner_escalation",
    approvalStatus: "approved",
    approvalTitle: "选择同步存储引擎",
    approvalChoice: "采用本地 SQLite + iCloud ZIP 增量同步",
  });
  assert.equal(decisionEval.eligible, true);
  assert.equal(decisionEval.priority, "high");

  // Substantive spec doc written mid-task -> high priority!
  const docEval = evaluateProjectWikiSignal({
    kind: "doc_written",
    projectId: "proj-1",
    docKind: "spec",
    docTitle: "鉴权架构方案",
    text: "# 鉴权架构方案\n\n- 回调端口固定使用 `127.0.0.1:41820`\n- Token 通过系统 Keychain 加密存储，禁止写入明文配置文件\n- 所有跨窗口 RPC 必须经由 `packages/agent/engine.ts` 白名单校验，避免绕过权限门控。\n".repeat(2),
  });
  assert.equal(docEval.eligible, true);
  assert.equal(docEval.priority, "high");

  // Approved doc -> always high priority
  const approvedDocEval = evaluateProjectWikiSignal({
    kind: "doc_approved",
    projectId: "proj-1",
    docKind: "plan",
    docStatus: "approved",
    text: "简短计划",
  });
  assert.equal(approvedDocEval.eligible, true);
  assert.equal(approvedDocEval.priority, "high");
});

test("computeWikiCurationDelayMs combines debounce with per-project cooldown", () => {
  const now = 100_000;
  // Cold project (no previous run): uses fast debounce
  assert.equal(
    computeWikiCurationDelayMs({ priority: "high", hasCloseOrApproval: false, now }),
    12_000,
  );
  assert.equal(
    computeWikiCurationDelayMs({ priority: "normal", hasCloseOrApproval: true, now }),
    4_000,
  );
  assert.equal(
    computeWikiCurationDelayMs({ priority: "low", hasCloseOrApproval: false, now }),
    45_000,
  );
  // Warm project right after curation (10s ago, cooldown 90s): waits remaining 80s
  assert.equal(
    computeWikiCurationDelayMs({
      priority: "high",
      hasCloseOrApproval: true,
      lastCuratedAt: now - 10_000,
      now,
    }),
    80_000,
  );
});

test("parseProjectWikiCurationOutput blocks AGENTS.md, traversal, non-md, and secrets while normalizing wiki/ paths", () => {
  assert.equal(normalizeCuratorTargetPath("AGENTS.md", "wiki"), null);
  assert.equal(normalizeCuratorTargetPath("../escape.md", "wiki"), null);
  assert.equal(normalizeCuratorTargetPath("wiki/script.sh", "wiki"), null);
  assert.equal(normalizeCuratorTargetPath("decisions", "wiki"), "wiki/decisions.md");
  assert.equal(normalizeCuratorTargetPath("wiki/architecture.md", "wiki"), "wiki/architecture.md");

  const parsed = parseProjectWikiCurationOutput(
    `\`\`\`json
{
  "skip": false,
  "reason": "记录架构约定",
  "operations": [
    {
      "op": "upsert_section",
      "relativePath": "AGENTS.md",
      "sectionHeading": "不应该覆盖",
      "content": "hack"
    },
    {
      "op": "upsert_section",
      "relativePath": "decisions.md",
      "sectionHeading": "泄露凭据",
      "content": "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop"
    },
    {
      "op": "upsert_section",
      "relativePath": "architecture.md",
      "pageTitle": "架构说明",
      "sectionHeading": "模块边界",
      "content": "- 后端核心位于 \`packages/agent/engine.ts\`"
    },
    {
      "op": "append_bullets",
      "relativePath": "wiki/runbook.md",
      "sectionHeading": "排查要点",
      "bullets": ["- 本地构建前先跑 typecheck", "sk-1234567890abcdefghijklmnopqrst"]
    }
  ]
}
\`\`\``,
    "wiki",
  );
  assert.ok(parsed);
  assert.equal(parsed.skip, false);
  assert.equal(parsed.operations.length, 2);
  assert.equal(parsed.operations[0].relativePath, "wiki/architecture.md");
  assert.equal(parsed.operations[1].relativePath, "wiki/runbook.md");
  assert.deepEqual(parsed.operations[1].bullets, ["本地构建前先跑 typecheck"]);
});

test("upsertMarkdownSection & appendUniqueMarkdownBullets preserve user sections, respect code fences, and deduplicate", () => {
  const userDoc = [
    "---",
    'title: "架构与技术栈"',
    "updated: 2026-12-01",
    "---",
    "",
    "# 架构与技术栈",
    "",
    "## 手写核心规范",
    "- 这一节是老板手写的，绝不能丢。",
    "",
    "```markdown",
    "## 代码块里的伪标题",
    "不应被当成 H2 小节",
    "```",
    "",
    "## 同步机制",
    "- 旧版使用轮询。",
    "",
  ].join("\n");

  // Update matching section in place (stripping duplicate heading in content)
  const updated = upsertMarkdownSection(userDoc, {
    pageTitle: "架构与技术栈",
    sectionHeading: "同步机制",
    content: "## 同步机制\n\n- 新版采用事件驱动防抖队列 + 90s 冷却节流。",
    dateStamp: "2026-12-15",
  });
  assert.equal(updated.changed, true);
  assert.match(updated.content, /updated: 2026-12-15/);
  assert.match(updated.content, /这一节是老板手写的，绝不能丢/);
  assert.match(updated.content, /## 代码块里的伪标题/);
  assert.match(updated.content, /事件驱动防抖队列/);
  assert.doesNotMatch(updated.content, /旧版使用轮询/);

  // Re-applying identical content is a clean no-op
  const idempotent = upsertMarkdownSection(updated.content, {
    pageTitle: "架构与技术栈",
    sectionHeading: "同步机制",
    content: "- 新版采用事件驱动防抖队列 + 90s 冷却节流。",
    dateStamp: "2026-12-15",
  });
  assert.equal(idempotent.changed, false);

  // Append bullets deduplicates exact & near-duplicate bullets
  const bullets1 = appendUniqueMarkdownBullets(updated.content, {
    pageTitle: "架构与技术栈",
    sectionHeading: "常见踩坑",
    bullets: [
      "macOS 沙盒下不要写死临时目录路径",
      "SQLite FTS 索引更新后需同步调用 syncProjectWikiFts",
    ],
    dateStamp: "2026-12-15",
  });
  assert.equal(bullets1.changed, true);
  assert.equal(bullets1.addedCount, 2);

  const bullets2 = appendUniqueMarkdownBullets(bullets1.content, {
    pageTitle: "架构与技术栈",
    sectionHeading: "常见踩坑",
    bullets: [
      "macOS 沙盒下不要写死临时目录路径",
      "新增一条全新排查经验：检查 orgWorkspaceRoot 与 dataDir 区分",
    ],
    dateStamp: "2026-12-15",
  });
  assert.equal(bullets2.changed, true);
  assert.equal(bullets2.addedCount, 1);
  assert.equal(
    (bullets2.content.match(/macOS 沙盒下不要写死临时目录路径/g) ?? []).length,
    1,
  );
});

test("curateProjectWikiWithCompleter skips LLM call when evidence fingerprint is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-wiki-cur-fp-"));
  const store = new AgentStore(dir);
  try {
    const org = store.workspace.upsertOrganization({ name: "Core Org", activate: true });
    const project = store.workspace.upsertProject({ orgId: org.id, name: "Keyline" });
    const orgWorkspaceDir = store.orgWorkspaceRoot(project.orgId);

    let llmCalls = 0;
    const completer = async () => {
      llmCalls += 1;
      return JSON.stringify({ skip: true, reason: "暂无需要沉淀的新知识", operations: [] });
    };

    const evidence = [{
      kind: "turn",
      matterId: "task-1",
      matterTitle: "排查端口冲突",
      at: Date.now(),
      headline: "首轮交付",
      body: "排查了本地端口占用问题并重启进程。",
    }];

    const first = await curateProjectWikiWithCompleter(completer, {
      orgWorkspaceDir,
      project,
      evidence,
    });
    assert.equal(first.ok, true);
    assert.equal(first.skipped, true);
    assert.equal(llmCalls, 1);
    assert.ok(first.evidenceHash);

    // Passing same evidence + previousEvidenceHash returns immediately with 0 LLM calls
    const second = await curateProjectWikiWithCompleter(completer, {
      orgWorkspaceDir,
      project,
      evidence,
      previousEvidenceHash: first.evidenceHash,
    });
    assert.equal(second.ok, true);
    assert.equal(second.skipped, true);
    assert.equal(second.reason, "evidence_fingerprint_unchanged");
    assert.equal(llmCalls, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentEngine auto-curates Project Wiki near-real-time mid-task, coalesces bursts, enforces cooldown, and skips redundant close sweeps", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-wiki-engine-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});

  try {
    const org = store.workspace.upsertOrganization({ name: "Keyline Lab", activate: true });
    store.workspace.upsertProvider({
      id: "rt:gemini",
      name: "Gemini CLI",
      kind: "cli_process",
      preset: "gemini",
      command: "gemini",
      config: { model: "gemini-2.5-flash" },
      available: true,
    });
    store.workspace.upsertAgent({
      id: "agent:lead",
      slug: "lead",
      name: "技术负责人",
      runtimeProviderId: "rt:gemini",
      orgId: org.id,
      isSecretary: true,
    });

    const project = engine.handle("project_upsert", {
      orgId: org.id,
      name: "Keyline Core",
      description: "桌面工作台本体",
    });

    engine.wikiCurationTiming = {
      debounceHighMs: 40,
      debounceCloseMs: 20,
      debounceLowMs: 80,
      cooldownMs: 220,
      maxBatchWaitMs: 90,
    };

    const completerPrompts = [];
    let nextResponse = () => JSON.stringify({
      skip: false,
      reason: "沉淀架构方案与决策",
      operations: [
        {
          op: "upsert_section",
          relativePath: "wiki/architecture.md",
          pageTitle: "Keyline Core · 架构与技术栈",
          sectionHeading: "资料库后台增量维护",
          content: "- 采用 0-Token 信号预筛 + 按项目防抖合并 + 冷却节流。\n- 来源：[重构资料库落库链路](keyline://task/matter-1)",
        },
        {
          op: "upsert_section",
          relativePath: "wiki/decisions.md",
          pageTitle: "Keyline Core · 关键决策记录",
          sectionHeading: "落库时机选择",
          content: "- **决策**：在任务推进过程中（文档写入/批复、拍板、子步骤与轮次完成）近实时静默维护。\n- **原因**：避免任务尚未结案时知识长期缺失，同时通过合并防抖与冷却控制 Token 开销。",
        },
      ],
    });
    engine.completeQuickExternalText = async (_sys, usr) => {
      completerPrompts.push(usr);
      return nextResponse(usr);
    };

    // Create a running Matter in the project (NOT delivered or closed yet!)
    const matter = store.createBackgroundTask({
      orgId: org.id,
      projectId: project.id,
      requestId: "req-wiki-live-1",
      title: "重构资料库落库链路",
      text: "让项目资料库在任务推进过程中实时增量沉淀高价值信息，并防止过度消耗资源。",
      channelId: "channel:general",
      assigneeAgentId: "agent:lead",
      ownerAgentId: "agent:lead",
      taskKind: "matter",
      matterPhase: "running",
    });
    store.updateMatterMeta(matter.id, { status: "running" });

    // Fire 3 rapid mid-task events in a burst while Matter is STILL RUNNING:
    // 1) A plan doc written via doc_upsert
    const doc = engine.handle("doc_upsert", {
      channelId: "channel:general",
      rootTaskId: matter.id,
      docKey: "plan",
      title: "项目资料库增量维护方案",
      kind: "plan",
      content: [
        "# 项目资料库增量维护方案",
        "",
        "## 核心目标",
        "- 在任务推进过程中实时识别文档写入、老板拍板、子步骤完成与轮次交付。",
        "- 通过 0-Token 信号预筛、按项目防抖合并、内容指纹去重与冷却窗口避免资源浪费。",
        "- 所有增量修改通过结构化小节合并（`upsert_section` / `append_bullets`）安全落盘，绝不覆盖手写内容或 `AGENTS.md`。",
      ].join("\n"),
      authorType: "agent",
    });

    // 2) An owner decision resolved mid-task
    const approval = store.workspace.createApproval({
      channelId: "channel:general",
      taskId: matter.id,
      rootTaskId: matter.id,
      agentId: "agent:lead",
      actionKind: "owner_escalation",
      title: "资料库自动维护触发时机",
      summary: "选择任务结案时触发还是推进中近实时增量触发",
      options: [
        { id: "realtime", label: "推进中近实时增量维护", recommended: true },
        { id: "on_close", label: "仅任务结案时触发" },
      ],
      detail: { rootTaskId: matter.id },
    });
    engine.orchestrator.resolveApproval(approval.id, "approved", "注意用防抖和冷却控制消耗", "realtime", "desktop");

    // 3) Agent writes a companion spec document right after (burst of 3 signals must coalesce into 1 LLM call)
    engine.handle("doc_upsert", {
      channelId: "channel:general",
      rootTaskId: matter.id,
      docKey: "spec.md",
      title: "资料库防抖与冷却参数规范",
      kind: "spec",
      content: "# 资料库防抖与冷却参数规范\n\n- 推进中近实时防抖 40ms，冷却 220ms，合并批处理避免重复调用。",
      summary: "补充防抖冷却规范",
      authorType: "agent",
    });

    // Wait for debounced coalesced curation to complete (Matter is STILL running!)
    const ranFirst = await waitFor(() => completerPrompts.length >= 1, 1_500);
    assert.equal(ranFirst, true, "Expected mid-task events to trigger Wiki curation before task completion");
    await sleep(60);

    // Burst of 3 signals MUST have coalesced into exactly 1 single LLM call!
    assert.equal(completerPrompts.length, 1, "Rapid mid-task burst must coalesce into 1 LLM call");
    assert.match(completerPrompts[0], /项目资料库增量维护方案/);
    assert.match(completerPrompts[0], /资料库自动维护触发时机/);

    // Verify files landed in the real orgWorkspaceRoot Wiki directory & AGENTS.md was indexed!
    const archDoc = readProjectWikiFile(store.orgWorkspaceRoot(project.orgId), project, "wiki", "wiki/architecture.md");
    assert.match(archDoc.content, /0-Token 信号预筛/);
    const decDoc = readProjectWikiFile(store.orgWorkspaceRoot(project.orgId), project, "wiki", "wiki/decisions.md");
    assert.match(decDoc.content, /近实时静默维护/);
    const agentsDoc = readProjectWikiFile(store.orgWorkspaceRoot(project.orgId), project, "wiki", "AGENTS.md");
    assert.match(agentsDoc.content, /\[\[wiki\/architecture\.md\|/);
    assert.match(agentsDoc.content, /\[\[wiki\/decisions\.md\|/);

    // Verify FTS search immediately indexes the auto-curated Wiki files
    const searchHits = store.workspaceFulltextSearch("冷却节流", org.id, 8);
    assert.ok(searchHits.wiki.some((h) => h.relativePath === "wiki/architecture.md"));

    // Verify project runtime metadata bumped wikiRevision for live UI refresh
    const listedProjects = engine.handle("projects_list", { orgId: org.id });
    const refreshedProject = listedProjects.find((p) => p.id === project.id);
    assert.ok(refreshedProject?.wikiRevision && refreshedProject.wikiRevision > 0);

    // Queue a new revision while the project is still cooling down, regardless
    // of how long the preceding I/O checks took on this runner.
    const { lastCuratedAt } = engine.readProjectWikiCuratorState(project.id);
    assert.ok(lastCuratedAt > 0);
    const { cooldownMs } = engine.wikiCurationTiming;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: lastCuratedAt });

    nextResponse = () => JSON.stringify({
      skip: false,
      reason: "补充排查要点",
      operations: [
        {
          op: "append_bullets",
          relativePath: "wiki/runbook.md",
          pageTitle: "Keyline Core · 开发与排查手册",
          sectionHeading: "排查要点",
          bullets: ["`extractMatterWikiAdr` 必须使用 `orgWorkspaceRoot` 而非 `dataDir`。"],
        },
      ],
    });
    engine.handle("doc_upsert", {
      id: doc.id,
      baseRevision: doc.currentRevision,
      channelId: "channel:general",
      rootTaskId: matter.id,
      docKey: doc.docKey,
      title: doc.title,
      kind: "spec",
      content: `${doc.content}\n\n## 补充排查\n- 修复 \`extractMatterWikiAdr\` 路径 bug，确保统一落入 \`orgWorkspaceRoot\` 并刷新 FTS 索引。`,
      authorType: "agent",
    });
    t.mock.timers.tick(cooldownMs - 1);
    assert.equal(completerPrompts.length, 1, "Must respect per-project cooldown and not immediately re-invoke LLM");

    // Once cooldown elapses, the queued update flushes automatically
    t.mock.timers.tick(1);
    assert.equal(completerPrompts.length, 2, "Queued update during cooldown should flush once cooldown expires");
    t.mock.timers.reset();
    await sleep(50);
    assert.equal(completerPrompts.length, 2);
    const runbookDoc = readProjectWikiFile(store.orgWorkspaceRoot(project.orgId), project, "wiki", "wiki/runbook.md");
    assert.match(runbookDoc.content, /orgWorkspaceRoot/);

    // Closing the matter with NO unseen changes must spend 0 LLM calls!
    await sleep(250);
    engine.handle("matter_set_disposition", { taskId: matter.id, disposition: "closed" });
    await sleep(120);
    assert.equal(completerPrompts.length, 2, "Closing matter with no unseen delta must trigger 0 extra LLM calls");

    // Turning off autoCurateProjectWiki stops subsequent automatic curation
    engine.handle("system_assistant_settings_update", { autoCurateProjectWiki: false });
    await sleep(240);
    engine.handle("doc_upsert", {
      channelId: "channel:general",
      rootTaskId: matter.id,
      docKey: "after-disable",
      title: "禁用后的文档",
      kind: "spec",
      content: "# 禁用后的架构文档\n\n".concat("这是一段很长的架构说明内容，包含接口约定与数据流细节。".repeat(12)),
      authorType: "agent",
    });
    await sleep(120);
    assert.equal(completerPrompts.length, 2, "Disabling autoCurateProjectWiki must prevent LLM calls");
  } finally {
    t.mock.timers.reset();
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Subtask completion triggers mid-task Wiki curation before matter completion, and agent self-write suppresses duplicate curation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-wiki-subtask-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});

  try {
    const org = store.workspace.upsertOrganization({ name: "Subtask Org", activate: true });
    store.workspace.upsertProvider({
      id: "rt:gemini",
      name: "Gemini CLI",
      kind: "cli_process",
      preset: "gemini",
      command: "gemini",
      config: { model: "gemini-2.5-flash" },
      available: true,
    });
    store.workspace.upsertAgent({
      id: "agent:lead",
      slug: "lead",
      name: "架构师",
      runtimeProviderId: "rt:gemini",
      orgId: org.id,
      isSecretary: true,
    });
    const project = engine.handle("project_upsert", {
      orgId: org.id,
      name: "Payments",
    });
    engine.wikiCurationTiming = {
      debounceHighMs: 25,
      debounceCloseMs: 15,
      debounceLowMs: 50,
      cooldownMs: 80,
      maxBatchWaitMs: 60,
    };

    const calls = [];
    engine.completeQuickExternalText = async (_sys, usr) => {
      calls.push(usr);
      return JSON.stringify({
        skip: false,
        reason: "记录子任务调研出的支付回调幂等规则",
        operations: [
          {
            op: "upsert_section",
            relativePath: "wiki/architecture.md",
            pageTitle: "Payments · 架构与技术栈",
            sectionHeading: "支付回调幂等约定",
            content: "- 所有 Webhook 回调必须按 `provider_event_id` 做数据库唯一约束去重。",
          },
        ],
      });
    };

    const matter = store.createBackgroundTask({
      orgId: org.id,
      projectId: project.id,
      requestId: "req-sub-root",
      title: "接入新版支付网关",
      text: "拆分子步骤完成回调设计与前端联调",
      channelId: "channel:general",
      assigneeAgentId: "agent:lead",
      ownerAgentId: "agent:lead",
      taskKind: "matter",
      matterPhase: "running",
    });
    const sub1 = store.createBackgroundTask({
      orgId: org.id,
      projectId: project.id,
      requestId: "req-sub-1",
      title: "调研回调幂等策略",
      text: "梳理 Webhook 回调防重放与幂等机制",
      channelId: "channel:general",
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      assigneeAgentId: "agent:lead",
      taskKind: "subtask",
    });
    const sub2 = store.createBackgroundTask({
      orgId: org.id,
      projectId: project.id,
      requestId: "req-sub-2",
      title: "前端收银台联调",
      text: "联调前端支付状态轮询",
      channelId: "channel:general",
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      assigneeAgentId: "agent:lead",
      taskKind: "subtask",
    });
    // createBackgroundTask always enqueues. Keep these fixtures running so the
    // scheduler woken by sub1 cannot launch an external CLI during this test.
    store.updateMatterMeta(matter.id, { status: "running" });
    store.updateMatterMeta(sub2.id, { status: "running" });

    const sub1Result = [
      "# 支付回调幂等策略结论",
      "",
      "- 所有第三方支付 Webhook 回调必须通过 `provider_event_id` 唯一索引做幂等保护。",
      "- 签名验证失败必须直接返回 HTTP 401 且不写入业务订单状态表。",
      "- 入口路径位于 `packages/payments/webhook-handler.ts`，重试队列默认退避 5 次。",
    ].join("\n");
    const now = Date.now();
    store.db.prepare("UPDATE background_tasks SET status = 'completed', finished_at = ?, updated_at = ? WHERE id = ?").run(now, now, sub1.id);
    store.db.prepare(
      "INSERT INTO runs (id, request_id, user_id, assistant_id, status, background_task_id, created_at, updated_at) VALUES ('run-sub1', 'req-run-sub1', 'u-sub1', 'a-sub1', 'completed', ?, ?, ?)",
    ).run(sub1.id, now, now);
    store.db.prepare(
      "INSERT INTO messages (id, run_id, role, text, attachments, created_at) VALUES ('u-sub1', 'run-sub1', 'user', ?, '[]', ?)",
    ).run("梳理 Webhook 回调防重放与幂等机制", now);
    store.db.prepare(
      "INSERT INTO messages (id, run_id, role, text, attachments, created_at) VALUES ('a-sub1', 'run-sub1', 'assistant', ?, '[]', ?)",
    ).run(sub1Result, now);
    store.db.prepare("UPDATE background_tasks SET run_id = 'run-sub1' WHERE id = ?").run(sub1.id);

    // Advance the debounce clock and await the full Wiki write before teardown.
    const curate = t.mock.method(engine, "runProjectWikiCuration");
    const { maxBatchWaitMs, cooldownMs } = engine.wikiCurationTiming;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    engine.orchestrator.onTaskRunFinished(sub1.id, "completed", sub1Result);
    t.mock.timers.tick(maxBatchWaitMs);
    assert.equal(curate.mock.callCount(), 1, "Subtask completion must curate Wiki mid-task while sibling subtask is still running");
    await curate.mock.calls[0].result;
    assert.equal(calls.length, 1);
    assert.equal(store.background.task(sub2.id).status, "running");
    const archDoc = readProjectWikiFile(store.orgWorkspaceRoot(project.orgId), project, "wiki", "wiki/architecture.md");
    assert.match(archDoc.content, /provider_event_id/);

    // Now test agent self-write suppression: if agent wrote Wiki directly during a turn, delivery does not re-invoke LLM
    t.mock.timers.tick(cooldownMs);
    const matter2 = store.createBackgroundTask({
      orgId: org.id,
      projectId: project.id,
      requestId: "req-self-write",
      title: "伙伴自己更新了资料库",
      text: "整理部署手册并更新 Wiki",
      channelId: "channel:general",
      assigneeAgentId: "agent:lead",
      ownerAgentId: "agent:lead",
      taskKind: "matter",
      matterPhase: "completed",
    });
    const t2 = Date.now();
    store.db.prepare(
      "INSERT INTO runs (id, request_id, user_id, assistant_id, status, background_task_id, created_at, updated_at) VALUES ('run-m2', 'req-run-m2', 'u-m2', 'a-m2', 'completed', ?, ?, ?)",
    ).run(matter2.id, t2, t2);
    store.db.prepare(
      "INSERT INTO messages (id, run_id, role, text, attachments, created_at) VALUES ('u-m2', 'run-m2', 'user', ?, '[]', ?)",
    ).run("整理部署手册并更新 Wiki", t2);
    store.db.prepare(
      "INSERT INTO messages (id, run_id, role, text, attachments, created_at) VALUES ('a-m2', 'run-m2', 'assistant', ?, '[]', ?)",
    ).run("# 部署手册已更新\n\n- 我已经通过 `project_wiki_write` 更新了 `wiki/runbook.md` 中的构建、签名、发布和回滚步骤。\n".repeat(4), t2);
    store.db.prepare("UPDATE background_tasks SET status = 'completed', run_id = 'run-m2', finished_at = ?, updated_at = ? WHERE id = ?").run(t2, t2, matter2.id);

    engine.recordAgentWikiWrite([matter2.id]);
    engine.scheduleProjectWikiSignalForDeliveredMatter(matter2.id);
    t.mock.timers.tick(maxBatchWaitMs);
    assert.equal(curate.mock.callCount(), 1, "Agent self-write must not schedule another curation");
    assert.equal(calls.length, 1, "Turn where agent already called project_wiki_write must not redundantly invoke curator LLM");
  } finally {
    await engine.close();
    t.mock.timers.reset();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UI surfaces wire autoCurateProjectWiki toggle and live wikiRevision/wikiCurating reactivity", () => {
  const settingsSrc = readFileSync(join(REPO_ROOT, "src/settings/AgentRuntimeSettings.tsx"), "utf8");
  assert.match(settingsSrc, /label=(?:"自动增量维护项目资料库"|\{tr\("自动增量维护项目资料库",)/);
  assert.match(settingsSrc, /autoCurateProjectWiki:\s*(?:e\.target\.)?checked/);

  const wikiViewSrc = readFileSync(join(REPO_ROOT, "src/panels/ProjectWikiView.tsx"), "utf8");
  assert.match(wikiViewSrc, /project\.wikiRevision/);
  assert.match(wikiViewSrc, /project\.wikiCurating/);
});

test("ProjectWikiCurator safely evaluates and archives durable task artifacts while blocking secrets & noise", async () => {
  assert.equal(isCuratorArchivableArtifact({ name: "Mofli-DeveloperID.cer", size: 1566 }), true);
  assert.equal(isCuratorArchivableArtifact({ name: "Mofli.certSigningRequest", size: 1024 }), true);
  assert.equal(isCuratorArchivableArtifact({ name: "architecture-spec.pdf", size: 240_000 }), true);
  assert.equal(isCuratorArchivableArtifact({ name: "signing.p12", size: 4096 }), false);
  assert.equal(isCuratorArchivableArtifact({ name: "prod.env", size: 200 }), false);
  assert.equal(isCuratorArchivableArtifact({ name: "id_rsa", size: 1600 }), false);
  assert.equal(isCuratorArchivableArtifact({ name: "Mofli-v0.3.2.dmg", size: 10_000_000 }), false);
  assert.equal(isCuratorArchivableArtifact({ name: "screenshot-123.png", size: 120_000 }), false);
  assert.equal(isCuratorArchivableArtifact({ name: "huge-export.pdf", size: 30 * 1024 * 1024 }), false);

  assert.equal(normalizeCuratorAssetTargetPath("releases/cert.cer"), "files/releases/cert.cer");
  assert.equal(normalizeCuratorAssetTargetPath("wiki/releases/cert.cer"), "wiki/releases/cert.cer");
  assert.equal(normalizeCuratorAssetTargetPath("AGENTS.md"), null);

  const dir = mkdtempSync(join(tmpdir(), "keyline-wiki-cur-art-"));
  const orgDir = join(dir, "org");
  const blobDir = join(dir, "blobs");
  mkdirSync(orgDir, { recursive: true });
  mkdirSync(blobDir, { recursive: true });

  const cerPath = join(blobDir, "art-cer-1");
  writeFileSync(cerPath, Buffer.from([0x30, 0x82, 0x01, 0x05, 0xaa, 0xbb]));
  const sneakyKeyPath = join(blobDir, "art-key-1");
  writeFileSync(sneakyKeyPath, "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----\n", "utf8");

  const project = {
    id: "proj-mofli",
    orgId: "org-1",
    name: "Mofli Deskpet",
    slug: "mofli-deskpet",
    description: "",
    instructions: "",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  try {
    const sig = evaluateProjectWikiSignal({
      kind: "turn_delivered",
      projectId: project.id,
      text: "已签发证书，见下方文件。",
      hasDurableArtifacts: true,
    });
    assert.equal(sig.eligible, true);

    const sources = new Map([
      ["art-cer-1", { path: cerPath, name: "Mofli-DeveloperID.cer", mimeType: "application/pkix-cert", size: 6 }],
      ["art-key-1", { path: sneakyKeyPath, name: "looks-harmless.txt", mimeType: "text/plain", size: 70 }],
    ]);

    const res = await curateProjectWikiWithCompleter(
      async (_sys, userPrompt) => {
        assert.match(userPrompt, /art-cer-1/);
        return JSON.stringify({
          skip: false,
          reason: "归档签名证书并登记索引",
          operations: [
            {
              op: "archive_artifact",
              artifactId: "art-cer-1",
              relativePath: "files/releases/Mofli-DeveloperID.cer",
            },
            {
              op: "archive_artifact",
              artifactId: "art-key-1",
              relativePath: "files/releases/looks-harmless.txt",
            },
            {
              op: "append_bullets",
              relativePath: "wiki/runbook.md",
              sectionHeading: "签名资料",
              bullets: ["Developer ID 证书已归档：[[files/releases/Mofli-DeveloperID.cer|Mofli-DeveloperID.cer]]"],
            },
          ],
        });
      },
      {
        orgWorkspaceDir: orgDir,
        project,
        evidence: [
          {
            kind: "turn",
            matterId: "m-1",
            matterTitle: "v0.3.2 签名发布",
            at: Date.now(),
            headline: "首轮交付",
            body: "已完成 Developer ID 证书签发与公证，证书有效期至 2028-01-15。",
          },
        ],
        candidateArtifacts: [
          {
            id: "art-cer-1",
            name: "Mofli-DeveloperID.cer",
            mimeType: "application/pkix-cert",
            size: 6,
            matterId: "m-1",
            matterTitle: "v0.3.2 签名发布",
            at: Date.now(),
          },
          {
            id: "art-key-1",
            name: "looks-harmless.txt",
            mimeType: "text/plain",
            size: 70,
            matterId: "m-1",
            matterTitle: "v0.3.2 签名发布",
            at: Date.now(),
          },
        ],
        resolveArtifactSource: (id) => sources.get(id) ?? null,
        dateStamp: "2026-12-16",
      },
    );

    assert.equal(res.ok, true);
    assert.ok(res.writtenPaths.includes("files/releases/Mofli-DeveloperID.cer"));
    assert.ok(res.writtenPaths.includes("wiki/runbook.md"));
    assert.equal(
      res.writtenPaths.includes("files/releases/looks-harmless.txt"),
      false,
      "File containing PRIVATE KEY PEM block must be rejected even if filename looks harmless",
    );
    const archivedAbs = join(orgDir, "projects", "mofli-deskpet", "files", "releases", "Mofli-DeveloperID.cer");
    assert.equal(existsSync(archivedAbs), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
