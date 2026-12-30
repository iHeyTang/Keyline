import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentEngine } from "./engine.ts";
import {
  buildMatterTitleMessages,
  generateMatterTitleWithCompleter,
  hasSufficientContextForCreationTitle,
  isOpaqueAttachmentName,
  prepareMatterTitlePromptBody,
  sanitizeGeneratedMatterTitle,
} from "./matter-title-generator.ts";
import { AgentStore } from "./store.ts";
import { resolveTaskDestination, taskDispatchRequest } from "../../src/shared/task-dispatch.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function seedAgentAndProvider(store) {
  store.workspace.upsertProvider({
    id: "claude-code",
    name: "Claude Code",
    kind: "cli_process",
    preset: "claude",
    command: "claude",
    config: { model: "haiku" },
    available: true,
  });
  store.workspace.upsertAgent({
    id: "agent:lead",
    slug: "lead",
    name: "研发助手",
    description: "负责排查问题与开发功能",
    systemPrompt: "负责研发工作",
    runtimeProviderId: "claude-code",
    isSecretary: true,
  });
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
}

test("isOpaqueAttachmentName distinguishes generic screenshot/camera filenames from descriptive names", () => {
  assert.equal(isOpaqueAttachmentName("screenshot-1765774800.png"), true);
  assert.equal(isOpaqueAttachmentName("IMG_4821.PNG"), true);
  assert.equal(isOpaqueAttachmentName("image.png"), true);
  assert.equal(isOpaqueAttachmentName("截屏2026-12-15 13.02.11.png"), true);
  assert.equal(isOpaqueAttachmentName("Q3_财报分析.pdf"), false);
  assert.equal(isOpaqueAttachmentName("nginx-502-error.log"), false);
});

test("prepareMatterTitlePromptBody unwraps micro-tool boilerplate cleanly", () => {
  const wrapped = [
    "请严格遵循内置技能 `keyline-micro-tools`（含其 `references/` 规范），帮我制作一个日常通用的 Keyline 本地小工具（`scopeMode: \"global\"`）并直接上架到「工具」工作台。",
    "",
    "【工具需求】",
    "每天自动巡检 GitLab MR 列表并高亮超时未评审的条目",
  ].join("\n");
  const prepared = prepareMatterTitlePromptBody(wrapped);
  assert.match(prepared, /^目标：制作 Keyline 本地小工具/);
  assert.match(prepared, /每天自动巡检 GitLab MR 列表并高亮超时未评审的条目/);
  assert.doesNotMatch(prepared, /keyline-micro-tools/);
});

test("hasSufficientContextForCreationTitle defers blind screenshot-only tasks and allows informative ones", () => {
  assert.equal(
    hasSufficientContextForCreationTitle({
      text: "请处理这张截图并交付完整结论。",
      attachmentNames: ["screenshot-1765774800.png"],
    }),
    false,
  );
  assert.equal(
    hasSufficientContextForCreationTitle({
      text: "帮我分析一下这张图",
      attachmentNames: ["IMG_0012.JPG"],
    }),
    false,
  );
  assert.equal(
    hasSufficientContextForCreationTitle({
      text: "帮我总结一下",
      attachmentNames: ["2026Q4_产品路线图.pdf"],
    }),
    true,
  );
  assert.equal(
    hasSufficientContextForCreationTitle({
      text: "帮我排查线上接口 502 报错原因，怀疑是 nginx keepalive 超时",
    }),
    true,
  );
});

test("sanitizeGeneratedMatterTitle strips formatting, prefixes, think blocks, and rejects junk outputs", () => {
  assert.equal(sanitizeGeneratedMatterTitle("标题：「排查线上 502 报错原因。」"), "排查线上 502 报错原因");
  assert.equal(sanitizeGeneratedMatterTitle("<think>思考一下</think>\n**优化任务列表自动标题生成**！"), "优化任务列表自动标题生成");
  assert.equal(sanitizeGeneratedMatterTitle("```json\n{\"title\": \"Refactor Auth Middleware.\"}\n```"), "Refactor Auth Middleware");
  assert.equal(sanitizeGeneratedMatterTitle("Task Title: \"Fix Redis connection pool leak\""), "Fix Redis connection pool leak");
  assert.equal(sanitizeGeneratedMatterTitle("SKIP"), null);
  assert.equal(sanitizeGeneratedMatterTitle("新任务"), null);
  assert.equal(sanitizeGeneratedMatterTitle("抱歉，无法根据空内容生成标题。"), null);
  assert.equal(sanitizeGeneratedMatterTitle("a"), null);

  const longEn = sanitizeGeneratedMatterTitle("Investigate and fix intermittent PostgreSQL connection pool exhaustion in production worker cluster");
  assert.ok(longEn && longEn.length <= 60, `Expected bounded English title, got: ${longEn}`);
  assert.ok(!longEn.endsWith(" "));
});

test("generateMatterTitleWithCompleter builds full context and parses clean title", async () => {
  let seenUser = "";
  const res = await generateMatterTitleWithCompleter(
    async (_sys, usr) => {
      seenUser = usr;
      return "「分析 Q3 财报核心指标」";
    },
    {
      text: "帮我重点看一下利润率和现金流变化",
      projectName: "经营分析",
      attachmentNames: ["Q3_财报分析.pdf"],
      assistantReply: "已提取营收、毛利率与自由现金流三项核心数据。",
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.title, "分析 Q3 财报核心指标");
  assert.match(seenUser, /所属项目.*经营分析/);
  assert.match(seenUser, /附件文件：Q3_财报分析\.pdf/);
  assert.match(seenUser, /首轮处理摘要/);
});

test("AgentStore applies auto-generated title atomically and never overwrites user-renamed or explicit titles", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-title-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedAgentAndProvider(store);

  // 1. auto_pending -> auto succeeds without bumping updatedAt
  const pendingTask = store.createBackgroundTask({
    requestId: "req-auto-1",
    title: "帮我排查一下今天早上发版之后线上为什么一直报 502…",
    titleSource: "auto_pending",
    text: "帮我排查一下今天早上发版之后线上为什么一直报 502",
    ownerAgentId: "agent:lead",
    assigneeAgentId: "agent:lead",
    taskKind: "matter",
  });
  const initialUpdatedAt = pendingTask.updatedAt;
  const applied = store.applyAutoGeneratedMatterTitle(pendingTask.id, "排查线上 502 报错原因");
  assert.ok(applied);
  assert.equal(applied.title, "排查线上 502 报错原因");
  assert.equal(applied.titleSource, "auto");
  assert.equal(applied.updatedAt, initialUpdatedAt, "auto-title must not reorder task list via updatedAt");

  // 2. Second auto-title attempt does NOT overwrite already auto-titled task
  assert.equal(store.applyAutoGeneratedMatterTitle(pendingTask.id, "二次覆盖标题"), undefined);
  assert.equal(store.background.task(pendingTask.id).title, "排查线上 502 报错原因");

  // 3. User manual rename locks titleSource = 'user' and blocks any late auto-title write
  const pendingTask2 = store.createBackgroundTask({
    requestId: "req-auto-2",
    title: "占位标题",
    titleSource: "auto_pending",
    text: "梳理下季度 OKR",
    ownerAgentId: "agent:lead",
    assigneeAgentId: "agent:lead",
    taskKind: "matter",
  });
  const renamed = store.renameMatter(pendingTask2.id, "Q4 研发 OKR 草案");
  assert.equal(renamed.task.title, "Q4 研发 OKR 草案");
  assert.equal(renamed.task.titleSource, "user");
  assert.equal(store.applyAutoGeneratedMatterTitle(pendingTask2.id, "模型晚到标题"), undefined);
  assert.equal(store.background.task(pendingTask2.id).title, "Q4 研发 OKR 草案");

  // 4. Explicit and legacy (null titleSource) tasks are untouched by auto-title
  const explicitTask = store.createBackgroundTask({
    requestId: "req-explicit-1",
    title: "初始化项目：Keyline",
    titleSource: "explicit",
    text: "扫描项目目录并生成 AGENTS.md",
    ownerAgentId: "agent:lead",
    assigneeAgentId: "agent:lead",
    taskKind: "matter",
  });
  assert.equal(store.applyAutoGeneratedMatterTitle(explicitTask.id, "随便改名"), undefined);
  assert.equal(store.background.task(explicitTask.id).title, "初始化项目：Keyline");

  const legacyTask = store.createBackgroundTask({
    requestId: "req-legacy-1",
    title: "历史老任务",
    text: "老任务内容",
    ownerAgentId: "agent:lead",
    assigneeAgentId: "agent:lead",
    taskKind: "matter",
  });
  assert.equal(store.applyAutoGeneratedMatterTitle(legacyTask.id, "不应覆盖老任务"), undefined);
  assert.equal(store.background.task(legacyTask.id).title, "历史老任务");
});

test("AgentEngine schedules background auto-title on matter_create, respects setting toggle, defers opaque screenshot tasks, and aborts on matter_rename", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-title-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedAgentAndProvider(store);

  const publishedSnapshots = [];
  const engine = new AgentEngine(
    store,
    async () => null,
    (snapshot) => { publishedSnapshots.push(snapshot); },
  );
  onCleanup(() => engine.close());

  // Prevent background task worker from trying to invoke real CLI binary during test
  engine.tickBackground = () => {};

  const completerCalls = [];
  let nextCompleterImpl = async (_sys, usr) => {
    completerCalls.push(usr);
    return "排查任务自动生成标题逻辑";
  };
  engine.completeQuickExternalText = async (sys, usr, sig) => nextCompleterImpl(sys, usr, sig);

  // 1. matter_create with autoTitle: true asynchronously refines title and publishes snapshot
  const created = await Promise.resolve(engine.handle("matter_create", {
    title: "帮我看看为什么新建任务现在不会自动生成标题而是直接截断第一行…",
    autoTitle: true,
    text: "帮我看看为什么新建任务现在不会自动生成标题而是直接截断第一行，顺便接上系统辅助模型",
    ownerAgentId: "agent:lead",
  }));
  assert.equal(created.task.titleSource, "auto_pending");
  await flushMicrotasks();

  const refreshed = store.background.task(created.task.id);
  assert.equal(refreshed.title, "排查任务自动生成标题逻辑");
  assert.equal(refreshed.titleSource, "auto");
  assert.equal(completerCalls.length, 1);
  assert.ok(publishedSnapshots.length >= 2, "Expected snapshot publish after auto-title update");

  // 2. matter_create with explicit title (no autoTitle) does NOT call title generator
  const explicitCreated = await Promise.resolve(engine.handle("matter_create", {
    title: "每日例行巡检 Playbook",
    text: "请执行每日巡检流程",
    ownerAgentId: "agent:lead",
  }));
  await flushMicrotasks();
  assert.equal(store.background.task(explicitCreated.task.id).title, "每日例行巡检 Playbook");
  assert.equal(store.background.task(explicitCreated.task.id).titleSource, "explicit");
  assert.equal(completerCalls.length, 1);

  // 3. Screenshot-only task defers generation until post-turn completion with assistant reply
  const screenshotCreated = await Promise.resolve(engine.handle("matter_create", {
    title: "处理截图",
    autoTitle: true,
    text: "请处理这张截图并交付完整结论。",
    ownerAgentId: "agent:lead",
  }));
  await flushMicrotasks();
  assert.equal(store.background.task(screenshotCreated.task.id).titleSource, "auto_pending");
  assert.equal(completerCalls.length, 1, "Blind screenshot task should skip creation-time LLM call");

  // Simulate turn 1 completion with assistant result, then trigger completed phase
  store.db.prepare("UPDATE background_tasks SET status = 'completed' WHERE id = ?").run(screenshotCreated.task.id);
  const runId = "run-screenshot-1";
  const now = Date.now();
  store.db.prepare(
    "INSERT INTO runs (id, request_id, user_id, assistant_id, status, background_task_id, created_at, updated_at) VALUES (?, ?, 'u1', 'a1', 'completed', ?, ?, ?)",
  ).run(runId, "req-run-screenshot-1", screenshotCreated.task.id, now, now);
  store.db.prepare(
    "INSERT INTO messages (id, run_id, role, text, attachments, created_at) VALUES ('a1', ?, 'assistant', ?, '[]', ?)",
  ).run(runId, "这张截图展示的是 Xcode 签名证书过期导致的 Archive 失败报错，建议重新下载 Provisioning Profile。", now);
  store.db.prepare("UPDATE background_tasks SET run_id = ? WHERE id = ?").run(runId, screenshotCreated.task.id);

  nextCompleterImpl = async (_sys, usr) => {
    completerCalls.push(usr);
    return "解决 Xcode 签名证书过期报错";
  };
  engine.scheduleMatterTitleGeneration(screenshotCreated.task.id, { phase: "completed" });
  await flushMicrotasks();
  assert.equal(store.background.task(screenshotCreated.task.id).title, "解决 Xcode 签名证书过期报错");
  assert.equal(store.background.task(screenshotCreated.task.id).titleSource, "auto");
  assert.equal(completerCalls.length, 2);

  // 4. matter_rename aborts an in-flight auto-title and prevents late overwrite
  let releaseSlowTitle;
  let sawAbort = false;
  nextCompleterImpl = (_sys, usr, sig) => new Promise((resolveSlow) => {
    completerCalls.push(usr);
    sig?.addEventListener("abort", () => {
      sawAbort = true;
      resolveSlow("被中止后不应生效的标题");
    });
    releaseSlowTitle = () => resolveSlow("晚到的自动标题");
  });

  const raceCreated = await Promise.resolve(engine.handle("matter_create", {
    title: "帮我重构一下路由层的鉴权逻辑顺便补齐测试…",
    autoTitle: true,
    text: "帮我重构一下路由层的鉴权逻辑顺便补齐单元测试",
    ownerAgentId: "agent:lead",
  }));
  await flushMicrotasks(2);
  const renamedSummary = engine.handle("matter_rename", {
    taskId: raceCreated.task.id,
    title: "重构路由鉴权与单测",
  });
  assert.equal(renamedSummary.task.title, "重构路由鉴权与单测");
  assert.equal(renamedSummary.task.titleSource, "user");
  assert.equal(sawAbort, true, "matter_rename must abort in-flight auto-title generation");
  releaseSlowTitle?.();
  await flushMicrotasks();
  assert.equal(store.background.task(raceCreated.task.id).title, "重构路由鉴权与单测");

  // 5. Turning off autoGenerateTitle skips auto-title on subsequent tasks
  engine.handle("system_assistant_settings_update", { autoGenerateTitle: false });
  const callsBeforeDisable = completerCalls.length;
  const disabledCreated = await Promise.resolve(engine.handle("matter_create", {
    title: "禁用自动标题时的占位标题",
    autoTitle: true,
    text: "帮我写一份下周发布会复盘纪要",
    ownerAgentId: "agent:lead",
  }));
  await flushMicrotasks();
  assert.equal(store.background.task(disabledCreated.task.id).title, "禁用自动标题时的占位标题");
  assert.equal(store.background.task(disabledCreated.task.id).titleSource, "explicit");
  assert.equal(completerCalls.length, callsBeforeDisable);
});

test("UI surfaces wire autoGenerateTitle toggle, free-form autoTitle flags, and matter_rename consistently", () => {
  const settingsSrc = readFileSync(join(REPO_ROOT, "src/settings/AgentRuntimeSettings.tsx"), "utf8");
  assert.match(settingsSrc, /label=(?:"自动生成任务标题"|\{tr\("自动生成任务标题",)/);
  assert.match(settingsSrc, /autoGenerateTitle:\s*(?:e\.target\.)?checked/);

  const workspaceSrc = readFileSync(join(REPO_ROOT, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(workspaceSrc, /(?:workspaceRpc|matterRpcForTask)<MatterSummary>\((?:matterId,\s*)?"matter_rename"/);
  assert.match(workspaceSrc, /activeTasksMatter\?\.task\.title/);
  assert.match(workspaceSrc, /autoTitle:\s*true/);

  const railSrc = readFileSync(join(REPO_ROOT, "src/panels/PaperclipViews.tsx"), "utf8");
  assert.match(railSrc, /pp-task-rail-rename-input/);
  assert.match(railSrc, /onRenameMatter/);

  const xraySrc = readFileSync(join(REPO_ROOT, "src/panels/MatterXrayView.tsx"), "utf8");
  assert.match(xraySrc, /pp-shell-title-input/);
  assert.match(xraySrc, /pp-shell-title-editable/);
  assert.match(xraySrc, /onRenameMatter/);

  const launcherSrc = readFileSync(join(REPO_ROOT, "src/panels/Launcher.tsx"), "utf8");
  assert.match(launcherSrc, /const rpc = taskDispatchRequest\(route,/);
  assert.match(launcherSrc, /"agent_workspace_rpc", rpc\)/);
  const destination = resolveTaskDestination({ projects: [], agents: [], selection: {} });
  const request = taskDispatchRequest(destination, { title: "简短标题", text: "核对今日的库存数据", attachments: [] });
  assert.equal(request.method, "matter_create");
  assert.equal(request.args.autoTitle, true);

  for (const rel of [
    "src/panels/ContextPanel.tsx",
    "src/panels/DesktopPetWindow.tsx",
    "src/panels/ScreenshotOverlay.tsx",
  ]) {
    const src = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.match(src, /autoTitle:\s*true/, `Expected ${rel} to pass autoTitle: true on free-form matter_create`);
  }
});
