import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { extractReadableSummary, stripAgentDirectives } from "./text-sanitize.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import {
  ensureMatterSharedDir, listSharedWorkspaceFiles, materializeArtifactToDir,
} from "./workspace-isolation.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("versioned matter_documents: optimistic concurrency, revision history, and retired plan approval workflow", async () => {
  const dataDir = makeTempDir("keyline-wave-a-docs-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const matter = await engine.handle("matter_create", {
      requestId: "req:wave-a-matter",
      title: "重构导出模块",
      text: "先输出执行计划，批准后再并行编码",
      ownerAgentId: "agent:coder",
    });

    // 1. Create Plan document (v1, defaults to 'draft' — approval statuses retired)
    const v1 = await engine.handle("doc_upsert", {
      channelId: "channel:secretary",
      rootTaskId: matter.task.id,
      docKey: "plan",
      title: "导出模块重构计划",
      kind: "plan",
      content: "# Plan v1\n\n1. 调研接口\n2. 实现导出",
      summary: "初版执行计划",
      authorType: "agent",
      authorAgentId: "agent:coder",
    });
    assert.equal(v1.currentRevision, 1);
    assert.equal(v1.status, "draft");
    assert.equal(v1.kind, "plan");

    // 2. Update to v2 with matching baseRevision (legacy status 'proposed' normalizes to 'draft')
    const v2 = await engine.handle("doc_upsert", {
      id: v1.id,
      docKey: "plan",
      title: "导出模块重构计划",
      kind: "plan",
      status: "proposed",
      content: "# Plan v2\n\n1. 调研接口\n2. 实现流式导出\n3. 补充回归测试",
      summary: "增加流式导出与回归测试",
      baseRevision: 1,
      authorType: "user",
    });
    assert.equal(v2.currentRevision, 2);
    assert.equal(v2.status, "draft");

    // 3. Stale baseRevision (optimistic lock conflict) must be rejected
    assert.throws(
      () => store.workspace.upsertDocument({
        id: v1.id,
        docKey: "plan",
        title: "导出模块重构计划",
        content: "stale overwrite",
        baseRevision: 1,
      }),
      /已更新至 v2/,
    );

    // 4. Verify revision history order (v2, v1)
    const revisions = await engine.handle("doc_revisions", { documentId: v1.id });
    assert.equal(revisions.length, 2);
    assert.equal(revisions[0].revision, 2);
    assert.equal(revisions[1].revision, 1);

    // 5. Verify Matter X-Ray surfaces attached documents
    const xray = await engine.handle("matter_xray", { taskId: matter.task.id });
    assert.equal(xray.documents.length, 1);
    assert.equal(xray.documents[0].id, v1.id);

    // 6. Legacy approval statuses from older clients normalize gracefully to 'draft' without sending follow-up mail
    const normalizedPlan = await engine.handle("doc_set_status", {
      documentId: v1.id,
      status: "approved",
      note: "优先保证流式内存可控",
    });
    assert.equal(normalizedPlan.status, "draft");
    const mail = store.workspace.listMail({ rootTaskId: matter.task.id, limit: 20 });
    assert.equal(mail.some((m) => m.kind === "boss_instruction"), false);

    // 7. Non-plan documents (review / spec / doc) also normalize legacy statuses to 'draft', reject unknown statuses, and support archiving
    const reviewDoc = await engine.handle("doc_upsert", {
      channelId: "channel:secretary",
      rootTaskId: matter.task.id,
      docKey: "review.md",
      title: "代码审查报告",
      kind: "review",
      status: "proposed",
      content: "# Review\n\n建议暂缓合并。",
      authorType: "agent",
      authorAgentId: "agent:coder",
    });
    assert.equal(reviewDoc.kind, "review");
    assert.equal(reviewDoc.status, "draft");
    assert.equal(store.workspace.setDocumentStatus(reviewDoc.id, "proposed").status, "draft");
    assert.throws(
      () => store.workspace.setDocumentStatus(reviewDoc.id, "bogus"),
      /文档状态无效/,
    );
    const archivedReview = store.workspace.setDocumentStatus(reviewDoc.id, "archived");
    assert.equal(archivedReview.status, "archived");
    const archivedPlan = await engine.handle("doc_set_status", {
      documentId: v1.id,
      status: "archived",
    });
    assert.equal(archivedPlan.status, "archived");
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("artifact_materialize & shared Matter workspace: materializes binary ZIP safely and shares files across sibling experts", async () => {
  const dataDir = makeTempDir("keyline-wave-a-mat-");
  const cwdA = makeTempDir("keyline-wave-a-cwda-");
  const cwdB = makeTempDir("keyline-wave-a-cwdb-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  let bridge;
  try {
    const matter = store.createBackgroundTask({
      requestId: "req:zip-review",
      title: "复核交付压缩包",
      text: "把用户上传的 ZIP 落盘并完成解压与校验",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coordinator",
      assigneeAgentId: "agent:coder",
      ownerAgentId: "agent:coder",
      taskKind: "matter",
      matterPhase: "running",
    });
    const sharedDir = ensureMatterSharedDir(dataDir, matter.id);

    // Store a real binary ZIP-like artifact (with non-UTF8 bytes)
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xff, 0xfe, 0x00, 0x89, 0xab, 0xcd]);
    const expectedSha = createHash("sha256").update(zipBytes).digest("hex");
    const run = store.begin(
      { requestId: "req:upload-zip", text: "请复核这个归档包", attachments: [], channelId: "channel:secretary", agentId: "agent:coder" },
      "请复核这个归档包",
    );
    const zipArtifact = store.putArtifact(run.id, "deliverables.zip", "application/zip", zipBytes);

    // Security check: path traversal, absolute paths, and symlink targets are rejected
    assert.throws(() => materializeArtifactToDir(cwdA, zipArtifact, zipBytes, "../escape.zip"), /上级目录跳转/);
    assert.throws(() => materializeArtifactToDir(cwdA, zipArtifact, zipBytes, "/tmp/escape.zip"), /相对路径/);
    const outsideFile = join(dataDir, "outside.txt");
    writeFileSync(outsideFile, "secret", "utf8");
    symlinkSync(outsideFile, join(cwdA, "link.zip"));
    assert.throws(() => materializeArtifactToDir(cwdA, zipArtifact, zipBytes, "link.zip"), /符号链接/);

    bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
    });

    const coder = store.workspace.getAgent("agent:coder");
    const grantA = await bridge.issueToken({
      runId: run.id,
      channelId: "channel:secretary",
      agentId: coder.id,
      taskId: matter.id,
      rootTaskId: matter.id,
      role: "leader",
      agent: coder,
      taskDir: cwdA,
      cwd: cwdA,
      sharedDir,
    });

    const callMcp = async (grant, name, args) => {
      const resp = await fetch(grant.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${grant.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }).then((r) => r.json());
      if (resp.error) throw new Error(resp.error.message);
      return JSON.parse(resp.result.content[0].text);
    };

    // 1. Agent A materializes binary ZIP directly into shared Matter directory
    const mat = await callMcp(grantA, "artifact_materialize", {
      artifactId: zipArtifact.id,
      scope: "shared",
      destPath: "incoming/deliverables.zip",
    });
    assert.equal(mat.size, zipBytes.length);
    assert.equal(mat.sha256, expectedSha);
    assert.deepEqual(readFileSync(mat.path), zipBytes);

    // 2. Agent B (reviewer) in a different cwd sees the file in shared Matter directory and writes review.md doc!
    const reviewer = store.workspace.getAgent("agent:reviewer");
    const grantB = await bridge.issueToken({
      runId: run.id,
      channelId: "channel:secretary",
      agentId: reviewer.id,
      taskId: matter.id,
      rootTaskId: matter.id,
      role: "reviewer",
      agent: reviewer,
      taskDir: cwdB,
      cwd: cwdB,
      sharedDir,
    });

    const sharedList = await callMcp(grantB, "shared_workspace_list", {});
    assert.equal(sharedList.files.length, 1);
    assert.equal(sharedList.files[0].relativePath, "incoming/deliverables.zip");

    // Agent B writes review.md directly to the sidebar via matter_doc_write
    const doc = await callMcp(grantB, "matter_doc_write", {
      docKey: "review.md",
      title: "review.md",
      kind: "review",
      content: "# 归档复核报告\n\n- ZIP SHA-256 校验通过。",
      summary: "完成 ZIP 复核",
    });
    assert.equal(doc.docKey, "review.md");
    assert.equal(doc.kind, "review");

    // Verify matter_doc_read fetches it cleanly
    const readDoc = await callMcp(grantB, "matter_doc_read", { docKey: "review.md" });
    assert.match(readDoc.content, /校验通过/);

    // Verify direct shared list helper also matches
    assert.equal(listSharedWorkspaceFiles(sharedDir).length, 1);
  } finally {
    if (bridge) await bridge.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(cwdA, { recursive: true, force: true });
    rmSync(cwdB, { recursive: true, force: true });
  }
});

test("unified Inbox aggregates decisions and completed matters (never plan_review) in priority order and supports dismiss", async () => {
  const dataDir = makeTempDir("keyline-wave-a-inbox-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    // 1. Create a completed Matter
    const doneMatter = store.createBackgroundTask({
      requestId: "req:done-matter",
      title: "季度竞品分析报告",
      text: "产出竞品报告",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coordinator",
      assigneeAgentId: "agent:coder",
      ownerAgentId: "agent:coder",
      taskKind: "matter",
      matterPhase: "completed",
      bossSummary: "已交付 3 份核心竞品对比表",
    });
    store.updateMatterMeta(doneMatter.id, { matterPhase: "completed", bossSummary: "已交付 3 份核心竞品对比表" });

    // 2. Create a Plan document (must not surface in Inbox as plan_review)
    const planDoc = await engine.handle("doc_upsert", {
      channelId: "channel:secretary",
      docKey: "plan",
      title: "移动端改版计划",
      kind: "plan",
      status: "proposed",
      content: "# 改版计划\n\n- 阶段 1",
      authorType: "agent",
      authorAgentId: "agent:coordinator",
    });
    assert.equal(planDoc.status, "draft");

    // 3. Create a pending Decision Card
    const decision = store.workspace.createApproval({
      channelId: "channel:secretary",
      agentId: "agent:coder",
      actionKind: "owner_escalation",
      title: "请确认是否切换为新接口协议",
      summary: "新协议性能提升 3 倍，但需要升级客户端",
      options: [{ id: "yes", label: "确认切换", tone: "primary" }],
      detail: {},
    });

    // Verify pending Inbox priority order: decision -> matter_completed (no plan_review)
    const pending = await engine.handle("inbox_list", { includeResolved: false });
    assert.deepEqual(
      pending.map((item) => item.kind),
      ["decision", "matter_completed"],
    );

    // Dismiss the completed matter -> leaves pending inbox
    await engine.handle("inbox_dismiss", { itemId: `inbox:matter:${doneMatter.id}` });

    const pendingAfter = await engine.handle("inbox_list", { includeResolved: false });
    assert.equal(pendingAfter.length, 1);
    assert.equal(pendingAfter[0].approval.id, decision.id);

    const withHistory = await engine.handle("inbox_list", { includeResolved: true });
    assert.equal(withHistory.some((i) => i.kind === "plan_review"), false);
    assert.equal(withHistory.filter((i) => i.status === "resolved").length, 1);

    // Verify leaked ::browser-complete{...} directives in historical bossSummary are stripped cleanly
    const messyMatter = store.createBackgroundTask({
      requestId: "req:inbox-messy-directive",
      title: "创建视频动效伙伴",
      text: "创建动效导演",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coordinator",
      assigneeAgentId: "agent:coordinator",
      ownerAgentId: "agent:coordinator",
      taskKind: "matter",
      matterPhase: "completed",
      bossSummary: '::browser-complete{title="Created and verified video partner"} 已在个人空间创建伙伴动效导演',
    });
    store.updateMatterMeta(messyMatter.id, {
      matterPhase: "completed",
      bossSummary: '::browser-complete{title="Created and verified video partner"} 已在个人空间创建伙伴动效导演',
    });

    const refreshed = await engine.handle("inbox_list", { includeResolved: false });
    const messyItem = refreshed.find((item) => item.rootTaskId === messyMatter.id);
    assert.ok(messyItem, "completed matter should appear in pending inbox");
    assert.equal(messyItem.title, "创建视频动效伙伴");
    assert.equal(messyItem.summary, "已在个人空间创建伙伴动效导演");
    assert.equal(messyItem.summary.includes("::browser-complete"), false);

    // Batch dismiss via itemIds
    const batchRes = await engine.handle("inbox_dismiss", { itemIds: [messyItem.id] });
    assert.deepEqual(batchRes, { dismissed: 1 });
    const afterBatch = await engine.handle("inbox_list", { includeResolved: false });
    assert.equal(afterBatch.some((item) => item.id === messyItem.id), false);

    // Directive sanitizer preserves fenced code blocks while cleaning top-level directives
    const mixed = [
      '::browser-complete{title="Created"} 已完成配置。',
      "",
      "```txt",
      '::browser-complete{title="keep inside code block"}',
      "```",
    ].join("\n");
    const stripped = stripAgentDirectives(mixed);
    assert.equal(stripped.startsWith("已完成配置。"), true);
    assert.equal(stripped.includes('::browser-complete{title="keep inside code block"}'), true);
    assert.equal(extractReadableSummary('::browser-complete{title="only directive"}'), "");
  } finally {
    engine.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("listMatters returns strictly top-level tasks with nested subtasksPreview (zero flattened subtasks)", () => {
  const dataDir = makeTempDir("keyline-paperclip-tree-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  try {
    const parent = store.createBackgroundTask({
      requestId: "req:parent-tree",
      title: "多风格动效画廊上线",
      text: "制作并复核动效画廊",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coordinator",
      assigneeAgentId: "agent:coder",
      ownerAgentId: "agent:coder",
      taskKind: "matter",
      matterPhase: "running",
    });

    const sub1 = store.createBackgroundTask({
      requestId: "req:sub-1",
      title: "初始化动效库并制作上岗验证样片",
      text: "初始化动效库",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coder",
      assigneeAgentId: "agent:video",
      parentTaskId: parent.id,
      rootTaskId: parent.id,
      taskKind: "subtask",
    });
    store.skipBackgroundTask(sub1.id, "样片就绪");

    const sub2 = store.createBackgroundTask({
      requestId: "req:sub-2",
      title: "独立复核多风格动效画廊",
      text: "执行浏览器复核",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coder",
      assigneeAgentId: "agent:reviewer",
      parentTaskId: parent.id,
      rootTaskId: parent.id,
      taskKind: "review",
    });
    store.failQueuedBackgroundTask(sub2.id, "等待浏览器复核结果");

    const matters = store.listMatters({ limit: 20 });
    // Top-level list must ONLY include parent matter (strictly zero flat subtasks!)
    assert.equal(matters.length, 1);
    assert.equal(matters[0].task.id, parent.id);
    assert.equal(matters[0].subtaskCount, 1);
    assert.ok(Array.isArray(matters[0].subtasksPreview));
    assert.equal(matters[0].subtasksPreview.length, 2);
    assert.deepEqual(
      matters[0].subtasksPreview.map((s) => ({ id: s.id, status: s.status, taskKind: s.taskKind })),
      [
        { id: sub1.id, status: "completed", taskKind: "subtask" },
        { id: sub2.id, status: "failed", taskKind: "review" },
      ],
    );
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("buildMatterSummary and listInboxItems keep awaiting_approval and needs_review mutually exclusive", async () => {
  const dataDir = makeTempDir("keyline-wave-a-interaction-");
  const store = new AgentStore(dataDir);
  seedTestTeam(store.workspace);
  try {
    const matter = store.createBackgroundTask({
      requestId: "req:exclusive-interaction-state",
      title: "执行自动化测试",
      text: "运行完整回归",
      channelId: "channel:secretary",
      creatorAgentId: "agent:coordinator",
      assigneeAgentId: "agent:coder",
      ownerAgentId: "agent:coder",
      taskKind: "matter",
      matterPhase: "completed",
      bossSummary: "本轮交付已完成",
    });
    store.updateMatterMeta(matter.id, { matterPhase: "completed", bossSummary: "本轮交付已完成" });

    // No pending approvals -> needs_review, emitted in pending inbox as matter_completed
    const before = store.getMatterXray(matter.id).matter;
    assert.equal(before.interactionState, "needs_review");
    const inboxBefore = store.listInboxItems({ includeResolved: false });
    assert.deepEqual(
      inboxBefore.filter((i) => i.rootTaskId === matter.id).map((i) => i.kind),
      ["matter_completed"],
    );

    // Attach a mid-run permission approval -> flips to awaiting_approval; inbox emits ONLY the decision item
    const approval = store.workspace.createApproval({
      channelId: "channel:secretary",
      agentId: "agent:coder",
      taskId: matter.id,
      rootTaskId: matter.id,
      actionKind: "system_change",
      title: "允许 Computer Use 继续操作",
      summary: "Allow Computer Use?",
      options: [{ id: "allow", label: "允许本次", tone: "primary" }],
      detail: {},
    });

    const duringApproval = store.getMatterXray(matter.id).matter;
    assert.equal(duringApproval.interactionState, "awaiting_approval");
    const inboxDuring = store.listInboxItems({ includeResolved: false });
    assert.deepEqual(
      inboxDuring.filter((i) => i.rootTaskId === matter.id).map((i) => i.kind),
      ["decision"],
    );

    // Resolve the approval -> returns cleanly to needs_review
    store.workspace.resolveApproval(approval.id, "approved", "allow");
    const afterResolve = store.getMatterXray(matter.id).matter;
    assert.equal(afterResolve.interactionState, "needs_review");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
