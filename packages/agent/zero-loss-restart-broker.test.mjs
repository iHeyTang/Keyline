import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import {
  buildInterruptedResumeTurnContext,
  DEFAULT_SECRETARY_CHANNEL_ID,
} from "./protocol.ts";
import { AcpLocalAdapter } from "./runtime-adapter.ts";
import { RuntimeBrokerClient } from "./runtime-broker-client.ts";
import { RuntimeBrokerServer } from "./runtime-broker-server.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import {
  captureWorkspaceGitStatusSummary,
  prepareExecutionWorkspace,
} from "./workspace-isolation.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";

function tempDir(t, prefix = "keyline-zero-loss-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function waitUntil(predicate, timeoutMs = 10_000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      try {
        const val = predicate();
        if (val) {
          resolve(val);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

async function closeTestEngine(engine) {
  // close() starts its own shutdown without awaiting it. Finish the RPC first
  // so two shutdown requests never race for the same closing socket.
  await engine.brokerClient?.shutdownAll();
  engine.close();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function httpPostJson(url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: data });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

test("Phase 1: task-scoped worktreeKey reuses the exact worktree cwd and preserves uncommitted edits across retries/restarts", async (t) => {
  const root = tempDir(t, "keyline-wt-reuse-");
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@keyline.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Keyline Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

  // Run 1 prepares a task-scoped worktree and leaves uncommitted work on disk.
  const ws1 = await prepareExecutionWorkspace({
    dataDir,
    runId: "run-attempt-1",
    worktreeKey: "matter-task-42",
    baseCwd: repoDir,
    policy: "git_worktree",
    briefMarkdown: "# Brief 1",
    attachments: [],
  });
  assert.equal(ws1.usedWorktree, true);
  assert.equal(ws1.reusedExistingWorktree, undefined);
  writeFileSync(join(ws1.cwd, "app.ts"), "export const v = 2; // 20 min work\n", "utf8");
  writeFileSync(join(ws1.cwd, "new-singleton.ts"), "export class Recorder {}\n", "utf8");

  // Run 2 (e.g. after planned restart) passes the SAME worktreeKey and MUST reuse the exact cwd + edits!
  const ws2 = await prepareExecutionWorkspace({
    dataDir,
    runId: "run-attempt-2",
    worktreeKey: "matter-task-42",
    baseCwd: repoDir,
    policy: "git_worktree",
    briefMarkdown: "# Brief 2",
    attachments: [],
  });
  assert.equal(ws2.usedWorktree, true);
  assert.equal(ws2.reusedExistingWorktree, true);
  assert.equal(ws2.cwd, ws1.cwd, "reused worktree MUST keep identical cwd so external session resume matches");
  assert.equal(readFileSync(join(ws2.cwd, "app.ts"), "utf8"), "export const v = 2; // 20 min work\n");
  assert.equal(existsSync(join(ws2.cwd, "new-singleton.ts")), true);

  const gitSummary = await captureWorkspaceGitStatusSummary(ws2.cwd);
  assert.ok(gitSummary, "expected git status summary for dirty reused worktree");
  assert.match(gitSummary, /app\.ts/);
  assert.match(gitSummary, /new-singleton\.ts/);

  // Structured resume brief formats completed/interrupted tools, expired approvals, and git status cleanly.
  const briefText = buildInterruptedResumeTurnContext(
    {
      runId: "run-attempt-1",
      reason: "planned_restart",
      interruptedAt: Date.now(),
      workspacePath: ws2.cwd,
      externalSessionId: "sess-xyz",
      completedTools: [{ name: "run_command", label: "xcodebuild test", status: "completed" }],
      interruptedTools: [{ name: "run_command", label: "git commit" }],
      expiredApprovals: [{ title: "允许执行 git commit", actionKind: "command_execution", command: "git commit -m fix" }],
      lastThinking: "所有 15 个 XCTest 已通过，准备提交。",
      lastPartialText: "重构已完成，正在准备提交。",
    },
    { sessionResumed: false, workspaceStatusSummary: gitSummary },
  );
  assert.match(briefText, /断点恢复摘要/);
  assert.match(briefText, /xcodebuild test/);
  assert.match(briefText, /git commit/);
  assert.match(briefText, /允许执行 git commit/);
  assert.match(briefText, /app\.ts/);
});

test("Phase 1: ACP session resume failure emits session_resume_status fallback_new and injects resumeFallbackContext into the fresh session", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acp-fallback-");
  trackChildProcesses(t, dir, onCleanup);
  const mockAcpPath = join(dir, "mock-acp-fallback.mjs");
  writeFileSync(
    mockAcpPath,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (msg.method === "session/resume" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "session not found" } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fresh-sess-001" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).map((p) => p.text ?? "").join("\\n");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ECHO:" + promptText },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const events = [];
  const abort = new AbortController();
  await adapter.run(
    {
      runId: "run-fallback-1",
      channelId: DEFAULT_SECRETARY_CHANNEL_ID,
      agent: { id: "agent:coder", name: "Coder", role: "engineer" },
      provider: {
        id: "rt:mock-acp-fallback",
        name: "Mock ACP",
        kind: "acp_local",
        preset: "agy",
        command: process.execPath,
        config: { args: [mockAcpPath] },
        available: true,
        enabled: true,
      },
      cwd: dir,
      prompt: "继续提交单实例录屏架构",
      systemContext: "",
      attachments: [],
      resumeSessionId: "stale-session-999",
      resumeFallbackContext: "【断点补充】上一轮已跑通全部 15 个 XCTest，仅剩提交。",
      taskDir: dir,
      inputsDir: dir,
      outputsDir: dir,
      timeoutMs: 15_000,
      signal: abort.signal,
    },
    (ev) => events.push(ev),
  );

  const resumeStatus = events.find((e) => e.type === "session_resume_status");
  assert.ok(resumeStatus, "must emit explicit session_resume_status event on fallback");
  assert.equal(resumeStatus.resumed, false);
  assert.equal(resumeStatus.requestedSessionId, "stale-session-999");

  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "expected completed event");
  assert.match(completed.finalText, /断点补充/);
  assert.match(completed.finalText, /全部 15 个 XCTest/);
});

test("Phase 2: RuntimeBrokerServer queues in-flight MCP HTTP requests during engine restart gap and flushes them seamlessly to the new upstream", async (t) => {
  if (process.platform === "win32") return;
  const dir = tempDir(t, "keyline-broker-mcp-");

  const broker = new RuntimeBrokerServer({
    dataDir: dir,
    socketPath: join(dir, "broker.sock"),
    brokerVersion: "test-1",
    idleOrphanExitMs: 30_000,
    mcpReconnectGraceMs: 5_000,
  });
  t.after(async () => {
    await broker.shutdown(true);
  });
  const manifest = await broker.start();

  const startUpstream = (tag) =>
    new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ upstream: tag, auth: req.headers.authorization, echoed: JSON.parse(body || "{}") }));
        });
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        resolve({ server: srv, url: `http://127.0.0.1:${addr.port}/mcp` });
      });
    });

  const up1 = await startUpstream("engine-v1");
  const up2 = await startUpstream("engine-v2");
  t.after(() => {
    up1.server.close();
    up2.server.close();
  });

  const client1 = new RuntimeBrokerClient({ dataDir: dir, socketPath: manifest.socketPath });
  assert.equal(await client1.connectExistingOnly(), true);
  const proxyUrl = await client1.registerMcpUpstream(up1.url);
  assert.equal(proxyUrl, `http://127.0.0.1:${manifest.mcpProxyPort}/mcp`);

  // 1. Request before restart goes to engine-v1.
  const r1 = await httpPostJson(proxyUrl, { authorization: "Bearer tok-1" }, { step: 1 });
  assert.equal(r1.status, 200);
  assert.equal(JSON.parse(r1.body).upstream, "engine-v1");

  // 2. Simulate engine1 planned restart -> disconnect client1; upstream is temporarily gone!
  client1.prepareForRestartSync();
  client1.disconnectForRestart();
  await new Promise((r) => setTimeout(r, 40));

  // 3. Child process sends an MCP tool call RIGHT IN THE MIDDLE OF THE RESTART GAP!
  const inFlightDuringGap = httpPostJson(proxyUrl, { authorization: "Bearer tok-1" }, { step: 2 });

  // Wait briefly so the request is definitively queued inside the broker.
  await new Promise((r) => setTimeout(r, 120));

  // 4. Engine2 boots on a DIFFERENT upstream port and registers with the SAME broker!
  const client2 = new RuntimeBrokerClient({ dataDir: dir, socketPath: manifest.socketPath });
  t.after(() => client2.disconnectForRestart());
  assert.equal(await client2.connectExistingOnly(), true);
  const proxyUrl2 = await client2.registerMcpUpstream(up2.url);
  assert.equal(proxyUrl2, proxyUrl, "broker MCP proxy URL MUST stay identical across engine restarts");

  // 5. The in-flight MCP call automatically flushes to engine-v2 with HTTP 200 and intact Authorization header!
  const r2 = await inFlightDuringGap;
  assert.equal(r2.status, 200);
  const parsed2 = JSON.parse(r2.body);
  assert.equal(parsed2.upstream, "engine-v2");
  assert.equal(parsed2.auth, "Bearer tok-1");
  assert.deepEqual(parsed2.echoed, { step: 2 });
});

test("Phase 2 E2E: live ACP process + pending approval card survive TWO consecutive full AgentEngine restarts on the exact same PID without interruption", async (t) => {
  if (process.platform === "win32") return;
  const dir = tempDir(t, "keyline-e2e-broker-acp-");
  const pidFile = join(dir, "acp-child.pid");
  const gate2File = join(dir, "gate2.go");
  const mockAcpPath = join(dir, "mock-live-broker-acp.mjs");

  writeFileSync(
    mockAcpPath,
    `
import { existsSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";

const pidFile = ${JSON.stringify(pidFile)};
const gate2File = ${JSON.stringify(gate2File)};

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activePromptId = null;
let activeSessionId = "live-acp-sess-1";
let permRpcId = "perm-commit-1";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).map((p) => p.text ?? "").join("\\n");
    // Quick command-explanation helper prompts should resolve immediately without requesting permission.
    if (!promptText.includes("提交单实例录屏架构")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params?.sessionId || activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "说明：向远端强制推送 main 分支。" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    activePromptId = msg.id;
    writeFileSync(pidFile, String(process.pid), "utf8");
    activeSessionId = msg.params?.sessionId || activeSessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Working on PID=" + process.pid },
        },
      },
    });
    // Emit a dangerous command permission request that requires human approval.
    send({
      jsonrpc: "2.0",
      id: permRpcId,
      method: "session/request_permission",
      params: {
        sessionId: activeSessionId,
        toolCall: {
          toolCallId: "tc-commit-1",
          title: "Commit singleton recording architecture and build signed app",
          kind: "execute",
          rawInput: { command: "git push --force origin main" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }
  // Receive permission response AFTER engine restart #1!
  if (msg.id === permRpcId && msg.result) {
    const outcome = msg.result?.outcome?.outcome || "unknown";
    const chosen = msg.result?.outcome?.optionId || "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "AFTER_APPROVAL(" + outcome + ":" + chosen + ") " },
        },
      },
    });
    // Wait until test signals gate2 (after restart #2 has detached & is mid-swap) so we also verify
    // mid-gap buffered stdout replay + back-to-back consecutive restarts!
    const poll = setInterval(() => {
      if (!existsSync(gate2File)) return;
      clearInterval(poll);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "LIVE_SURVIVED_PID=" + process.pid },
          },
        },
      });
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
    }, 30);
  }
});
`,
    "utf8",
  );

  // --- ENGINE 1 ---
  const store1 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "s1" });
  seedTestTeam(store1.workspace);
  const channel = store1.workspace.createChannel({
    kind: "team",
    title: "Broker approval restart",
    primaryAgentId: "agent:coder",
  });
  store1.workspace.upsertProvider({
    id: "rt:mock-broker-acp",
    name: "Antigravity CLI Mock",
    kind: "acp_local",
    preset: "agy",
    command: process.execPath,
    config: { args: [mockAcpPath] },
    available: true,
    enabled: true,
  });
  for (const agent of store1.workspace.listAgents(false)) {
    store1.workspace.upsertAgent({
      ...agent,
      runtimeProviderId: "rt:mock-broker-acp",
      executionSafetyMode: "workspace_write",
      aiAutoReviewEnabled: false,
    });
  }

  const engine1 = new AgentEngine(
    store1,
    async () => ({ ok: true }),
    () => {},
    undefined,
    { enableRuntimeBroker: true, plannedResumeDelayMs: 20 },
  );
  let engine1Closed = false;
  let store1Closed = false;
  t.after(async () => {
    if (!engine1Closed) { engine1Closed = true; await closeTestEngine(engine1); }
    if (!store1Closed) { store1Closed = true; store1.close(); }
  });

  // Submit a foreground work run that will pause waiting for approval.
  engine1.handle("send", {
    requestId: "req-e2e-acp-1",
    text: "提交单实例录屏架构并构建签名包",
    channelId: channel.id,
    agentId: "agent:coder",
  });

  // Wait for the approval card to appear AND broker protection to be reported in runtime_work_status!
  const pendingApproval = await waitUntil(() => {
    const list = store1.workspace.listApprovals({ status: "pending", limit: 10 });
    const status = engine1.handle("runtime_work_status", {});
    return list.length === 1 && status.brokerProtectedRuns === 1 ? list[0] : null;
  }, 4_000).catch((err) => {
    const list = store1.workspace.listApprovals({ limit: 10 });
    const status = engine1.handle("runtime_work_status", {});
    const evs = store1.db.prepare("SELECT kind, payload FROM events ORDER BY seq ASC").all();
    throw new Error(`${err.message} | approvals=${JSON.stringify(list)} | workStatus=${JSON.stringify(status)} | events=${JSON.stringify(evs.slice(-15))}`);
  });

  const work1 = engine1.handle("runtime_work_status", {});
  assert.equal(work1.brokerActive, true);
  assert.equal(work1.brokerProtectedRuns, 1);
  assert.equal(work1.activeItems[0]?.brokerProtected, true);
  assert.ok(work1.activeItems[0]?.waitingApprovalTitle, "work status should expose waitingApprovalTitle");
  assert.ok(typeof work1.activeItems[0]?.startedAt === "number");

  const childPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(childPid > 0 && isPidAlive(childPid), "mock ACP child must be alive");

  // --- PLANNED RESTART #1 (WHILE APPROVAL IS PENDING!) ---
  const prep1 = engine1.handle("prepare_planned_restart", {
    reason: "update_restart",
    autoResume: true,
    preserveAsyncCommands: true,
    targetRevision: "rev-001",
  });
  assert.equal(prep1.ok, true);
  assert.equal(prep1.detachedLiveRunIds.length, 1, "live ACP run must be detached, NOT interrupted");
  assert.equal(prep1.interruptedCount, 0, "no interrupted fallback items expected");

  engine1Closed = true;
  engine1.close({ preserveAsyncCommands: true });
  store1Closed = true;
  store1.close();

  // Verify process is STILL alive AND SQLite approval is STILL pending (NOT expired!) after engine1 is dead.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(isPidAlive(childPid), true, "ACP child MUST stay alive after engine1 shutdown");

  // --- ENGINE 2 ---
  const store2 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "s2", previousSessionId: "s1" });
  const pendingAfterBoot2 = store2.workspace.listApprovals({ status: "pending", limit: 10 });
  assert.equal(pendingAfterBoot2.length, 1, "approval MUST remain pending across restart, NEVER expired");
  assert.equal(pendingAfterBoot2[0].id, pendingApproval.id);

  const events2 = [];
  const engine2 = new AgentEngine(
    store2,
    async () => ({ ok: true }),
    () => {},
    (ev, payload) => events2.push({ ev, payload }),
    { enableRuntimeBroker: true, plannedResumeDelayMs: 20 },
  );
  let engine2Closed = false;
  let store2Closed = false;
  t.after(async () => {
    if (!engine2Closed) { engine2Closed = true; await closeTestEngine(engine2); }
    if (!store2Closed) { store2Closed = true; store2.close(); }
  });

  const resumed2 = await waitUntil(() => events2.find((e) => e.ev === "agent-update-resumed"), 8_000);
  assert.equal(resumed2.payload.reattachedLiveRunsCount, 1);
  assert.equal(resumed2.payload.resumedCount, 0);

  // Wait for reattached run to be brokerProtected again (so back-to-back restart #2 will also work!).
  await waitUntil(() => engine2.handle("runtime_work_status", {}).brokerProtectedRuns === 1, 5_000);

  // User clicks APPROVE on the ORIGINAL approval card inside engine2!
  await engine2.handle("approval_resolve", {
    approvalId: pendingApproval.id,
    status: "approved",
    chosenOptionId: "accept",
  });

  // Wait until the SAME live child process receives the approval and streams AFTER_APPROVAL!
  await waitUntil(() => {
    const snap = store2.snapshot(undefined, channel.id);
    return snap.messages.some((m) => m.role === "assistant" && m.text.includes("AFTER_APPROVAL(selected:allow_once)"));
  }, 8_000);

  // --- PLANNED RESTART #2 (CONSECUTIVE RESTART MID-STREAM!) ---
  const prep2 = engine2.handle("prepare_planned_restart", {
    reason: "update_restart",
    autoResume: true,
    preserveAsyncCommands: true,
    targetRevision: "rev-002",
  });
  assert.equal(prep2.detachedLiveRunIds.length, 1, "reattached run must support consecutive back-to-back detach");
  assert.equal(prep2.interruptedCount, 0);
  engine2Closed = true;
  engine2.close({ preserveAsyncCommands: true });
  store2Closed = true;
  store2.close();

  // Trigger final output WHILE NO ENGINE IS RUNNING (tests buffered replay during restart #2 gap!).
  writeFileSync(gate2File, "go", "utf8");
  await new Promise((r) => setTimeout(r, 150));

  // --- ENGINE 3 ---
  const store3 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "s3", previousSessionId: "s2" });
  const events3 = [];
  const engine3 = new AgentEngine(
    store3,
    async () => ({ ok: true }),
    () => {},
    (ev, payload) => events3.push({ ev, payload }),
    { enableRuntimeBroker: true, plannedResumeDelayMs: 20 },
  );
  t.after(async () => {
    await closeTestEngine(engine3);
    store3.close();
  });

  const resumed3 = await waitUntil(() => events3.find((e) => e.ev === "agent-update-resumed"), 8_000);
  assert.equal(resumed3.payload.reattachedLiveRunsCount, 1);
  assert.equal(resumed3.payload.resumedCount, 0);

  // Wait for the run to complete cleanly with BOTH pre-restart and mid-gap-replayed text on the SAME PID!
  await waitUntil(() => engine3.handle("runtime_work_status", {}).busy === false, 8_000);

  const finalSnap = store3.snapshot(undefined, channel.id);
  const assistantMsg = finalSnap.messages.find((m) => m.role === "assistant" && m.text.includes("LIVE_SURVIVED_PID="));
  assert.ok(assistantMsg, `expected completed assistant message, got: ${JSON.stringify(finalSnap.messages.map((m) => m.text))}`);
  assert.match(assistantMsg.text, /AFTER_APPROVAL\(selected:allow_once\)/);
  assert.ok(
    assistantMsg.text.includes(`LIVE_SURVIVED_PID=${childPid}`),
    `expected exact same child PID ${childPid} after 2 restarts, got: ${assistantMsg.text}`,
  );
  assert.equal(store3.workspace.listApprovals({ status: "expired", limit: 10 }).length, 0, "zero approvals should have expired");
});

test("Phase 2 E2E: Codex App Server live process survives full AgentEngine restart on the same PID", async (t) => {
  if (process.platform === "win32") return;
  // --- Part A: Codex App Server live survival across engine restart ---
  {
    const dir = tempDir(t, "keyline-e2e-broker-codex-");
    const pidFile = join(dir, "codex.pid");
    const gateFile = join(dir, "codex.go");
    const mockCodex = join(dir, "mock-codex-app.mjs");
    writeFileSync(
      mockCodex,
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "codex-mock" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr-live-1" } } });
    return;
  }
  if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn-live-1" } } });
    // A server reporting only "last" requires the accumulator to cross the restart.
    const usage = (inputTokens, cachedInputTokens, outputTokens) => send({
      method: "thread/tokenUsage/updated",
      params: { threadId: "thr-live-1", turnId: "turn-live-1",
        tokenUsage: { last: { inputTokens, cachedInputTokens, outputTokens } } },
    });
    usage(110, 80, 13);
    send({
      method: "item/agentMessage/delta",
      params: { threadId: "thr-live-1", turnId: "turn-live-1", itemId: "msg-1", delta: "CODEX_BEFORE " },
    });
    const poll = setInterval(() => {
      if (!existsSync(${JSON.stringify(gateFile)})) return;
      clearInterval(poll);
      usage(130, 95, 25);
      send({
        method: "item/agentMessage/delta",
        params: { threadId: "thr-live-1", turnId: "turn-live-1", itemId: "msg-1", delta: "CODEX_PID=" + process.pid },
      });
      send({
        method: "turn/completed",
        params: { threadId: "thr-live-1", turn: { id: "turn-live-1", status: "completed" } },
      });
    }, 30);
  }
});
`,
      "utf8",
    );
    chmodSync(mockCodex, 0o755);

    const store1 = new AgentStore(dir);
    seedTestTeam(store1.workspace);
    store1.workspace.upsertProvider({
      id: "rt:mock-codex-app",
      name: "Codex Mock",
      kind: "cli_process",
      preset: "codex",
      command: mockCodex,
      config: {
        argsTemplate: ["exec", "--json"],
        promptMode: "stdin",
        outputMode: "jsonl",
        mcpInjectMode: "env_only",
      },
      available: true,
      enabled: true,
    });
    for (const agent of store1.workspace.listAgents(false)) {
      store1.workspace.upsertAgent({ ...agent, runtimeProviderId: "rt:mock-codex-app" });
    }

    const engine1 = new AgentEngine(store1, async () => ({ ok: true }), () => {}, undefined, {
      enableRuntimeBroker: true,
      plannedResumeDelayMs: 20,
    });
    let closed1 = false;
    t.after(async () => {
      if (!closed1) { closed1 = true; await closeTestEngine(engine1); store1.close(); }
    });
    engine1.handle("send", {
      requestId: "req-e2e-codex-1",
      text: "执行 Codex 长任务",
      channelId: DEFAULT_SECRETARY_CHANNEL_ID,
      agentId: "agent:coder",
    });

    await waitUntil(() => {
      const snap = store1.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
      const ws = engine1.handle("runtime_work_status", {});
      return ws.brokerProtectedRuns === 1 && snap.messages.some((m) => m.text.includes("CODEX_BEFORE"));
    }, 10_000);
    const codexPid = Number(readFileSync(pidFile, "utf8").trim());

    const prep = engine1.handle("prepare_planned_restart", {
      reason: "update_restart",
      autoResume: true,
      preserveAsyncCommands: true,
    });
    assert.equal(prep.detachedLiveRunIds.length, 1);
    closed1 = true;
    engine1.close({ preserveAsyncCommands: true });
    store1.close();

    writeFileSync(gateFile, "go", "utf8");
    const store2 = new AgentStore(dir);
    const events2 = [];
    const engine2 = new AgentEngine(store2, async () => ({ ok: true }), () => {}, (ev, payload) => events2.push({ ev, payload }), {
      enableRuntimeBroker: true,
      plannedResumeDelayMs: 20,
    });
    t.after(async () => {
      await closeTestEngine(engine2);
      store2.close();
    });

    const resumed2 = await waitUntil(() => events2.find((e) => e.ev === "agent-update-resumed"), 8_000);
    assert.equal(resumed2.payload.reattachedLiveRunsCount, 1);
    await waitUntil(() => engine2.handle("runtime_work_status", {}).busy === false, 8_000);
    const snap2 = store2.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    const msg = snap2.messages.find((m) => m.role === "assistant" && m.text.includes(`CODEX_PID=${codexPid}`));
    assert.ok(msg, `expected Codex run to finish on same PID ${codexPid}, got: ${JSON.stringify(snap2.messages.map((m) => m.text))}`);
    assert.match(msg.text, /CODEX_BEFORE/);
    const entries = store2.db.prepare("SELECT input_tokens, cached_input_tokens, output_tokens FROM usage_ledger WHERE run_id = ?")
      .all(prep.detachedLiveRunIds[0]);
    assert.deepEqual(entries.map(entry => Object.values(entry)), [[240, 175, 38]]);
  }
});

test("Phase 2 E2E: Claude Stream Control live process survives full AgentEngine restart on the same PID", async (t) => {
  if (process.platform === "win32") return;
  // --- Part B: Claude Stream Control live survival across engine restart ---
  {
    const dir = tempDir(t, "keyline-e2e-broker-claude-");
    const pidFile = join(dir, "claude.pid");
    const gateFile = join(dir, "claude.go");
    const mockClaude = join(dir, "mock-claude-stream.mjs");
    writeFileSync(
      mockClaude,
      `
import { existsSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-live-1", model: "claude-sonnet-4" });
    send({
      type: "assistant",
      message: { content: [{ type: "text", text: "CLAUDE_BEFORE " }] },
    });
    const poll = setInterval(() => {
      if (!existsSync(${JSON.stringify(gateFile)})) return;
      clearInterval(poll);
      send({
        type: "assistant",
        message: { content: [{ type: "text", text: "CLAUDE_PID=" + process.pid }] },
      });
      send({
        type: "result",
        subtype: "success",
        session_id: "claude-live-1",
        result: "CLAUDE_BEFORE CLAUDE_PID=" + process.pid,
      });
      process.exit(0);
    }, 30);
  }
});
`,
      "utf8",
    );

    const store1 = new AgentStore(dir);
    seedTestTeam(store1.workspace);
    store1.workspace.upsertProvider({
      id: "rt:mock-claude-stream",
      name: "Claude Mock",
      kind: "cli_process",
      preset: "claude",
      command: process.execPath,
      config: {
        argsTemplate: [mockClaude, "-p", "--output-format", "stream-json"],
        promptMode: "stdin",
        outputMode: "jsonl",
        mcpInjectMode: "env_only",
      },
      available: true,
      enabled: true,
    });
    for (const agent of store1.workspace.listAgents(false)) {
      store1.workspace.upsertAgent({ ...agent, runtimeProviderId: "rt:mock-claude-stream" });
    }

    const engine1 = new AgentEngine(store1, async () => ({ ok: true }), () => {}, undefined, {
      enableRuntimeBroker: true,
      plannedResumeDelayMs: 20,
    });
    let closed1 = false;
    t.after(async () => {
      if (!closed1) { closed1 = true; await closeTestEngine(engine1); store1.close(); }
    });
    engine1.handle("send", {
      requestId: "req-e2e-claude-1",
      text: "执行 Claude 长任务",
      channelId: DEFAULT_SECRETARY_CHANNEL_ID,
      agentId: "agent:coder",
    });

    await waitUntil(() => {
      const snap = store1.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
      const ws = engine1.handle("runtime_work_status", {});
      return ws.brokerProtectedRuns === 1 && snap.messages.some((m) => m.text.includes("CLAUDE_BEFORE"));
    }, 10_000);
    const claudePid = Number(readFileSync(pidFile, "utf8").trim());

    const prep = engine1.handle("prepare_planned_restart", {
      reason: "update_restart",
      autoResume: true,
      preserveAsyncCommands: true,
    });
    assert.equal(prep.detachedLiveRunIds.length, 1);
    closed1 = true;
    engine1.close({ preserveAsyncCommands: true });
    store1.close();

    writeFileSync(gateFile, "go", "utf8");
    const store2 = new AgentStore(dir);
    const events2 = [];
    const engine2 = new AgentEngine(store2, async () => ({ ok: true }), () => {}, (ev, payload) => events2.push({ ev, payload }), {
      enableRuntimeBroker: true,
      plannedResumeDelayMs: 20,
    });
    t.after(async () => {
      await closeTestEngine(engine2);
      store2.close();
    });

    const resumed2 = await waitUntil(() => events2.find((e) => e.ev === "agent-update-resumed"), 8_000);
    assert.equal(resumed2.payload.reattachedLiveRunsCount, 1);
    await waitUntil(() => engine2.handle("runtime_work_status", {}).busy === false, 8_000);
    const snap2 = store2.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    const msg = snap2.messages.find((m) => m.role === "assistant" && m.text.includes(`CLAUDE_PID=${claudePid}`));
    assert.ok(msg, `expected Claude run to finish on same PID ${claudePid}, got: ${JSON.stringify(snap2.messages.map((m) => m.text))}`);
  }
});

test("Phase 2 E2E: graceful Phase 1 fallback with structured resume brief when broker vanishes during restart gap", async (t) => {
  if (process.platform === "win32") return;
  // --- Part C: Graceful Phase 1 fallback if broker disappears during restart gap ---
  {
    const dir = tempDir(t, "keyline-e2e-broker-fallback-");
    const callCountFile = join(dir, "calls.txt");
    const mockCli = join(dir, "mock-vanish-cli.mjs");
    writeFileSync(
      mockCli,
      `
import { appendFileSync, readFileSync } from "node:fs";
const countFile = ${JSON.stringify(callCountFile)};
appendFileSync(countFile, "1\\n", "utf8");
const n = readFileSync(countFile, "utf8").trim().split("\\n").length;
if (n === 1) {
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "FIRST_RUN_IN_PROGRESS" } }) + "\\n");
  setTimeout(() => process.exit(0), 10_000);
} else {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { stdin += c; });
  process.stdin.on("end", () => {
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m2", type: "agent_message", text: "FALLBACK_RESUMED:" + (stdin.includes("断点恢复摘要") || stdin.includes("断点续跑指引") ? "HAS_BRIEF" : "NO_BRIEF") } }) + "\\n");
    process.exit(0);
  });
}
`,
      "utf8",
    );

    const store1 = new AgentStore(dir);
    seedTestTeam(store1.workspace);
    const channel = store1.workspace.createChannel({
      kind: "team",
      title: "Broker loss fallback",
      primaryAgentId: "agent:coder",
    });
    store1.workspace.upsertProvider({
      id: "rt:mock-vanish",
      name: "Mock Vanish CLI",
      kind: "cli_process",
      preset: "custom",
      command: process.execPath,
      config: {
        argsTemplate: [mockCli],
        promptMode: "stdin",
        outputMode: "jsonl",
        mcpInjectMode: "env_only",
      },
      available: true,
      enabled: true,
    });
    for (const agent of store1.workspace.listAgents(false)) {
      store1.workspace.upsertAgent({ ...agent, runtimeProviderId: "rt:mock-vanish" });
    }

    const engine1 = new AgentEngine(store1, async () => ({ ok: true }), () => {}, undefined, {
      enableRuntimeBroker: true,
      plannedResumeDelayMs: 20,
    });
    let closed1 = false;
    t.after(async () => {
      if (!closed1) { closed1 = true; await closeTestEngine(engine1); store1.close(); }
    });
    engine1.handle("send", {
      requestId: "req-e2e-vanish-1",
      text: "测试 Broker 意外消失后降级 Phase 1 断点续跑",
      channelId: channel.id,
      agentId: "agent:coder",
    });

    await waitUntil(() => {
      const ws = engine1.handle("runtime_work_status", {});
      const snap = store1.snapshot(undefined, channel.id);
      return ws.brokerProtectedRuns === 1 && snap.messages.some((m) => m.text.includes("FIRST_RUN_IN_PROGRESS"));
    }, 10_000);
    const prep = engine1.handle("prepare_planned_restart", {
      reason: "update_restart",
      autoResume: true,
      preserveAsyncCommands: true,
    });
    assert.equal(prep.detachedLiveRunIds.length, 1);

    // Intentionally shut down the broker BEFORE engine2 boots to simulate OS reboot / broker crash!
    const bc1 = engine1.brokerClient;
    if (bc1) await bc1.shutdownAll().catch(() => {});
    closed1 = true;
    engine1.close({ preserveAsyncCommands: false });
    store1.close();

    const store2 = new AgentStore(dir);
    const events2 = [];
    const engine2 = new AgentEngine(
      store2,
      async () => ({ ok: true }),
      () => {},
      (ev, payload) => events2.push({ ev, payload }),
      { enableRuntimeBroker: true, plannedResumeDelayMs: 20 },
    );
    t.after(async () => {
      await closeTestEngine(engine2);
      store2.close();
    });

    // Unlike live reattachment this also cold-starts a replacement broker and CLI.
    // Use the same polling limits as the adjacent restart cases, with no fixed sleep.
    const resumed = await waitUntil(() => events2.find((e) => e.ev === "agent-update-resumed"), 8_000).catch((err) => {
      throw new Error(`wait1: ${err.message} | events2=${JSON.stringify(events2)} | checkpoint=${JSON.stringify(store2.getPendingPlannedRestartCheckpoint())} | work=${JSON.stringify(engine2.handle("runtime_work_status", {}))}`);
    });
    assert.equal(resumed.payload.reattachedLiveRunsCount ?? 0, 0);
    assert.equal(resumed.payload.resumedCount, 1, "missing broker run must gracefully fall back to Phase 1 auto-resume");

    await waitUntil(() => engine2.handle("runtime_work_status", {}).busy === false, 8_000).catch((err) => {
      const snap = store2.snapshot(undefined, channel.id);
      const evs = store2.db.prepare("SELECT kind, payload FROM events ORDER BY seq ASC").all();
      throw new Error(`wait2: ${err.message} | work=${JSON.stringify(engine2.handle("runtime_work_status", {}))} | msgs=${JSON.stringify(snap.messages.map((m) => m.text))} | events=${JSON.stringify(evs.slice(-10))}`);
    });
    const snap2 = store2.snapshot(undefined, channel.id);
    const fallbackMsg = snap2.messages.find((m) => m.role === "assistant" && m.text.includes("FALLBACK_RESUMED:"));
    assert.ok(fallbackMsg, `expected Phase 1 fallback resume message, got: ${JSON.stringify(snap2.messages.map((m) => m.text))}`);
    assert.match(fallbackMsg.text, /FALLBACK_RESUMED:HAS_BRIEF/);
  }
});

test("Phase 2 E2E: background Matter live ACP process + pending approval survive full AgentEngine restart and complete with zero restart notice", async (t) => {
  if (process.platform === "win32") return;
  const dir = tempDir(t, "keyline-e2e-broker-matter-");
  const pidFile = join(dir, "matter-acp.pid");
  const mockAcpPath = join(dir, "mock-matter-acp.mjs");
  writeFileSync(
    mockAcpPath,
    `
import { writeFileSync } from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activePromptId = null;
const sid = "matter-acp-sess-1";
const permId = "matter-perm-1";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).map((p) => p.text ?? "").join("\\n");
    if (
      !promptText.includes("完成单例录屏架构重构")
      || promptText.includes("安全审批")
      || promptText.includes("审批类别：")
      || promptText.includes("待审批")
    ) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "说明：强制推送。" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    activePromptId = msg.id;
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc-matter-1",
          title: "Commit singleton recording architecture",
          kind: "execute",
          rawInput: { command: "git push --force origin main" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }
  if (msg.id === permId && msg.result) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "MATTER_COMPLETED_SAME_PID=" + process.pid },
        },
      },
    });
    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );

  const store1 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "m1" });
  seedTestTeam(store1.workspace);
  store1.workspace.upsertProvider({
    id: "rt:mock-matter-acp",
    name: "Antigravity CLI Matter Mock",
    kind: "acp_local",
    preset: "agy",
    command: process.execPath,
    config: { args: [mockAcpPath] },
    available: true,
    enabled: true,
  });
  for (const agent of store1.workspace.listAgents(false)) {
    store1.workspace.upsertAgent({
      ...agent,
      runtimeProviderId: "rt:mock-matter-acp",
      executionSafetyMode: "workspace_write",
      aiAutoReviewEnabled: false,
    });
  }

  const engine1 = new AgentEngine(store1, async () => ({ ok: true }), () => {}, undefined, {
    enableRuntimeBroker: true,
    plannedResumeDelayMs: 20,
  });
  let closed1 = false;
  t.after(async () => {
    if (!closed1) { closed1 = true; await closeTestEngine(engine1); store1.close(); }
  });

  const matter = store1.createBackgroundTask({
    requestId: "req-matter-broker-1",
    title: "重构全局单例录屏架构",
    text: "完成单例录屏架构重构",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
    executionSafetyMode: "workspace_write",
  });
  engine1.tickBackground();

  const pendingApproval = await waitUntil(() => {
    const list = store1.workspace.listApprovals({ status: "pending", limit: 10 });
    const ws = engine1.handle("runtime_work_status", {});
    return list.length === 1 && ws.brokerProtectedRuns === 1 ? list[0] : null;
  }, 8_000);
  const childPid = Number(readFileSync(pidFile, "utf8").trim());

  const prep = engine1.handle("prepare_planned_restart", {
    reason: "update_restart",
    autoResume: true,
    preserveAsyncCommands: true,
  });
  assert.equal(prep.detachedLiveRunIds.length, 1);
  assert.equal(prep.interruptedCount, 0);
  closed1 = true;
  engine1.close({ preserveAsyncCommands: true });
  store1.close();

  const store2 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "m2", previousSessionId: "m1" });
  const events2 = [];
  const engine2 = new AgentEngine(
    store2,
    async () => ({ ok: true }),
    () => {},
    (ev, payload) => events2.push({ ev, payload }),
    { enableRuntimeBroker: true, plannedResumeDelayMs: 20 },
  );
  t.after(async () => {
    await closeTestEngine(engine2);
    store2.close();
  });

  const resumed = await waitUntil(() => events2.find((e) => e.ev === "agent-update-resumed"), 8_000);
  assert.equal(resumed.payload.reattachedLiveRunsCount, 1);
  assert.equal(resumed.payload.resumedCount, 0);

  await engine2.handle("approval_resolve", {
    approvalId: pendingApproval.id,
    status: "approved",
    chosenOptionId: "accept",
  });

  await waitUntil(() => store2.getMatterXray(matter.id).matter.task.status === "completed", 8_000);
  const xray = store2.getMatterXray(matter.id);
  const restartNotices = xray.timeline.filter(
    (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.systemNotice === "planned_restart_resumed",
  );
  assert.equal(restartNotices.length, 0, "live broker-reattached Matter must NOT emit a false interrupted-restart notice");
  assert.equal(store2.workspace.listApprovals({ status: "expired", limit: 10 }).length, 0);
  const detail = store2.backgroundDetail(matter.id);
  assert.ok(
    detail.messages.some((m) => m.role === "assistant" && m.text.includes(`MATTER_COMPLETED_SAME_PID=${childPid}`)),
    `expected Matter completion on exact same PID ${childPid}`,
  );
});
