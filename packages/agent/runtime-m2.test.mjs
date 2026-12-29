import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";

async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

test("runs local CLI agent with zero API key, binds/resumes session, collects output artifacts and streams logs", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m2-");
  trackChildProcesses(t, dir, onCleanup);
  const cliScript = join(dir, "mock-codex.mjs");
  writeFileSync(cliScript, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
const resumedIdx = args.indexOf("--resume-id");
const resumed = resumedIdx >= 0 ? args[resumedIdx + 1] : null;
const sid = resumed || "codex-thread-999";
console.log(JSON.stringify({ type: "thread.started", thread_id: sid }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: resumed ? "已续聊:" + resumed : "首轮完成:" + (input.includes("生成方案") ? "OK" : "MISS") } }));
if (process.env.KEYLINE_OUTPUT_DIR) {
  writeFileSync(join(process.env.KEYLINE_OUTPUT_DIR, "deck.md"), "# 季度方案\\n- 第一页\\n");
}
`, { mode: 0o755 });
  chmodSync(cliScript, 0o755);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:mock-codex",
    name: "Mock Codex",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: {
      argsTemplate: [cliScript],
      resumeArgsTemplate: [cliScript, "--resume-id", "{{sessionId}}"],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
    available: true,
  });

  const agent = engine.handle("agent_upsert", {
    id: "agent:local-ppt",
    slug: "local-ppt",
    name: "本地 PPT 助手",
    runtimeProviderId: provider.id,
    workspacePolicy: "isolated_dir",
  });
  const channel = engine.handle("channel_create", {
    kind: "team",
    title: "本地 PPT 频道",
    primaryAgentId: agent.id,
  });

  // Turn 1: NO `connection` / API key passed at all!
  const turn1 = engine.handle("send", {
    requestId: "m2-cli-1",
    channelId: channel.id,
    text: "请帮我生成方案",
  });
  const snap1 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: channel.id });
    const r = s.runs.find((x) => x.id === turn1.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap1.runs[0].status, "completed", snap1.runs[0].error);
  assert.equal(snap1.runs[0].externalSessionId, "codex-thread-999");
  assert.equal(snap1.messages.at(-1).text, "首轮完成:OK");
  assert.ok(snap1.runs[0].artifacts.some((a) => a.name === "deck.md"), "outputs/ files must auto-publish as artifacts");

  const logs = engine.handle("run_logs", { runId: turn1.runId });
  assert.ok(logs.length >= 2);

  // Turn 2: automatically passes --resume-id codex-thread-999
  const turn2 = engine.handle("send", {
    requestId: "m2-cli-2",
    channelId: channel.id,
    text: "继续细化第二页",
  });
  const snap2 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: channel.id });
    const r = s.runs.find((x) => x.id === turn2.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap2.runs[1].status, "completed", snap2.runs[1].error);
  assert.equal(snap2.messages.at(-1).text, "已续聊:codex-thread-999");
});

test("runs a task through AcpLocalAdapter and routes permission requests through ApprovalGate", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m2-");
  trackChildProcesses(t, dir, onCleanup);
  const acpScript = join(dir, "mock-acp.mjs");
  writeFileSync(acpScript, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let waitingPromptId = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-77" } });
  } else if (msg.method === "session/prompt") {
    waitingPromptId = msg.id;
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ACP开始..." } } } });
    send({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        toolCall: { title: "执行敏感清理命令" },
        options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "deny_1", kind: "reject_once" }]
      }
    });
  } else if (msg.id === "perm-1" && waitingPromptId !== null) {
    const chosen = msg.result?.outcome?.optionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "权限结果:" + chosen } } } });
    send({ jsonrpc: "2.0", id: waitingPromptId, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:mock-acp",
    name: "Mock ACP",
    kind: "acp_local",
    preset: "acp",
    command: process.execPath,
    config: { args: [acpScript] },
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:acp-worker",
    slug: "acp-worker",
    name: "ACP 专家",
    runtimeProviderId: provider.id,
  });
  const channel = engine.handle("channel_create", {
    kind: "direct",
    title: "ACP 频道",
    primaryAgentId: agent.id,
  });

  const { task } = await engine.handle("matter_create", {
    requestId: "m2-acp-1",
    channelId: channel.id,
    ownerAgentId: agent.id,
    autoTitle: false,
    text: "请跑 ACP 测试",
  });

  // Wait for the permission request to hit Keyline's approval_requests table!
  const pendingApproval = await waitUntil(() => {
    const list = engine.handle("approvals_list", { channelId: channel.id, status: "pending" });
    return list[0] ?? null;
  });
  assert.equal(pendingApproval.title, "执行敏感清理命令");
  assert.equal(pendingApproval.taskId, task.id);

  // Approve it — ACP child process should immediately receive allow_1 and finish!
  engine.handle("approval_resolve", { approvalId: pendingApproval.id, status: "approved", note: "允许" });

  const completed = await waitUntil(() => {
    const current = store.backgroundDetail(task.id).task;
    return current.status !== "queued" && current.status !== "running" ? current : null;
  });
  assert.equal(completed.status, "completed", completed.error);
  assert.equal(completed.result.text, "ACP开始...权限结果:allow_1");
  assert.equal(store.workspace.getActiveSession(channel.id, agent.id, task.id)?.externalSessionId, "acp-sess-77");
});

test("private partner chat answers quick questions and routes actual work to one authorized task", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-private-chat-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const org = store.workspace.upsertOrganization({ name: "设计工作室" });
  const provider = store.workspace.upsertProvider({
    id: "rt:private-chat-test", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const partner = store.workspace.upsertAgent({ name: "看板搭档", orgId: org.id, runtimeProviderId: provider.id });
  const channel = store.workspace.ensureAgentDirectChannel(partner);
  const launches = [];
  const question = "这类看板先核对什么？";
  const work = "用附件整理本周库存看板，保存一份可交付的版本。";
  let deniedWrite, handoff, repeatHandoff;

  engine.adapterFor = () => ({
    async run(launch, emit) {
      launches.push(launch);
      const post = async (name, args) => {
        const response = await fetch(launch.mcpEndpoint.url, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${launch.mcpEndpoint.token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        return response.json();
      };
      if (launch.taskId) {
        writeFileSync(join(launch.outputsDir, "inventory-report.txt"), "库存看板交付");
        emit({ type: "completed", finalText: "看板已整理。" });
        return;
      }
      if (launch.prompt === question) {
        emit({ type: "completed", finalText: "先核对数据来源和更新时间。" });
        return;
      }
      const blocked = await post("artifact_publish", { outputPath: "outside-task.txt" });
      assert.equal(blocked.result?.isError, true);
      deniedWrite = JSON.parse(blocked.result.content[0].text).error;
      const args = { title: "整理库存看板", brief: "核对原始数据后保存库存报告。" };
      handoff = JSON.parse((await post("matter_create", args)).result.content[0].text);
      repeatHandoff = JSON.parse((await post("matter_create", args)).result.content[0].text);
      writeFileSync(join(launch.outputsDir, "outside-task.txt"), "模拟自定义引擎直接写入");
      emit({ type: "completed", finalText: `已创建[任务](${handoff.taskLink})。` });
    },
  });

  const send = (requestId, text, attachments) => engine.handle("send", {
    requestId, text, channelId: channel.id, attachments, executionSafetyMode: "workspace_write",
  });
  const finishChat = runId => waitUntil(() => {
    const snapshot = engine.handle("snapshot", { channelId: channel.id });
    const run = snapshot.runs.find(entry => entry.id === runId);
    return run && run.status !== "running" ? { run, snapshot } : null;
  });
  const quick = await finishChat(send("quick", question).runId);
  assert.equal(quick.run.status, "completed", quick.run.error);
  assert.equal(quick.snapshot.messages.at(-1)?.text, "先核对数据来源和更新时间。");
  assert.equal(launches.length, 1);
  assert.equal(store.findBackgroundRequest(`chat-matter:${quick.run.id}`), undefined);
  assert.equal(launches[0].executionSafetyMode, "readonly");
  assert.match(launches[0].systemContext, /伙伴私聊/);

  const requested = await finishChat(send("perform", work, [
    { name: "source.csv", mimeType: "text/csv", base64: Buffer.from("商品,库存\nA,3").toString("base64") },
  ]).runId);
  assert.equal(requested.run.status, "completed", requested.run.error);
  assert.match(deniedWrite, /无权调用/);
  assert.equal(requested.run.artifacts.some(artifact => artifact.name === "outside-task.txt"), false);
  assert.equal(handoff.ownerAgentId, partner.id);
  assert.equal(handoff.matterId, repeatHandoff.matterId);
  const task = await waitUntil(() => {
    const current = store.backgroundDetail(handoff.matterId).task;
    return current.status === "completed" ? current : null;
  });
  assert.equal(task.sourceRunId, requested.run.id);
  assert.equal(task.executionSafetyMode, "workspace_write");
  assert.deepEqual(task.attachmentIds, store.getRunSubmissionMeta(requested.run.id).artifacts.map(({ id }) => id));
  const workLaunches = launches.filter(launch => launch.taskId);
  assert.equal(workLaunches.length, 1);
  assert.equal(workLaunches[0].taskId, task.id);
  assert.equal(workLaunches[0].executionSafetyMode, "workspace_write");
  assert.ok(store.getMatterXray(task.id).artifacts.some(artifact => artifact.name === "inventory-report.txt"));
});

test("auto-selects git worktree or isolated dir under isolated_dir policy and runs concurrent background local CLI tasks", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m2-");
  trackChildProcesses(t, dir, onCleanup);
  const repo = join(dir, "repo");
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@keyline.dev"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.name", "Keyline"], { stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });

  // 1) isolated_dir on a Git repository automatically uses a lightweight detached worktree
  const autoGit = await prepareExecutionWorkspace({
    dataDir: join(dir, "data"),
    runId: "auto-git-1",
    policy: "isolated_dir",
    baseCwd: repo,
    briefMarkdown: "# Brief",
    attachments: [],
  });
  assert.equal(autoGit.usedWorktree, true);
  assert.ok(existsSync(join(autoGit.cwd, "README.md")));
  await autoGit.cleanup();
  assert.equal(existsSync(autoGit.cwd), false);

  // 2) isolated_dir on a plain non-Git folder uses a clean isolated work directory
  const plainDir = join(dir, "plain-docs");
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, "notes.md"), "plain doc\n");
  const autoPlain = await prepareExecutionWorkspace({
    dataDir: join(dir, "data"),
    runId: "auto-plain-1",
    policy: "isolated_dir",
    baseCwd: plainDir,
    briefMarkdown: "# Plain Brief",
    attachments: [],
  });
  assert.equal(autoPlain.usedWorktree, false);
  assert.ok(existsSync(autoPlain.cwd));
  assert.notEqual(autoPlain.cwd, plainDir);

  // 3) legacy git_worktree alias continues to work identically for backward compatibility
  const legacyWt = await prepareExecutionWorkspace({
    dataDir: join(dir, "data"),
    runId: "wt-run-1",
    policy: "git_worktree",
    baseCwd: repo,
    briefMarkdown: "# Brief",
    attachments: [],
  });
  assert.equal(legacyWt.usedWorktree, true);
  assert.ok(existsSync(join(legacyWt.cwd, "README.md")));
  await legacyWt.cleanup();
  assert.equal(existsSync(legacyWt.cwd), false);

  // 4) shared policy operates directly on the target directory
  const sharedWs = await prepareExecutionWorkspace({
    dataDir: join(dir, "data"),
    runId: "shared-run-1",
    policy: "shared",
    baseCwd: repo,
    briefMarkdown: "# Shared Brief",
    attachments: [],
  });
  assert.equal(sharedWs.usedWorktree, false);
  assert.equal(sharedWs.cwd, repo);

  // Concurrent local CLI tasks (2 tasks running simultaneously)
  const slowCli = join(dir, "slow-cli.mjs");
  writeFileSync(slowCli, `#!/usr/bin/env node
setTimeout(() => { console.log("DONE:" + process.env.KEYLINE_TASK_ID); }, 180);
`, { mode: 0o755 });

  const store = new AgentStore(join(dir, "agent-data"));
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:slow-cli",
    name: "Slow CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [slowCli], promptMode: "stdin", outputMode: "plain_text" },
    available: true,
  });
  const worker = engine.handle("agent_upsert", {
    id: "agent:parallel-worker",
    slug: "parallel-worker",
    name: "并发执行员",
    runtimeProviderId: provider.id,
    maxConcurrency: 2,
  });

  const t1 = engine.handle("background_submit", { requestId: "par-1", title: "并行1", text: "job 1", assigneeAgentId: worker.id });
  const t2 = engine.handle("background_submit", { requestId: "par-2", title: "并行2", text: "job 2", assigneeAgentId: worker.id });

  const bothRunning = await waitUntil(() => {
    const s1 = store.backgroundDetail(t1.id, false).task.status;
    const s2 = store.backgroundDetail(t2.id, false).task.status;
    return s1 === "running" && s2 === "running";
  });
  assert.equal(bothRunning, true, "Both local CLI tasks should execute concurrently");

  await waitUntil(() =>
    store.backgroundDetail(t1.id, false).task.status === "completed" &&
    store.backgroundDetail(t2.id, false).task.status === "completed");
});
