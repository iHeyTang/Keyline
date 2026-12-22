import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { finishTaskWithReply, startRunForTask } from "./matter-self-organizing-collab-fixture.mjs";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function setup(t, team = true) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-handoff-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};
  const org = engine.handle("organization_upsert", { name: "交接测试" });
  const provider = store.workspace.upsertProvider({
    id: "rt:test", preset: "codex", name: "Codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const sender = engine.handle("agent_upsert", { orgId: org.id, name: "甲", runtimeProviderId: provider.id });
  const peer = engine.handle("agent_upsert", { orgId: org.id, name: "乙", runtimeProviderId: provider.id, mcpPolicy: { team } });
  const root = engine.handle("matter_create", {
    title: "账目核查", text: "只能核查，不要修改。", orgId: org.id, ownerAgentId: sender.id,
  }).task;
  const handoff = (summary, extra = {}) => handleTeamMcpTool({
    store, callbacks: { onMatterHandoff: input => engine.orchestrator.dispatchMatterHandoff({ ...input, deferTick: true }) },
  }, {
    agent: sender, agentId: sender.id, channelId: root.channelId, taskId: root.id, rootTaskId: root.id,
  }, "team_handoff", { toAgentId: peer.id, subject: "核查账目", summary, nextAction: "列明疑点。", ...extra });
  const launch = async (task, inspect) => {
    let request;
    engine.adapterFor = () => ({ async run(input, emit) {
      request = input;
      if (inspect) await inspect(input);
      emit({ type: "completed", finalText: "检查完成。" });
    } });
    engine.startExternalRun({
      requestId: "test:" + task.id, text: task.text, channelId: task.channelId, agentId: peer.id,
      connection: { provider: "compatible", model: "local", apiKey: null, baseUrl: "http://127.0.0.1:1/v1" },
    }, peer, provider, task.id);
    for (let i = 0; i < 500 && engine.backgroundRuns.size; i++) await delay(20);
    const done = store.background.task(task.id);
    assert.equal(done.status, "completed", done.error);
    return request;
  };
  return { engine, store, sender, peer, root, handoff, launch };
}

const report = [
  "核查结论 A", "🧾".repeat(1400), "中段原始记录", "证据 src/ledger.ts:41  https://example.org/run/4",
  "限制：禁止发布", "表".repeat(4000), "尾部仍需复验",
].join("\n");

test("long handoffs keep source, boundaries, evidence and action; only the current recipient can page the original", async t => {
  const { store, handoff, launch, sender, peer, root } = setup(t);
  const receipt = await handoff(report, { transferOwnership: true });
  assert.ok(receipt.mail.bodyTruncated);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 3000);
  const task = store.background.task(receipt.wokenTaskId);
  assert.ok(task.text.includes(report));
  store.workspace.sendMail({ channelId: root.channelId, taskId: task.id, rootTaskId: root.id, toAgentId: peer.id,
    kind: "status", subject: "其他消息", body: "单独私信" });
  let body = "";
  const req = await launch(task, async ({ mcpEndpoint, prompt }) => {
    let page = 1;
    do {
      const input = { currentHandoff: true, page };
      const params = prompt.includes("keyline_toolset_read")
        ? { name: "keyline_toolset_read", arguments: { tool: "team_read_mail", input } }
        : { name: "team_read_mail", arguments: input };
      const response = await fetch(mcpEndpoint.url, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + mcpEndpoint.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: page, method: "tools/call", params }),
      });
      const packet = await response.json();
      assert.ifError(packet.error);
      const text = packet.result.content[0].text;
      assert.ok(Buffer.byteLength(text) < 10_240);
      const result = JSON.parse(text);
      assert.equal(result.messages.length, 1);
      assert.equal(result.messages[0].id, receipt.mail.id);
      assert.equal(result.page, page);
      body += result.messages[0].body;
      page = result.nextPage;
    } while (page);
  });
  assert.ok(Buffer.byteLength(req.prompt) < 5000);
  for (const expected of ["接任", root.text, "核查结论 A", "证据 src/ledger.ts:41", "禁止发布", "尾部仍需复验", "列明疑点。", "team_read_mail"]) {
    assert.ok(req.prompt.includes(expected), expected);
  }
  assert.doesNotMatch(req.prompt, /中段原始记录|单独私信|\uFFFD/);
  assert.equal(body, report + "\n\n下一步期望动作：列明疑点。");
  assert.ok(store.workspace.listMail({ taskId: task.id }).every(mail => !mail.readAt));
  const grant = { taskId: task.id, agentId: peer.id, channelId: root.channelId, rootTaskId: root.id };
  const read = (patch, page) => handleTeamMcpTool({ store }, { ...grant, ...patch }, "team_read_mail", { currentHandoff: true, page });
  for (const patch of [{ agentId: sender.id }, { taskId: undefined }, { channelId: "other" }, { rootTaskId: "other" }]) {
    await assert.rejects(read(patch), /没有可读取的交接/);
  }
  await assert.rejects(read({}, 0), /页码/);
  await assert.rejects(handleTeamMcpTool({ store }, grant, "team_read_mail", { currentHandoff: "true" }), /布尔值/);
  assert.ok(store.workspace.listMail({ taskId: task.id }).every(mail => !mail.readAt));
});

test("without team access the original handoff is delivered inline; review and short templates stay intact", async t => {
  const { store, handoff, launch, engine, peer } = setup(t, false);
  const receipt = await handoff(report);
  const task = store.background.task(receipt.wokenTaskId);
  assert.equal((await launch(task)).prompt, task.text);
  for (const [summary, intent] of [["请核对金额", "revision"], [report, "review"]]) {
    const result = await handoff(summary, { intent });
    const task = store.background.task(result.wokenTaskId);
    assert.equal(engine.orchestrator.handoffPrompt(task, peer.id, task.text, () => "team_read_mail"), task.text);
    if (intent === "revision") assert.equal(result.mail.body, summary + "\n\n下一步期望动作：列明疑点。");
  }
});

test("auto-return does not echo the same completed reply in recent history or lose its ending", async t => {
  const { store, handoff, engine, peer, sender, root } = setup(t);
  const run = startRunForTask(store, root, sender.id, root.channelId);
  const request = await handoff("请核实", { returnToAgentId: sender.id });
  store.saveAssistant(run.id, run.assistantId, "正在核查");
  store.finish(run.id, "completed");
  engine.orchestrator.onTaskRunFinished(root.id, "completed", "正在核查");
  const task = store.background.task(request.wokenTaskId);
  finishTaskWithReply(store, engine.orchestrator, task, peer.id, root.channelId, report);
  const returned = store.background.listSubtasksForMatter(root.id, false).find(t => t.assigneeAgentId === sender.id);
  assert.ok(returned.text.includes(report));
  assert.equal(returned.text.split("核查结论 A").length, 2);
  const prompt = engine.orchestrator.handoffPrompt(returned, sender.id, returned.text, () => "team_read_mail");
  assert.match(prompt, /尾部仍需复验/);
  assert.doesNotMatch(prompt, /中段原始记录/);
  assert.equal(engine.orchestrator.handoffPrompt(returned, peer.id, returned.text, () => "team_read_mail"), returned.text);
});

test("long requested actions stay intact for the recipient and are not re-echoed in receipt metadata", async t => {
  const { store, handoff } = setup(t);
  const receipt = await handoff("交接材料", { nextAction: report });
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 3000);
  const task = store.background.task(receipt.wokenTaskId);
  assert.ok(task.text.includes(report));
  const [mail] = store.workspace.listMail({ taskId: task.id });
  assert.equal(mail.metadata.nextAction, report);
  assert.ok(mail.body.includes(report));
});
