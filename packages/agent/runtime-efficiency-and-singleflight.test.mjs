import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_MATTER_RELAY_MAX_HOPS, formatRelayHopGuidance } from "./matter-relay.ts";
import {
  AcpLocalAdapter,
  BUILTIN_CLI_PRESETS,
  buildCliProcessArgs,
  clearCliInteractiveProtocolCache,
} from "./runtime-adapter.ts";
import { detectRateLimitFromErrorText } from "./runtime-quota.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-runtime-eff-"));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

async function waitUntil(fn, timeoutMs = 8_000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function startRunForTask(store, task, agentId, channelId) {
  return store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
}

test("selectRunnableTasks enforces single-flight per (Matter, Agent) across subtasks/reviews while preserving cross-agent and cross-matter parallelism", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "并发护栏组织", mission: "验证同任务同伙伴单飞" });
  const orgRev = engine.handle("organization_upsert", { name: "复核隔离工作区", mission: "独立复核" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, name: "开发工程师", description: "主力开发" });
  const reviewer = engine.handle("agent_upsert", { orgId: orgRev.id, name: "代码审查", description: "独立审查" });

  const matterA = engine.handle("matter_create", {
    orgId: org.id,
    title: "任务 A",
    text: "实现功能 A",
    ownerAgentId: dev.id,
  });
  const matterB = engine.handle("matter_create", {
    orgId: org.id,
    title: "任务 B",
    text: "实现功能 B",
    ownerAgentId: dev.id,
  });

  // Mark matterA root completed, then enqueue TWO relay subtasks for dev AND one review for reviewer on matterA
  const rootRunA = startRunForTask(store, matterA.task, dev.id, matterA.task.channelId);
  store.finish(rootRunA.id, "completed");

  const devSub1 = store.createBackgroundTask({
    orgId: org.id,
    requestId: "relay:revision:sub1",
    title: "修改：第一轮整改",
    text: "修复问题 1",
    channelId: matterA.task.channelId,
    assigneeAgentId: dev.id,
    parentTaskId: matterA.task.id,
    rootTaskId: matterA.task.id,
    taskKind: "subtask",
  });
  const devSub2 = store.createBackgroundTask({
    orgId: org.id,
    requestId: "relay:revision:sub2",
    title: "修改：第二轮整改",
    text: "修复问题 2",
    channelId: matterA.task.channelId,
    assigneeAgentId: dev.id,
    parentTaskId: matterA.task.id,
    rootTaskId: matterA.task.id,
    taskKind: "subtask",
  });
  const revTask = store.createBackgroundTask({
    orgId: org.id,
    requestId: "independent-review:rev1",
    title: "独立复核：任务 A",
    text: "复核任务 A",
    channelId: matterA.task.channelId,
    assigneeAgentId: reviewer.id,
    parentTaskId: matterA.task.id,
    rootTaskId: matterA.task.id,
    taskKind: "review",
  });

  const batch1 = engine.orchestrator.selectRunnableTasks();
  const batch1Ids = new Set(batch1.map((x) => x.task.id));

  // Matter A dev gets strictly 1 turn (devSub1), reviewer runs in parallel on Matter A,
  // and dev's Matter B runs in parallel!
  assert.equal(batch1Ids.has(devSub1.id), true, "first dev subtask on Matter A must run");
  assert.equal(batch1Ids.has(devSub2.id), false, "second dev subtask on Matter A must wait behind devSub1");
  assert.equal(batch1Ids.has(revTask.id), true, "different agent (reviewer) on Matter A can still run in parallel");
  assert.equal(batch1Ids.has(matterB.task.id), true, "same agent (dev) on distinct Matter B can run in parallel");

  // Once devSub1 is running, neither devSub2 nor a new dev followup on Matter A may start concurrently
  const sub1Run = startRunForTask(store, devSub1, dev.id, matterA.task.channelId);
  engine.handle("matter_instruct", { taskId: matterA.task.id, instruction: "追加一点说明" });

  const whileRunning = engine.orchestrator.selectRunnableTasks();
  assert.equal(
    whileRunning.some((x) => x.task.rootTaskId === matterA.task.id && (x.task.assigneeAgentId ?? dev.id) === dev.id),
    false,
    "while devSub1 is active on Matter A, neither devSub2 nor dev followup may start",
  );

  // After devSub1 finishes, devSub2 becomes runnable
  store.finish(sub1Run.id, "completed");
  const afterSub1 = engine.orchestrator.selectRunnableTasks();
  const afterDevTasksOnA = afterSub1.filter(
    (x) => x.task.rootTaskId === matterA.task.id && (x.task.assigneeAgentId ?? dev.id) === dev.id,
  );
  assert.equal(afterDevTasksOnA.length, 1, "exactly one next dev turn on Matter A may start after devSub1 finishes");
});

test("planned restart and abnormal-exit resume skip already-handed-off relay parents instead of forking twin chains", async (t) => {
  const dir = tempDir(t);
  const store1 = new AgentStore(dir);
  const engine1 = new AgentEngine(store1, async () => ({}), () => {});

  const org = engine1.handle("organization_upsert", { name: "重启去重团队", mission: "验证交接父步骤不重复复活" });
  const orgRev = engine1.handle("organization_upsert", { name: "重启复核工作区", mission: "独立审查" });
  const dev = engine1.handle("agent_upsert", { orgId: org.id, name: "开发工程师", description: "主力开发" });
  const reviewer = engine1.handle("agent_upsert", { orgId: orgRev.id, name: "代码审查", description: "独立审查" });

  const matter = engine1.handle("matter_create", {
    orgId: org.id,
    title: "审核边界改造",
    text: "实现内容审核边界改造",
    ownerAgentId: dev.id,
  });
  const rootRun = startRunForTask(store1, matter.task, dev.id, matter.task.channelId);
  store1.finish(rootRun.id, "completed");

  // Reviewer task starts running, calls team_handoff (spawning devChild), and before reviewer exits
  // the app enters planned restart -> BOTH reviewer and devChild become interrupted!
  const reviewTask = store1.createBackgroundTask({
    orgId: org.id,
    requestId: "independent-review:r1",
    title: "独立复核：审核边界改造",
    text: "复核 MR",
    channelId: matter.task.channelId,
    assigneeAgentId: reviewer.id,
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "review",
  });
  startRunForTask(store1, reviewTask, reviewer.id, matter.task.channelId);

  const devChild = store1.createBackgroundTask({
    orgId: org.id,
    requestId: "relay:revision:child1",
    title: "修改：修复审核边界",
    text: "按复核意见整改",
    channelId: matter.task.channelId,
    assigneeAgentId: dev.id,
    parentTaskId: reviewTask.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
  });
  startRunForTask(store1, devChild, dev.id, matter.task.channelId);

  // Capture planned restart checkpoint while BOTH reviewTask and devChild are running
  engine1.preparePlannedRestart({
    reason: "update_restart",
    autoResume: true,
    preserveAsyncCommands: false,
  });
  // Manually mark both runs interrupted (simulating shutdown completion)
  const rRev = store1.background.findTask(reviewTask.id);
  const rDev = store1.background.findTask(devChild.id);
  if (rRev?.runId) store1.finish(rRev.runId, "interrupted", "平滑更新重启");
  if (rDev?.runId) store1.finish(rDev.runId, "interrupted", "平滑更新重启");

  engine1.close();
  store1.close();

  // Boot 2: auto-resume must mark reviewTask completed (superseded) and ONLY re-queue devChild!
  const store2 = new AgentStore(dir);
  const engine2 = new AgentEngine(store2, async () => ({}), () => {});
  t.after(() => {
    engine2.close();
    store2.close();
  });

  await waitUntil(() => {
    const revAfter = store2.background.findTask(reviewTask.id);
    const devAfter = store2.background.findTask(devChild.id);
    return revAfter?.status === "completed" && devAfter?.status === "queued";
  });

  assert.equal(
    store2.background.findTask(reviewTask.id)?.status,
    "completed",
    "already-handed-off reviewer parent must be superseded as completed, never re-run",
  );
  assert.equal(
    store2.background.findTask(devChild.id)?.status,
    "queued",
    "only the downstream dev relay child should be resumed",
  );
});

test("AcpLocalAdapter serializes concurrent runs targeting the same resumeSessionId", async (t) => {
  const dir = tempDir(t);
  const tracePath = join(dir, "acp-trace.jsonl");
  const mockAcp = join(dir, "mock-acp.mjs");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const tracePath = ${JSON.stringify(tracePath)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === "session/prompt") {
    const label = String(msg.params?.prompt?.[0]?.text || "").includes("FIRST") ? "FIRST" : "SECOND";
    appendFileSync(tracePath, JSON.stringify({ event: "start", label, pid: process.pid }) + "\\n");
    setTimeout(() => {
      appendFileSync(tracePath, JSON.stringify({ event: "end", label, pid: process.pid }) + "\\n");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done:" + label } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 120);
  }
});
`, { mode: 0o755 });

  const adapter = new AcpLocalAdapter();
  t.after(() => adapter.dispose());

  const provider = {
    id: "rt:mock-acp",
    name: "Mock ACP",
    kind: "acp_local",
    command: mockAcp,
    config: { args: [] },
    available: true,
    createdAt: 0,
    updatedAt: 0,
  };
  const agent = {
    id: "agent:dev",
    slug: "dev",
    name: "Dev",
    description: "",
    avatar: { icon: "sparkles" },
    runtimeProviderId: provider.id,
    systemPrompt: "",
    workspacePolicy: "shared",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
    memoryMode: "private_only",
    maxConcurrency: 1,
    isBuiltin: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
  };

  const makeReq = (id, prompt) => ({
    runId: id,
    channelId: "ch:1",
    agent,
    provider,
    cwd: dir,
    prompt,
    systemContext: "",
    attachments: [],
    taskDir: dir,
    resumeSessionId: "shared-acp-sess-1",
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });

  const results = [];
  const failures = [];
  await Promise.all([
    adapter.run(makeReq("run-1", "FIRST"), (ev) => {
      if (ev.type === "completed") results.push(ev.finalText);
      if (ev.type === "failed") failures.push(ev.error);
      if (ev.type === "cli_log" && ev.stream === "stderr") failures.push(`stderr:${ev.line}`);
    }),
    adapter.run(makeReq("run-2", "SECOND"), (ev) => {
      if (ev.type === "completed") results.push(ev.finalText);
      if (ev.type === "failed") failures.push(ev.error);
      if (ev.type === "cli_log" && ev.stream === "stderr") failures.push(`stderr:${ev.line}`);
    }),
  ]);
  assert.deepEqual(failures.filter((f) => !f.includes("[acp] 同一会话已有活跃执行")), [], `unexpected ACP failures: ${failures.join(" | ")}`);

  const events = readFileSync(tracePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.length, 4);
  // Strict serialization: FIRST ends before SECOND starts, and both reuse the same warm ACP process!
  assert.equal(events[0].event, "start");
  assert.equal(events[1].event, "end");
  assert.equal(events[1].label, events[0].label);
  assert.equal(events[2].event, "start");
  assert.equal(events[3].event, "end");
  assert.equal(events[0].pid, events[2].pid, "queued second turn must reuse the warm ACP worker");
  assert.deepEqual(results.sort(), ["done:FIRST", "done:SECOND"]);
});

test("quick runtime enters quota cooldown on RESOURCE_EXHAUSTED (429) and circuit-breaks auto_approve to 0ms baseline fallback", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-runtime-eff-");
  trackChildProcesses(t, dir, onCleanup);
  const countFile = join(dir, "counts.json");
  writeFileSync(countFile, JSON.stringify({ quickCalls: 0 }));

  // Verify rate-limit detector recognizes agy RESOURCE_EXHAUSTED + reset duration
  const rl = detectRateLimitFromErrorText(
    "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models. Resets in 99h2m3s.",
    1_700_000_000_000,
  );
  assert.ok(rl, "must detect RESOURCE_EXHAUSTED quota error");
  assert.ok(rl.resetsAt && rl.resetsAt > 1_700_000_000_000 + 98 * 3600_000);

  // Verify agy quickMode injects --effort low and --disable-slash-commands
  const agyQuickArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/agy",
    provider: {
      id: "rt:agy",
      name: "Antigravity CLI",
      kind: "cli_process",
      preset: "agy",
      command: "/usr/local/bin/agy",
      config: BUILTIN_CLI_PRESETS.agy.config,
      available: true,
      createdAt: 0,
      updatedAt: 0,
    },
    cfg: BUILTIN_CLI_PRESETS.agy.config,
    vars: { cwd: dir, taskDir: dir, briefFile: "", prompt: "hello", model: "", sessionId: "", runId: "r1", channelId: "c1", agentId: "a1" },
    useResume: false,
    safetyMode: "readonly",
    quickMode: true,
  });
  assert.equal(agyQuickArgs.includes("--effort"), true);
  assert.equal(agyQuickArgs[agyQuickArgs.indexOf("--effort") + 1], "low");
  assert.equal(agyQuickArgs.includes("--disable-slash-commands"), true);

  const ephSecretPath = join(dir, "cb-ephemeral.secret");
  const mockAgy = join(dir, process.platform === "win32" ? "agy.mjs" : "agy");
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const countFile = ${JSON.stringify(countFile)};

if (args.includes("--help")) {
  process.stderr.write("Available subcommands:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n");
  process.exit(0);
}

if (!args.includes("acp")) {
  const data = JSON.parse(readFileSync(countFile, "utf8"));
  data.quickCalls += 1;
  writeFileSync(countFile, JSON.stringify(data));
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      status: "ERROR",
      response: "",
      error: "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 99h2m3s.",
    },
  }) + "\\n");
  process.stderr.write("error: Third-party quota reached. Resets in 99h2m3s.\\n");
  process.exit(3);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let promptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-cb-sess" } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    const text = (msg.params?.prompt || []).map((p) => p.text || "").join("\\n");
    const eph = ${JSON.stringify(ephSecretPath)};
    const cmd = text.includes("CMD_2")
      ? "npm run lint -- " + eph
      : text.includes("CMD_3")
        ? "npm run typecheck -- " + eph
        : "npm test -- " + eph;
    send({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        toolCall: { title: "Run " + cmd, kind: "execute", rawInput: { CommandLine: cmd } },
        options: [
          { optionId: "once_opt", kind: "allow_once" },
          { optionId: "deny_opt", kind: "reject_once" },
        ],
      },
    });
  } else if (msg.id === "perm-1" && promptId !== null) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(msg.result?.outcome) } } },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  onCleanup(clearCliInteractiveProtocolCache);

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: mockAgy,
    config: BUILTIN_CLI_PRESETS.agy.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:dev",
    slug: "dev",
    name: "开发工程师",
    runtimeProviderId: provider.id,
    executionSafetyMode: "auto_approve",
  });
  const ch = engine.handle("channel_create", { kind: "team", title: "熔断测试", primaryAgentId: agent.id });
  engine.recordAuthorizedEphemeralSecrets(`channel:${ch.id}`, { token: ephSecretPath }, "熔断测试凭据", 600);

  const runTurn = async (reqId, text) => {
    const sent = engine.handle("send", { requestId: reqId, channelId: ch.id, text });
    const snap = await waitUntil(() => {
      const s = engine.handle("snapshot", { channelId: ch.id });
      const r = s.runs.find((x) => x.id === sent.runId);
      return r && r.status !== "running" ? s : null;
    });
    const run = snap.runs.find((x) => x.id === sent.runId);
    assert.equal(run.status, "completed", run.error);
    return JSON.parse(snap.messages.at(-1).text);
  };

  // Turn 1 hits 429 -> records quota cooldown -> falls back to local baseline allow
  assert.deepEqual(await runTurn("q-1", "CMD_1"), { outcome: "selected", optionId: "once_opt" });
  const callsAfter1 = JSON.parse(readFileSync(countFile, "utf8")).quickCalls;
  assert.equal(callsAfter1, 1);

  // Turns 2 and 3 MUST short-circuit at 0ms during cooldown without spawning quick CLI again!
  assert.deepEqual(await runTurn("q-2", "CMD_2"), { outcome: "selected", optionId: "once_opt" });
  assert.deepEqual(await runTurn("q-3", "CMD_3"), { outcome: "selected", optionId: "once_opt" });
  const callsAfter3 = JSON.parse(readFileSync(countFile, "utf8")).quickCalls;
  assert.equal(callsAfter3, 1, "subsequent commands during quota cooldown must NOT spawn quick CLI repeatedly");
});

test("relay guidance improves holistic review/revision discipline without reducing maxHops", () => {
  assert.equal(DEFAULT_MATTER_RELAY_MAX_HOPS, 10);

  const reviewGuide = formatRelayHopGuidance({
    hop: 1,
    maxHops: DEFAULT_MATTER_RELAY_MAX_HOPS,
    intent: "review",
    fromAgentName: "开发工程师",
  });
  assert.match(reviewGuide, /首轮列全实质问题.*复验聚焦上次问题/);
  assert.match(reviewGuide, /只要求检查时不改成果、不转派返工/);

  const revisionGuide = formatRelayHopGuidance({
    hop: 2,
    maxHops: DEFAULT_MATTER_RELAY_MAX_HOPS,
    intent: "revision",
    fromAgentName: "代码审查",
  });
  assert.match(revisionGuide, /仅修正用户明确授权的问题.*通盘检查同类路径/);
});
