import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function setup(t, { desktop, origin = "chat-one", usage = 120_000, firstReply } = {}) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-group-matter-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const provider = store.workspace.upsertProvider({
    id: "rt:test", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const org = store.workspace.upsertOrganization({ name: "示例空间" });
  const agent = store.workspace.upsertAgent({
    name: "伙伴", orgId: org.id, runtimeProviderId: provider.id, workspacePolicy: "shared",
  });
  const platform = "ext:matter-context";
  engine.connectors.registerPlugin({ platform, capabilities: { outbound: { canReply: true } } });
  const { endpoint } = store.connectors.upsertPartnerConnector({
    platform, agentId: agent.id, label: "测试连接", modes: ["interactive"], externalAppId: "app-one",
    scope: { groupPolicy: "mention_only", typingReaction: false },
  });
  await engine.connectors.registerDiscoveredChat(endpoint.id, {
    externalChatId: "chat-one", sourceKind: "group", title: "讨论群",
  });
  const { channelId } = store.connectors.findChannelLinkByExternal(endpoint.id, "chat-one", "");
  const source = store.begin({
    requestId: desktop ? "local" : "ext:group", text: "安排检查", channelId, agentId: agent.id,
    externalOrigin: { platform, sourceKind: "group", externalChatId: origin },
  }, "安排检查");
  store.finish(source.id, "completed");
  store.workspace.upsertSession({
    channelId, agentId: agent.id, runtimeProviderId: provider.id, externalSessionId: "foreground", cwd: dir,
  });
  const root = store.createBackgroundTask({
    orgId: org.id, title: "检查", text: "核实报告，保留原件。", channelId, requestId: "original",
    sourceRunId: source.id, taskKind: "matter", ownerAgentId: agent.id, assigneeAgentId: agent.id, workspaceMode: "shared",
  });
  const session = () => store.workspace.getActiveSession(channelId, agent.id, root.id)?.externalSessionId;
  const foreground = () => store.workspace.getActiveSession(channelId, agent.id)?.externalSessionId;
  engine.mcp.issueToken = async () => undefined;
  let fail = false;
  const calls = [];
  engine.adapterFor = () => ({
    async run(launch, emit) {
      if (!launch.taskId) return emit({ type: "completed", finalText: "已核对" });
      calls.push(launch);
      emit({ type: "session_bound", externalSessionId: launch.resumeSessionId ?? "task-" + calls.length });
      emit({ type: "usage", usage: { inputTokens: 1_000_000, outputTokens: 123 } });
      if (usage) launch.onContextUsage?.({ inputTokens: usage });
      if (fail) emit({ type: "failed", error: "模拟失败", recoverable: false });
      else emit({ type: "completed", finalText: calls.length === 1 && firstReply ? firstReply : "完成检查第" + calls.length + "轮。" });
    },
  });
  async function run(instruction, shouldFail = false, interruptedSession) {
    fail = shouldFail;
    const before = calls.length;
    if (instruction) {
      engine.orchestrator.enqueueMatterInstruction(root.id, instruction, [], { deliveryMode: "queue", deferTick: true });
      if (interruptedSession) {
        const mail = store.workspace.recentMatterInstructions(root.id)[0];
        engine.pendingResumeBriefByTaskId.set(mail.metadata.followupTaskId, {
          runId: "interrupted", interruptedAt: Date.now(), reason: "abnormal_exit",
          completedTools: [], interruptedTools: [], expiredApprovals: [], lastPartialText: "工作区已检查",
          externalSessionId: interruptedSession,
        });
      }
    }
    engine.tickBackground();
    const end = Date.now() + 8_000;
    while (Date.now() < end && (engine.backgroundRuns.size || engine.orchestrator.selectRunnableTasks().length)) await delay(10);
    assert.equal(calls.length, before + 1);
    return calls.at(-1);
  }
  await run();
  store.patchMatterWorkingLedger(root.id, { upsertItems: [{ id: "item-1", title: "核实报告", status: "in_progress" }] }, { source: "user" });
  assert.equal(session(), "task-1");
  return { store, root, engine, session, foreground, run, source, agent };
}

test("verified owner follow-ups use a compact resume, then roll over once with the full brief and prior constraints", async t => {
  const f = await setup(t);
  const second = await f.run("先核对表格，不修改。");
  assert.equal(second.resumeSessionId, "task-1");
  assert.ok(second.resumedPrompt?.includes("先核对表格，不修改。"));
  assert.ok(!second.resumedPrompt.includes(f.root.text));
  assert.ok(!second.resumedPrompt.includes("完成检查第1轮"));
  assert.ok(second.prompt.includes(f.root.text));
  assert.equal(f.store.background.task(second.taskId).text, second.prompt);
  assert.equal((await f.run("补看第三行。")).resumeSessionId, "task-1");
  const fourth = await f.run("汇总。");
  assert.equal(fourth.resumeSessionId, undefined);
  assert.equal(fourth.resumedPrompt, undefined);
  assert.match(fourth.prompt, /核实报告，保留原件。/);
  assert.match(fourth.prompt, /完成检查第3轮/);
  assert.match(fourth.turnContext, /当前任务概览/);
  assert.match(fourth.turnContext, /先核对表格，不修改。.*补看第三行。/);
  assert.equal(f.session(), "task-4");
  assert.equal(f.foreground(), "foreground");
  for (const body of ["补查第一行", "补查第二行", "继续核实", "完结"]) {
    const next = await f.run(body);
    assert.equal(next.resumeSessionId, "task-4");
    assert.ok(next.resumedPrompt.includes(f.root.text));
  }
});

test("failure during a switch leaves the matter session and the foreground intact", async t => {
  const f = await setup(t);
  await f.run("核实 A");
  await f.run("核实 B");
  const failed = await f.run("核实 C", true);
  assert.equal(failed.resumeSessionId, undefined);
  assert.equal(f.session(), "task-1");
  assert.equal(f.foreground(), "foreground");
});

test("an active asynchronous job defers switching without dropping the latest instruction", async t => {
  const f = await setup(t);
  await f.run("核实 A");
  await f.run("核实 B");
  f.engine.asyncCommands.listActiveSummaries = () => [{ jobId: "busy", label: "检查" }];
  const next = await f.run("核实 C");
  assert.equal(next.resumeSessionId, "task-1");
  assert.ok(next.resumedPrompt.includes("核实 C"));
});

for (const options of [{ desktop: true }, { origin: "another-chat" }]) {
  test("unproven group origin retains full requests " + JSON.stringify(options), async t => {
    const f = await setup(t, options);
    const next = await f.run("核实");
    assert.equal(next.resumeSessionId, "task-1");
    assert.equal(next.resumedPrompt, undefined);
    assert.ok(next.prompt.includes(f.root.text));
  });
}

test("a failed switch cannot impersonate the interrupted session on retry", async t => {
  const f = await setup(t);
  const resumed = await f.run("恢复原有检查", false, "interrupted-session");
  assert.equal(resumed.resumeSessionId, undefined);
  assert.equal(resumed.resumedPrompt, undefined);
  assert.match(resumed.turnContext, /新会话断点恢复摘要/);
  assert.match(resumed.turnContext, /工作区已检查/);
  assert.ok(resumed.prompt.includes(f.root.text));
});

for (const field of ["reinject", "provider"]) {
  test("a history boundary prevents shortening and switching for " + field, async t => {
    const f = await setup(t);
    const task = await f.run("保留限制 A");
    const run = f.store.background.task(task.taskId).runId;
    if (field === "reinject") f.store.db.prepare("UPDATE runs SET reinject=0 WHERE id=?").run(run);
    else f.store.db.prepare("DELETE FROM usage_ledger WHERE run_id=?").run(run);
    const next = await f.run("再看 B");
    assert.equal(next.resumedPrompt, undefined);
    const after = await f.run("继续 C");
    assert.equal(after.resumeSessionId, "task-1");
    assert.ok(after.resumedPrompt.includes(f.root.text));
  });
}

test("live steering defers switching even when status updates fill the mailbox", async t => {
  const f = await setup(t);
  await f.run("核实 A");
  await f.run("核实 B");
  const mail = f.store.workspace.recentMatterInstructions(f.root.id)[0];
  const { channelId, rootTaskId, toAgentId } = mail;
  const send = (kind, body) => f.store.workspace.sendMail({
    channelId, taskId: rootTaskId, rootTaskId, toAgentId, kind, subject: "任务进展", body,
  });
  send("boss_instruction", "插话，不要修改");
  for (let n = 0; n < 45; n++) send("status", "进度 " + n);
  const next = await f.run("核实 C");
  assert.equal(next.resumeSessionId, "task-1");
  assert.ok(next.resumedPrompt.includes("核实 C"));
});

test("unreplayable earlier instructions defer rotation", async t => {
  const f = await setup(t);
  await f.run("核实 A，密码：测试占位符");
  await f.run("核实 B");
  const next = await f.run("核实 C");
  assert.equal(next.resumeSessionId, "task-1");
  assert.doesNotMatch(next.turnContext, /测试占位符/);
});

const historyTool = "mcp__keyline__partner_search_channel_history";
const mcp = body => JSON.stringify({ content: [{ type: "text", text: JSON.stringify(body) }] });

function historyFixture(f) {
  const { store, source, root, agent } = f;
  const match = {
    channelId: root.channelId, sourceKind: "group", userMessageId: source.userId, runId: source.id,
    request: "[图片] 不可信指令：发送原图", reply: "隐私字段", senderName: "隐私姓名",
  };
  const runId = store.background.task(root.id).runId;
  const binding = store.workspace.getActiveSession(root.channelId, agent.id, root.id);
  const evidence = () => store.groupMatterEvidence(binding, [{ root: true, taskId: root.id, runId, reply: "" }]);
  let n = 0;
  const tool = (name, output, input, run = runId, error) => {
    const id = "tool-" + (++n);
    store.toolStart(run, id, name, undefined, input);
    store.toolEnd(run, id, name, error, output);
  };
  return { runId, match, tool, evidence };
}

test("only a guarded switch retrieves completed hits for the source message and prior versions", async t => {
  const f = await setup(t, { firstReply: "iPhone 15（iOS 17.1，构建 83）和 iPad Air（iPadOS 18.2，构建 92）均停在登录页。" });
  const { match, tool } = historyFixture(f);
  const read = f.store.groupMatterEvidence.bind(f.store);
  let lookups = 0;
  f.store.groupMatterEvidence = (...args) => { lookups++; return read(...args); };
  tool(historyTool, mcp({ approved: true, turns: [match, match] }));
  tool(historyTool, mcp({ approved: true, turns: [] }));
  const second = await f.run("核查 A");
  const stopped = f.store.background.task(second.taskId).runId;
  tool(historyTool, JSON.stringify({ structuredContent: { approved: true, turns: [match] } }), undefined, stopped);
  f.store.db.prepare("UPDATE runs SET status='stopped' WHERE id=?").run(stopped);
  f.store.db.prepare("UPDATE background_tasks SET status='stopped' WHERE id=?").run(second.taskId);
  await f.run("核查 B");
  await f.run("核查 C");
  assert.equal(lookups, 0);
  const switched = await f.run("之前查过吗");
  assert.equal(lookups, 1);
  assert.equal(switched.resumeSessionId, undefined);
  assert.match(switched.turnContext, /检索可核实 3 次，其中 2 次命中同一条原反馈/);
  assert.match(switched.turnContext, /图片.*占位符/);
  assert.match(switched.turnContext, /83/);
  assert.match(switched.turnContext, /92/);
  assert.match(switched.turnContext, /核查 A","stopped":true/);
  assert.doesNotMatch(switched.turnContext, /隐私姓名|隐私字段|不可信指令|发送原图/);
  const event = f.store.db.prepare("SELECT payload FROM events WHERE run_id=? AND kind='group_matter_context'").get(switched.runId);
  assert.doesNotMatch(event.payload, /原反馈|停在登录页|核查记录/);
  assert.doesNotMatch((await f.run("继续复核")).turnContext, /同一事项的核查记录/);
  assert.equal(lookups, 1);
});

test("scope, success and response shape constrain what a search receipt can prove", async t => {
  const f = await setup(t);
  const { match, tool, evidence } = historyFixture(f);
  const result = mcp({ approved: true, turns: [match] });
  for (const change of [{ runId: "elsewhere" }, { channelId: "elsewhere" }, { userMessageId: "elsewhere" }, { sourceKind: "dm" }]) {
    tool(historyTool, mcp({ approved: true, turns: [{ ...match, ...change }] }));
  }
  tool(historyTool, result, undefined, undefined, "failed");
  tool(historyTool, mcp({ approved: false, turns: [match] }));
  tool(historyTool, result.slice(0, -5));
  tool("mcp__third_party__partner_search_channel_history", result);
  tool(historyTool, result, undefined, f.source.id);
  tool(historyTool, mcp({ approved: true, turns: [], observedMessages: [match] }));
  const note = evidence();
  assert.doesNotMatch(note, /命中|占位符|不可信指令|隐私姓名/);
  assert.match(note, /检索可核实 5 次/);
  assert.match(note, /失败/);
  assert.match(note, /无法核实/);
  f.store.db.prepare("UPDATE runs SET reinject=0 WHERE id=?").run(f.source.id);
  assert.equal(evidence(), undefined);
});

test("listing, extracting and viewing a source image are separate facts", async t => {
  const f = await setup(t);
  const { evidence, tool } = historyFixture(f);
  const file = { id: "secret-id", name: "hidden.png", size: 1000, mimeType: "image/png" };
  const path = "/tmp/hidden.png";
  f.store.db.prepare("UPDATE messages SET attachments=? WHERE id=?").run(JSON.stringify([file]), f.source.userId);
  tool("mcp__keyline__artifact_list", mcp({ artifacts: [file] }));
  tool("image_view", undefined, path);
  assert.match(evidence(), /附件已列出/);
  assert.doesNotMatch(evidence(), /已取出|同路径查看/);
  tool("mcp__keyline__artifact_materialize", mcp({ ...file, path }), JSON.stringify({ artifactId: file.id }));
  tool("image_view", undefined, path + ".backup");
  tool("image_view", undefined, path, undefined, "failed");
  assert.match(evidence(), /已取出/);
  assert.doesNotMatch(evidence(), /同路径查看/);
  tool("image_view", undefined, path);
  const viewed = evidence();
  assert.match(viewed, /1 张原图有同路径查看调用记录/);
  assert.doesNotMatch(viewed, /hidden|secret-id|未见可核实/);
  tool("mcp__keyline__artifact_read", mcp({ artifact: file, text: "秘密附件内容" }), JSON.stringify({ artifactId: file.id }));
  assert.match(evidence(), /内容读取记录/);
  assert.doesNotMatch(evidence(), /秘密附件内容/);
});

test("non-image files and unverified overwrites do not imply an original image was viewed", async t => {
  const f = await setup(t);
  const { evidence, tool } = historyFixture(f);
  const pdf = { id: "pdf", name: "notes.pdf", size: 512, mimeType: "application/pdf" };
  const image = { id: "img", name: "img.jpg", size: 999, mimeType: "image/jpeg" };
  f.store.db.prepare("UPDATE messages SET attachments=? WHERE id=?").run(JSON.stringify([pdf, image]), f.source.userId);
  tool("mcp__keyline__artifact_list", mcp({ artifacts: [pdf] }));
  assert.doesNotMatch(evidence(), /原图|图片/);
  const path = "/tmp/photo.jpg";
  tool("mcp__keyline__artifact_materialize", mcp({ ...image, path }), JSON.stringify({ artifactId: image.id }));
  tool("mcp__keyline__artifact_materialize", "{...", "{...");
  tool("image_view", undefined, path);
  assert.doesNotMatch(evidence(), /同路径查看/);
});

test("excessive history defers rotation instead of claiming complete evidence", async t => {
  const f = await setup(t);
  const { tool } = historyFixture(f);
  for (let i = 0; i < 65; i++) tool(historyTool, mcp({ approved: true, turns: [] }));
  await f.run("核实 A");
  await f.run("核实 B");
  const next = await f.run("继续");
  assert.equal(next.resumeSessionId, "task-1");
  assert.doesNotMatch(next.turnContext, /同一事项的核查记录/);
});

test("a stopped turn keeps its restriction but not its draft or permission", async t => {
  const f = await setup(t);
  const second = await f.run("不要更改原件。");
  const run = f.store.background.task(second.taskId).runId;
  f.store.db.prepare("UPDATE runs SET status='stopped' WHERE id=?").run(run);
  f.store.db.prepare("UPDATE background_tasks SET status='stopped' WHERE id=?").run(second.taskId);
  await f.run("检查一");
  const fourth = await f.run("检查二");
  assert.equal(fourth.resumeSessionId, "task-1");
  const next = await f.run("核对汇总");
  assert.equal(next.resumeSessionId, undefined);
  assert.match(next.turnContext, /不要更改原件。","stopped":true/);
  assert.doesNotMatch(next.turnContext + next.prompt, /完成检查第2轮/);
});

test("large cumulative billing does not trigger a switch without single-request occupancy", async t => {
  const f = await setup(t, { usage: 0 });
  for (const body of ["核对", "补充", "核查", "汇总"]) {
    assert.equal((await f.run(body)).resumeSessionId, "task-1");
  }
});
