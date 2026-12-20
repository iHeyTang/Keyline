import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentEngine } from "./engine.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { AgentStore } from "./store.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-attachments-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [];
  engine.mcp.issueToken = async () => undefined; // Simulated CLI reads inputs on disk without opening a local server.
  engine.cliAdapter = {
    dispose() {},
    async run(launch, emit) {
      calls.push({
        agent: launch.agent.id,
        ids: launch.attachments.map(a => a.id),
        files: launch.attachments.map(a => readFileSync(join(launch.inputsDir, a.id.slice(0, 8) + "-" + a.name), "utf8")),
      });
      emit({ type: "completed", finalText: "已完成核对。" });
    },
  };
  const provider = store.workspace.upsertProvider({
    id: "rt:test-attachment", name: "Test Partner", kind: "cli_process", preset: "codex",
    command: process.execPath, args: [], available: true, enabled: true, config: { model: "fake-1" },
  });
  const org = engine.handle("organization_upsert", { name: "测试团队", mission: "核对说明书" });
  const [lead, a, b] = ["负责人", "中文编辑", "英文编辑"].map((name, i) => engine.handle("agent_upsert", {
    id: "agent:attachment-" + i, orgId: org.id, name, description: name, runtimeProviderId: provider.id,
  }));
  const create = (text, attachments = []) => engine.handle("matter_create", {
    orgId: org.id, title: "校对说明书", text, ownerAgentId: lead.id, attachments,
  }).task;
  const staged = (name, content) => {
    mkdirSync(join(dir, "staged-uploads"), { recursive: true });
    const stagedPath = join(dir, "staged-uploads", name);
    writeFileSync(stagedPath, content);
    return { name, mimeType: "text/plain", stagedPath };
  };
  async function settle() {
    const deadline = Date.now() + 15_000;
    do {
      await delay(15);
      if (!engine.backgroundRuns.size && !engine.orchestrator.selectRunnableTasks().length) return;
    } while (Date.now() < deadline);
    assert.fail("Task did not settle");
  }
  const send = (root, name, args) => handleTeamMcpTool({
    store,
    callbacks: {
      onMatterHandoff: p => engine.orchestrator.dispatchMatterHandoff({ ...p, deferTick: true }),
      onMailSent: (...params) => engine.orchestrator.onMailSent(...params),
    },
  }, { agentId: lead.id, taskId: root.id, rootTaskId: root.id, channelId: root.channelId }, name, args);
  return { engine, store, lead, a, b, create, staged, calls, settle, send };
}

test("Every mentioned partner receives the same originals once, scoped to this turn", async (t) => {
  const { engine, store, a, b, create, staged, calls, settle } = fixture(t);
  const root = create("@中文编辑 @英文编辑 校对初稿", [
    staged("初稿.txt", "初稿内容"),
    { name: "词汇表.txt", mimeType: "text/plain", base64: Buffer.from("词汇").toString("base64") },
  ]);
  await settle();
  const assertBoth = (ids, files) => {
    for (const agent of [a, b]) {
      assert.deepEqual(calls.filter(c => c.agent === agent.id), [{ agent: agent.id, ids, files }]);
    }
    calls.length = 0;
  };
  assertBoth(root.attachmentIds, ["初稿内容", "词汇"]);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM artifacts").get().n, 2);

  engine.handle("matter_instruct", {
    taskId: root.id, instruction: "@英文编辑 @中文编辑 核对修订版", attachments: [staged("修订版.txt", "修订内容")],
  });
  await settle();
  const instructions = store.workspace.listMail({ rootTaskId: root.id }).filter(m => m.kind === "boss_instruction");
  assert.equal(instructions.length, 1);
  assert.equal(instructions[0].artifactIds.length, 1);
  assertBoth(instructions[0].artifactIds, ["修订内容"]);
  assert.equal(store.getMatterXray(root.id).inputArtifacts.length, 3);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM artifacts").get().n, 3);

  engine.handle("matter_instruct", { taskId: root.id, instruction: "@英文编辑 @中文编辑 还有其他问题吗？" });
  await settle();
  assertBoth([], []);
});

test("A handoff forwards only explicit originals, live outputs and inline user uploads", async (t) => {
  const { engine, store, lead, a, b, create, staged, send } = fixture(t);
  engine.tickBackground = () => {};
  const root = create("汇总说明书", [staged("原文.txt", "原文"), staged("其他.txt", "其他")]);
  const run = store.begin({
    requestId: "run:" + root.id, text: root.text, agentId: lead.id, channelId: root.channelId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null }, attachments: root.attachmentIds,
  }, root.text, root.id);
  const output = store.putArtifact(run.id, "译文.txt", "text/plain", Buffer.from("译文"));
  const [inline] = store.saveInputAttachments([staged("补充.txt", "补充")], root.orgId);
  store.workspace.sendMail({
    channelId: root.channelId, rootTaskId: root.id, taskId: root.id, toAgentId: lead.id,
    kind: "boss_instruction", subject: "实时补充", body: "参考补充", artifactIds: [inline.id],
  });
  const handoff = args => send(root, "team_handoff", { toAgentId: a.id, subject: "核对译文", summary: "请校对", ...args });
  const ids = [root.attachmentIds[0], output.id, inline.id];
  const result = await handoff({ intent: "review", artifactIds: [...ids, output.id] });
  assert.deepEqual(result.mail.artifactIds, ids);
  assert.deepEqual(store.background.task(result.wokenTaskId).attachmentIds, ids);
  const xray = store.getMatterXray(root.id);
  assert.deepEqual(xray.inputArtifacts.map(a => a.id), [...root.attachmentIds, inline.id]);
  assert.deepEqual(xray.artifacts.map(a => a.id), [output.id]);
  const mail = await send(root, "team_send_mail", {
    toAgentId: b.id, kind: "question", subject: "原文", body: "请协助核对", autoWake: true, artifactIds: [output.id],
  });
  const sub = store.listSubtasksForMatter(root.id, false).find(task => task.assigneeAgentId === b.id);
  assert.deepEqual(sub.attachmentIds, mail.artifactIds);
  assert.deepEqual(store.getMatterXray(root.id).inputArtifacts.map(a => a.id), [...root.attachmentIds, inline.id]);
  const noFiles = await handoff({ toAgentId: b.id });
  assert.deepEqual(store.background.task(noFiles.wokenTaskId).attachmentIds ?? [], []);
});

test("Handoff rejects unrelated or missing files before any task or message is sent", async (t) => {
  const { engine, store, a, create, staged, send } = fixture(t);
  engine.tickBackground = () => {};
  const root = create("阅读原文", [staged("原文.txt", "原文")]);
  const other = create("其他任务", [staged("其他.txt", "其他")]);
  const org = engine.handle("organization_upsert", { name: "另一个组织", mission: "其他" });
  const foreign = engine.handle("agent_upsert", { orgId: org.id, name: "其他编辑", description: "其他编辑" });
  const handoff = args => send(root, "team_handoff", { toAgentId: a.id, subject: "核对", summary: "校对", artifactIds: root.attachmentIds, ...args });
  await assert.rejects(handoff({ artifactIds: [...root.attachmentIds, ...other.attachmentIds] }), /当前任务/);
  await assert.rejects(handoff({ artifactIds: ["missing"] }), /当前任务/);
  await assert.rejects(handoff({ rootTaskId: other.id, taskId: other.id, artifactIds: other.attachmentIds }), /当前任务/);
  await assert.rejects(handoff({ taskId: other.id, rootTaskId: root.id }), /当前任务/);
  await assert.rejects(handoff({ toAgentId: foreign.id }), /当前任务/);
  await assert.rejects(handoff({ artifactIds: Array.from({ length: 7 }, (_, i) => String(i)) }), /6 个附件/);
  await assert.rejects(send(root, "team_send_mail", {
    toAgentId: a.id, kind: "handoff", subject: "发送", body: "请核对", autoWake: true, artifactIds: other.attachmentIds,
  }), /当前任务/);
  const [foreignFile] = store.saveInputAttachments([staged("跨组织.txt", "跨组织")], org.id);
  assert.throws(() => create("@中文编辑 @英文编辑 核对", [{ artifactId: foreignFile.id }]), /未找到附件/);
  for (const task of [root, other]) {
    assert.equal(store.listSubtasksForMatter(task.id, false).length, 0);
    assert.equal(store.workspace.listMail({ rootTaskId: task.id }).filter(m => m.kind === "handoff").length, 0);
  }
});
