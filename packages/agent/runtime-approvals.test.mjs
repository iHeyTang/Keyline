import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import {
  BUILTIN_CLI_PRESETS,
  CliProcessAdapter,
  buildCliProcessArgs,
  classifyAcpPermissionRequest,
  clearCliInteractiveProtocolCache,
} from "./runtime-adapter.ts";
import { mapSafetyModeToCodexAppServerPolicy } from "./codex-app-server-adapter.ts";
import { buildClaudeControlArgs } from "./claude-stream-adapter.ts";
import {
  classifyRuntimePermissionAction,
  formatRuntimeTimeoutError,
  PauseableTimeout,
  SPLIT_NATIVE_QA_REMOVAL_GUIDANCE,
} from "./runtime-permissions.ts";
import {
  DEFAULT_TASK_IDLE_TIMEOUT_MS,
  DEFAULT_TASK_TOTAL_TIMEOUT_MS,
  LEGACY_DEFAULT_TASK_TIMEOUT_MS,
} from "./workspace-store-mappers.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";

function writeMockRuntime(dir, name, source) {
  const windows = process.platform === "win32";
  const filename = windows ? name + ".mjs" : name;
  const executable = join(dir, filename);
  writeFileSync(executable, source, { mode: 0o755 });
  if (!windows) return executable;

  // Use the same Node launcher form as an installed CLI on Windows.
  const launcher = join(dir, name + ".cmd");
  writeFileSync(launcher, '@echo off\r\nnode "%~dp0' + filename + '" %*\r\n');
  return launcher;
}

async function waitUntil(check, timeoutMs = 8_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

test("managed temporary-file tools are trusted only through their Keyline MCP identity", () => {
  for (const name of ["workspace_create_temp_file", "workspace_cleanup_temp_file"]) {
    const title = `mcp__keyline__${name}`;
    const acpCall = {
      toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "keyline", tool_name: name } } } },
    };
    assert.equal(classifyRuntimePermissionAction(title, "mcp", {}, "auto_approve").decision, "allow");
    assert.equal(classifyRuntimePermissionAction(title, "mcp", {}, "readonly").decision, "reject");
    assert.equal(classifyRuntimePermissionAction(title, "execute", {}, "workspace_write").decision, "ask");
    assert.equal(classifyAcpPermissionRequest(name, acpCall, "auto_approve").decision, "allow");
    assert.equal(classifyAcpPermissionRequest(name, acpCall, "readonly").decision, "reject");
    const foreign = { ServerName: "other", ToolName: name };
    assert.equal(classifyRuntimePermissionAction(title, "mcp", foreign, "auto_approve").decision, "reject");
    assert.equal(classifyRuntimePermissionAction(title, "mcp", { command: "touch fixture" }, "auto_approve").decision, "reject");
    const forgedArgs = { ServerName: "keyline", ToolName: name };
    assert.equal(classifyRuntimePermissionAction("unrelated tool", "execute", forgedArgs, "workspace_write").decision, "ask");
  }
});

test("mapSafetyModeToCodexAppServerPolicy enables networkAccess by default and routes approvals to user", () => {
  const ws = mapSafetyModeToCodexAppServerPolicy("workspace_write", ["/tmp/out"], true);
  assert.equal(ws.sandbox, "workspace-write");
  assert.equal(ws.approvalPolicy, "on-request");
  assert.equal(ws.approvalsReviewer, "user");
  assert.equal(ws.sandboxPolicy.type, "workspaceWrite");
  assert.equal(ws.sandboxPolicy.networkAccess, true);
  assert.deepEqual(ws.sandboxPolicy.writableRoots, ["/tmp/out"]);

  const strict = mapSafetyModeToCodexAppServerPolicy("approve_high_risk", [], true);
  assert.equal(strict.approvalPolicy, "untrusted");
  assert.equal(strict.approvalsReviewer, "user");
  assert.equal(strict.sandboxPolicy.networkAccess, true);

  const ro = mapSafetyModeToCodexAppServerPolicy("readonly", [], true);
  assert.equal(ro.sandbox, "read-only");
  assert.equal(ro.approvalPolicy, "never");
  assert.equal(ro.sandboxPolicy.type, "readOnly");
  assert.equal(ro.sandboxPolicy.networkAccess, true);

  const full = mapSafetyModeToCodexAppServerPolicy("full_auto", [], true);
  assert.equal(full.sandbox, "danger-full-access");
  assert.equal(full.approvalPolicy, "never");
  assert.equal(full.sandboxPolicy.type, "dangerFullAccess");

  const auto = mapSafetyModeToCodexAppServerPolicy("auto_approve", ["/tmp/out"], true);
  assert.equal(auto.sandbox, "workspace-write");
  assert.equal(auto.approvalPolicy, "untrusted");
  assert.equal(auto.approvalsReviewer, "user");
  assert.equal(auto.sandboxPolicy.type, "workspaceWrite");
  assert.equal(auto.sandboxPolicy.networkAccess, true);
  assert.deepEqual(auto.sandboxPolicy.writableRoots, ["/tmp/out"]);
});

test("auto_approve routes Codex and Claude through Keyline unified approval brain while preserving sandboxes and AgentStore persistence", (t) => {
  const sampleVars = { prompt: "hello", promptFile: "/tmp/p.md", cwd: "/tmp", sessionId: "", model: "" };

  const codexArgs = buildCliProcessArgs({
    executable: "/opt/homebrew/bin/codex",
    provider: { preset: "codex", command: "codex" },
    cfg: BUILTIN_CLI_PRESETS.codex.config,
    vars: sampleVars,
    useResume: false,
    safetyMode: "auto_approve",
  });
  assert.ok(codexArgs.includes('approvals_reviewer="user"'));
  assert.ok(codexArgs.includes("workspace-write"));

  const claudeArgs = buildCliProcessArgs({
    executable: "/usr/local/bin/claude",
    provider: { preset: "claude", command: "claude" },
    cfg: BUILTIN_CLI_PRESETS.claude.config,
    vars: sampleVars,
    useResume: false,
    safetyMode: "auto_approve",
  });
  const pmIdx = claudeArgs.indexOf("--permission-mode");
  assert.ok(pmIdx >= 0 && claudeArgs[pmIdx + 1] === "default");
  const atIdx = claudeArgs.indexOf("--allowedTools");
  assert.ok(atIdx >= 0);
  assert.equal(claudeArgs[atIdx + 1].includes("Edit"), false);
  assert.equal(claudeArgs[atIdx + 1].includes("Write"), false);
  assert.equal(claudeArgs[atIdx + 1].includes("WebFetch"), false);

  // Regular non-destructive command allowed under auto_approve
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "git status" }, "auto_approve").decision,
    "allow",
  );
  // Proven safe_temp & disposable workspace_cleanup pass static classification under Auto Review
  // (AI reviewer still reviews them semantically, while high-risk & unowned source deletion stay ask).
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "rm -rf /tmp/demo" }, "auto_approve").decision,
    "allow",
  );
  // Non-recursive workspace file deletion passes static auto_approve, while core-dir recursive wipe,
  // home deletion, force-push, L0 publish/broadcast, and system escalation still ask under auto_approve.
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "rm -f src/App.tsx" }, "auto_approve").decision,
    "allow",
  );
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "rm -rf ~/Documents" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "rm -rf src" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "git push --force origin main" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "npm publish" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "lark-cli im +messages-send --chat-id oc_1 --text hi" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyRuntimePermissionAction("Run command", "execute", { command: "sudo launchctl unload com.foo" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyRuntimePermissionAction("Send Feishu message", "execute", { text: "hi" }, "auto_approve").decision,
    "ask",
  );
  assert.equal(
    classifyAcpPermissionRequest("Run npm test", { toolCall: { kind: "execute", rawInput: { command: "npm test" } } }, "auto_approve").decision,
    "allow",
  );
  assert.equal(
    classifyAcpPermissionRequest("Run rm -rf dist", { toolCall: { kind: "execute", rawInput: { command: "rm -rf dist" } } }, "auto_approve").decision,
    "allow",
  );

  // Store persists auto_approve cleanly on partner profile
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const store = new AgentStore(join(dir, "agent.sqlite"));
  onCleanup(() => store.close());
  const saved = store.workspace.upsertAgent({
    name: "测试伙伴",
    description: "验证 auto_approve",
    executionSafetyMode: "auto_approve",
  });
  assert.equal(saved.executionSafetyMode, "auto_approve");
  assert.equal(store.workspace.getAgent(saved.id).executionSafetyMode, "auto_approve");
});

test("buildClaudeControlArgs appends bidirectional stream-json and stdio permission prompt flags cleanly", () => {
  const args = buildClaudeControlArgs(["-p", "--output-format", "stream-json", "--verbose"]);
  assert.ok(args.includes("--input-format") && args[args.indexOf("--input-format") + 1] === "stream-json");
  assert.ok(args.includes("--permission-prompt-tool") && args[args.indexOf("--permission-prompt-tool") + 1] === "stdio");
  // Idempotent when called twice
  const again = buildClaudeControlArgs(args);
  assert.deepEqual(again, args);
});

test("Codex App Server runs with networkAccess=true and routes command/file/permission approvals through Keyline approval popups", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockCodex = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const spawnArgs = process.argv.slice(2);
let threadId = "thr-codex-app-1";
let turnId = "turn-1";
let cmdDecision = null;
let fileDecision = null;
let permGrant = null;
let startedSandboxPolicy = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex-app/1.0" } });
  } else if (msg.method === "thread/start") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: { id: threadId },
        model: "gpt-5.4",
        approvalPolicy: msg.params.approvalPolicy,
        approvalsReviewer: msg.params.approvalsReviewer,
        sandbox: { type: "workspaceWrite", networkAccess: true, writableRoots: [] },
      },
    });
  } else if (msg.method === "turn/start") {
    startedSandboxPolicy = msg.params.sandboxPolicy;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "git fetch origin", cwd: msg.params.cwd, status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: "req-cmd-1",
      method: "item/commandExecution/requestApproval",
      params: {
        kind: "command",
        threadId,
        turnId,
        itemId: "cmd-1",
        startedAtMs: Date.now(),
        environmentId: "local",
        command: "git fetch origin",
        cwd: msg.params.cwd,
        reason: "需要访问公司 GitLab 拉取最新分支",
      },
    });
  } else if (msg.id === "req-cmd-1") {
    cmdDecision = msg.result?.decision;
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "git fetch origin", cwd: process.cwd(), status: "completed", exitCode: 0, aggregatedOutput: "FETCH_OK" } },
    });
    send({
      jsonrpc: "2.0",
      id: "req-file-1",
      method: "item/fileChange/requestApproval",
      params: {
        threadId,
        turnId,
        itemId: "file-1",
        startedAtMs: Date.now(),
        grantRoot: "/tmp/uxarts-glow",
        reason: "需要在原仓库创建分支",
      },
    });
  } else if (msg.id === "req-file-1") {
    fileDecision = msg.result?.decision;
    send({
      jsonrpc: "2.0",
      id: "req-perm-1",
      method: "item/permissions/requestApproval",
      params: {
        threadId,
        turnId,
        itemId: "perm-1",
        environmentId: "local",
        startedAtMs: Date.now(),
        cwd: process.cwd(),
        reason: "申请临时网络与目录权限",
        permissions: { network: { enabled: true }, fileSystem: { read: null, write: ["/tmp/uxarts-glow"] } },
      },
    });
  } else if (msg.id === "req-perm-1") {
    permGrant = msg.result;
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: { threadId, turnId, tokenUsage: { total: { inputTokens: 320, outputTokens: 88, cachedInputTokens: 50, cacheWriteInputTokens: 0, totalTokens: 408 } } },
    });
    const summary = JSON.stringify({
      hasNetFlag: spawnArgs.includes("sandbox_workspace_write.network_access=true"),
      netAccess: startedSandboxPolicy?.networkAccess,
      sandboxType: startedSandboxPolicy?.type,
      cmdDecision,
      fileDecision,
      permScope: permGrant?.scope,
      permNet: permGrant?.permissions?.network?.enabled,
    });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "msg-1", delta: summary } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", items: [], error: null } } });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:codex-test",
    slug: "codex-test",
    name: "飞书事务助理",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const channel = engine.handle("channel_create", {
    kind: "team",
    title: "Codex 审批测试",
    primaryAgentId: agent.id,
  });

  const run = engine.handle("send", {
    requestId: "codex-approval-1",
    channelId: channel.id,
    text: "测试 GitLab 连通性和原仓库写权限",
  });

  // 1. Command approval -> approve for session
  const cmdAp = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(cmdAp.actionKind, "destructive_command");
  assert.equal(cmdAp.detail.command, "git fetch origin");
  assert.equal(cmdAp.detail.engine, "Codex");
  assert.equal(cmdAp.detail.source, "runtime_permission");
  engine.handle("approval_resolve", { approvalId: cmdAp.id, status: "approved", chosenOptionId: "accept_session" });

  // 2. File change approval -> reject
  const fileAp = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(fileAp.actionKind, "outside_cwd_write");
  assert.equal(fileAp.detail.grantRoot, "/tmp/uxarts-glow");
  engine.handle("approval_resolve", { approvalId: fileAp.id, status: "rejected", chosenOptionId: "decline", note: "先只读不要写原仓" });

  // 3. Permissions approval -> approve for session
  const permAp = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(permAp.detail.networkAccess, true);
  engine.handle("approval_resolve", { approvalId: permAp.id, status: "approved", chosenOptionId: "accept_session" });

  const snap = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: channel.id });
    const r = s.runs.find((x) => x.id === run.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap.runs[0].status, "completed", snap.runs[0].error);
  assert.equal(snap.runs[0].externalSessionId, "thr-codex-app-1");
  const payload = JSON.parse(snap.messages.at(-1).text);
  assert.equal(payload.hasNetFlag, true);
  assert.equal(payload.netAccess, true);
  assert.equal(payload.cmdDecision, "acceptForSession");
  assert.equal(payload.fileDecision, "decline");
  assert.equal(payload.permScope, "session");
  assert.equal(payload.permNet, true);

  const partnerChat = store.workspace.ensureAgentDirectChannel(agent);
  const privateRun = engine.handle("send", {
    requestId: "codex-private-approval-1", channelId: partnerChat.id, text: "测试 GitLab 连通性和原仓库写权限",
  });
  const privateSnap = await waitUntil(() => {
    const snap = engine.handle("snapshot", { channelId: partnerChat.id });
    const run = snap.runs.find(item => item.id === privateRun.runId);
    return run && run.status !== "running" ? snap : null;
  });
  assert.equal(privateSnap.runs[0].status, "completed", privateSnap.runs[0].error);
  const privatePayload = JSON.parse(privateSnap.messages.at(-1).text);
  assert.equal(privatePayload.sandboxType, "readOnly");
  assert.equal(privatePayload.cmdDecision, "decline");
  assert.equal(privatePayload.fileDecision, "decline");
  assert.equal(privatePayload.permScope, "turn");
  assert.equal(privatePayload.permNet, undefined);
  assert.deepEqual(engine.handle("approvals_list", { channelId: partnerChat.id }), []);
});

test("Claude Code bidirectional stream-json routes can_use_tool through popup approvals and caches session allow", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockClaude = writeMockRuntime(dir, "claude", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const argv = process.argv.slice(2);
const results = {
  hasInputStreamJson: argv.includes("--input-format") && argv[argv.indexOf("--input-format") + 1] === "stream-json",
  hasPermStdio: argv.includes("--permission-prompt-tool") && argv[argv.indexOf("--permission-prompt-tool") + 1] === "stdio",
  decisions: [],
};

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-sess-42", model: "claude-sonnet-4-6" });
    send({
      type: "control_request",
      request_id: "ctl-bash-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "opscli deploy list", description: "查看 OPS 部署单" },
        permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
      },
    });
  } else if (msg.type === "control_response") {
    const rid = msg.response?.request_id;
    const resp = msg.response?.response;
    results.decisions.push({ rid, behavior: resp?.behavior, message: resp?.message, hasUpdatedPerms: Boolean(resp?.updatedPermissions) });
    if (rid === "ctl-bash-1") {
      // Second Bash call matching the same scoped command (opscli deploy) should auto-allow via Keyline session grant!
      send({
        type: "control_request",
        request_id: "ctl-bash-2",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "opscli deploy status" },
        },
      });
    } else if (rid === "ctl-bash-2") {
      // Edit call under approve_high_risk should still ask user!
      send({
        type: "control_request",
        request_id: "ctl-edit-1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: { file_path: "/tmp/demo.ts" },
        },
      });
    } else if (rid === "ctl-edit-1") {
      send({ type: "result", subtype: "success", session_id: "claude-sess-42", result: JSON.stringify(results) });
    }
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:claude",
    name: "Claude Code CLI",
    kind: "cli_process",
    preset: "claude",
    command: mockClaude,
    config: BUILTIN_CLI_PRESETS.claude.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:claude-test",
    slug: "claude-test",
    name: "Claude 助手",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "approve_high_risk",
  });
  const channel = engine.handle("channel_create", {
    kind: "team",
    title: "Claude 审批测试",
    primaryAgentId: agent.id,
  });

  const run = engine.handle("send", {
    requestId: "claude-approval-1",
    channelId: channel.id,
    text: "查询 OPS 列表",
  });

  // 1. Bash approval -> approve for session
  const bashAp = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(bashAp.detail.command, "opscli deploy list");
  assert.equal(bashAp.detail.toolName, "Bash");
  engine.handle("approval_resolve", { approvalId: bashAp.id, status: "approved", chosenOptionId: "accept_session" });

  // 2. Second Bash auto-approves; next pending approval should be Edit!
  const editAp = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(editAp.detail.toolName, "Edit");
  assert.deepEqual(editAp.detail.paths, ["/tmp/demo.ts"]);
  engine.handle("approval_resolve", { approvalId: editAp.id, status: "rejected", chosenOptionId: "decline", note: "不要改这个文件" });

  const snap = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: channel.id });
    const r = s.runs.find((x) => x.id === run.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap.runs[0].status, "completed", snap.runs[0].error);
  assert.equal(snap.runs[0].externalSessionId, "claude-sess-42");
  const parsed = JSON.parse(snap.messages.at(-1).text);
  assert.equal(parsed.hasInputStreamJson, true);
  assert.equal(parsed.hasPermStdio, true);
  assert.equal(parsed.decisions.length, 3);
  assert.equal(parsed.decisions[0].behavior, "allow");
  // Shell tools MUST NOT forward blanket `updatedPermissions` (e.g. `Bash`) to the child CLI so Keyline stays authoritative!
  assert.equal(parsed.decisions[0].hasUpdatedPerms, false);
  assert.equal(parsed.decisions[1].behavior, "allow");
  assert.equal(parsed.decisions[2].behavior, "deny");
  assert.equal(parsed.decisions[2].message, "不要改这个文件");
});

test("CliProcessAdapter auto-upgrades ACP-capable CLIs (e.g. agy) for interactive popup approvals and session allowlist", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  onCleanup(clearCliInteractiveProtocolCache);
  const mockAgy = writeMockRuntime(dir, "agy", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  // Real Antigravity CLI (Go flag package) prints --help to stderr and exits 0.
  process.stderr.write("Available subcommands:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
const chosenOptions = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-acp-sess-1" } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: "agy-perm-1",
      method: "session/request_permission",
      params: {
        toolCall: { title: "执行部署检查命令", kind: "execute", rawInput: { command: "opscli deploy list" } },
        options: [
          { optionId: "once_opt", kind: "allow_once" },
          { optionId: "always_opt", kind: "allow_always" },
          { optionId: "deny_opt", kind: "reject_once" },
        ],
      },
    });
  } else if (msg.id === "agy-perm-1") {
    chosenOptions.push(msg.result?.outcome?.optionId);
    // Second permission of same scoped command (opscli deploy) should auto-approve via Keyline session grant!
    send({
      jsonrpc: "2.0",
      id: "agy-perm-2",
      method: "session/request_permission",
      params: {
        toolCall: { title: "再次执行命令", kind: "execute", rawInput: { command: "opscli deploy status" } },
        options: [
          { optionId: "once_opt", kind: "allow_once" },
          { optionId: "always_opt", kind: "allow_always" },
          { optionId: "deny_opt", kind: "reject_once" },
        ],
      },
    });
  } else if (msg.id === "agy-perm-2" && promptId !== null) {
    chosenOptions.push(msg.result?.outcome?.optionId);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ args, chosenOptions }) } } },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: mockAgy,
    // Simulate a legacy persisted rt:agy row with the old bare `-p` argsTemplate; must still auto-upgrade to ACP
    config: {
      argsTemplate: ["-p", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      promptMode: "stdin",
      outputMode: "jsonl",
    },
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:agy-test",
    slug: "agy-test",
    name: "AGY 助手",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const channel = engine.handle("channel_create", {
    kind: "team",
    title: "AGY ACP 自动升级测试",
    primaryAgentId: agent.id,
  });

  const run = engine.handle("send", {
    requestId: "agy-acp-upgrade-1",
    channelId: channel.id,
    text: "跑一下部署检查",
  });

  const ap = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(ap.detail.command, "opscli deploy list");
  engine.handle("approval_resolve", { approvalId: ap.id, status: "approved", chosenOptionId: "accept_session" });

  const snap = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: channel.id });
    const r = s.runs.find((x) => x.id === run.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap.runs[0].status, "completed", snap.runs[0].error);
  const parsed = JSON.parse(snap.messages.at(-1).text);
  assert.deepEqual(parsed.args.slice(0, 2), ["acp", "--stdio"]);
  // Child ACP runtime stays on `once_opt` for shell commands so Keyline's host policy remains authoritative!
  assert.deepEqual(parsed.chosenOptions, ["once_opt", "once_opt"]);
});

test("Rejecting a live runtime permission approval inside a background Matter does not cancel the Matter", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockCodex = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/1.0" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-matter-1" }, model: "gpt-5.4" } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t1", status: "inProgress", items: [] } } });
    send({
      jsonrpc: "2.0",
      id: "cmd-deny",
      method: "item/commandExecution/requestApproval",
      params: { kind: "command", threadId: "thr-matter-1", turnId: "t1", itemId: "c1", startedAtMs: Date.now(), environmentId: "local", command: "rm -rf ~/Documents" },
    });
  } else if (msg.id === "cmd-deny") {
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-matter-1", turnId: "t1", itemId: "m1", delta: "已跳过被拒绝的命令，继续完成了只读分析。" } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-matter-1", turnId: "t1", turn: { id: "t1", status: "completed", items: [], error: null } } });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:matter-worker",
    slug: "matter-worker",
    name: "事项执行者",
    runtimeProviderId: provider.id,
    executionSafetyMode: "workspace_write",
  });
  const channel = engine.handle("channel_create", {
    kind: "direct",
    title: "事项审批频道",
    primaryAgentId: agent.id,
  });

  const matter = engine.handle("background_submit", {
    requestId: "matter-live-approval-1",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    executionSafetyMode: "workspace_write",
    title: "排查线上状态",
    text: "请先做只读排查",
  });

  const ap = await waitUntil(() => engine.handle("approvals_list", { channelId: channel.id, status: "pending" })[0] ?? null);
  assert.equal(ap.rootTaskId, matter.id);
  engine.handle("approval_resolve", { approvalId: ap.id, status: "rejected", chosenOptionId: "decline" });

  const finished = await waitUntil(() => {
    const detail = engine.handle("background_detail", { taskId: matter.id });
    return detail.task.status !== "running" && detail.task.status !== "queued" ? detail : null;
  });
  assert.equal(finished.task.status, "completed");
  assert.notEqual(finished.task.matterPhase, "cancelled");
});

test("PauseableTimeout pauses countdown while waiting for human approval", async () => {
  let fired = false;
  const pt = new PauseableTimeout(5_000, () => { fired = true; });
  pt.pause();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fired, false);
  pt.resume();
  pt.dispose();
  assert.equal(fired, false);
});

test("Windows Gemini sends tools via ACP and does not retry without them after startup failure", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-gemini-acp-");
  const command = writeMockRuntime(dir, "gemini", 'console.log("unexpected plain CLI run");');
  const mcpEndpoint = { url: "http://127.0.0.1:1/mcp", token: "fixture" };
  const calls = [];
  const adapter = new CliProcessAdapter({
    async run(request, emit) {
      calls.push(request);
      emit({ type: "failed", error: "catalog unavailable" });
    },
  });
  const events = [];
  await adapter.run({
    runId: "gemini-mcp", channelId: "ch", cwd: dir, taskDir: dir,
    prompt: "hello", systemContext: "", attachments: [], mcpEndpoint,
    agent: { id: "gem", name: "Gemini", executionSafetyMode: "workspace_write" },
    provider: {
      id: "rt:gemini", name: "Gemini", kind: "cli_process", preset: "gemini",
      command, config: { model: "gemini-2.5-flash", env: { TEST_VALUE: "1" } },
    },
    signal: new AbortController().signal, timeoutMs: 5_000,
  }, (event) => events.push(event));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mcpEndpoint, mcpEndpoint);
  assert.equal(await calls[0].onPermissionRequest({}), "rejected");
  assert.deepEqual(calls[0].provider.config, {
    model: "gemini-2.5-flash", env: { TEST_VALUE: "1" }, args: ["--acp"],
  });
  assert.deepEqual(events, [{ type: "failed", error: "catalog unavailable" }]);
  assert.equal(existsSync(join(dir, "gemini-mcp-settings.json")), false);
});

test("CliProcessAdapter falls back cleanly if an ACP-capable binary fails before session startup", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  onCleanup(clearCliInteractiveProtocolCache);
  const mockGemini = writeMockRuntime(dir, "gemini", `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Options:\\n  --acp  Experimental ACP mode");
  process.exit(0);
}
if (args.includes("--acp")) {
  process.stderr.write("ACP unsupported in this environment\\n");
  process.exit(1);
}
console.log(JSON.stringify({ type: "message", role: "assistant", content: "FALLBACK_CLI_OK" }));
console.log(JSON.stringify({ type: "result", status: "success" }));
`);

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());

  const events = [];
  const controller = new AbortController();
  await adapter.run({
    runId: "fallback-1",
    channelId: "ch-1",
    agent: {
      id: "agent:gem",
      slug: "gem",
      name: "Gemini",
      description: "",
      avatar: { icon: "bot" },
      runtimeProviderId: "rt:gemini",
      systemPrompt: "",
      workspacePolicy: "shared",
      executionSafetyMode: "workspace_write",
      skillIds: [],
      extensionIds: [],
      mcpPolicy: { team: false, artifacts: false, memoryRead: false, memoryWrite: false, extensions: false },
      memoryMode: "private_only",
      maxConcurrency: 1,
      isBuiltin: false,
      archived: false,
      createdAt: 0,
      updatedAt: 0,
    },
    provider: {
      id: "rt:gemini",
      name: "Gemini CLI",
      kind: "cli_process",
      preset: "gemini",
      command: mockGemini,
      config: BUILTIN_CLI_PRESETS.gemini.config,
      available: true,
      createdAt: 0,
      updatedAt: 0,
    },
    cwd: dir,
    prompt: "hello",
    systemContext: "",
    attachments: [],
    taskDir: dir,
    timeoutMs: 10_000,
    signal: controller.signal,
    onPermissionRequest: async () => ({ status: "approved", chosenOptionId: "accept" }),
  }, (ev) => events.push(ev));

  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "Should fall back to standard CLI and complete");
  assert.ok(completed.finalText.includes("FALLBACK_CLI_OK"));
});

test("matter executionSafetyMode persists in SQLite across restart, propagates to subtasks/followups, and clears to inherit partner default", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  let store = new AgentStore(dir);
  onCleanup(() => store?.close());
  let engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine?.close());

  // Partner without a bound external runtime provider so tasks stay queued cleanly for deterministic DB assertions
  const agent = engine.handle("agent_upsert", {
    id: "agent:task-safety-owner",
    slug: "task-safety-owner",
    name: "任务负责人",
    executionSafetyMode: "approve_high_risk",
  });

  const created = await engine.handle("matter_create", {
    requestId: "matter-safety-persist-1",
    title: "任务级审批策略持久化验证",
    text: "请整理文档并输出结论",
    ownerAgentId: agent.id,
    executionSafetyMode: "auto_approve",
  });
  assert.equal(created.task.executionSafetyMode, "auto_approve");

  const subtask = store.createBackgroundTask({
    requestId: "subtask-safety-inherit-1",
    title: "子任务自动继承",
    text: "执行子步骤",
    parentTaskId: created.task.id,
    rootTaskId: created.task.id,
    channelId: created.task.channelId,
    assigneeAgentId: agent.id,
    taskKind: "subtask",
  });
  assert.equal(subtask.executionSafetyMode, "auto_approve");

  // Simulate app restart against the same SQLite directory
  engine.close();
  engine = undefined;
  store.close();
  store = undefined;
  store = new AgentStore(dir);
  engine = new AgentEngine(store, async () => ({}), () => {});

  const reloadedXray = engine.handle("matter_xray", { taskId: created.task.id });
  assert.equal(reloadedXray.matter.task.executionSafetyMode, "auto_approve");
  assert.equal(store.background.findTask(subtask.id)?.executionSafetyMode, "auto_approve");

  // Immediate RPC update propagates to root task and subtasks
  const escalated = engine.handle("matter_set_safety_mode", {
    taskId: created.task.id,
    executionSafetyMode: "full_auto",
  });
  assert.equal(escalated.task.executionSafetyMode, "full_auto");
  assert.equal(store.background.findTask(subtask.id)?.executionSafetyMode, "full_auto");

  // Follow-up instruction without explicit executionSafetyMode inherits current persisted override
  const instructedXray = engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "继续补充第二部分",
  });
  assert.equal(instructedXray.matter.task.executionSafetyMode, "full_auto");
  const followups = store.background.listFollowupsForMatter(created.task.id);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].executionSafetyMode, "full_auto");

  // Clearing override (null) resets root + children to undefined
  const cleared = engine.handle("matter_set_safety_mode", {
    taskId: created.task.id,
    executionSafetyMode: null,
  });
  assert.equal(cleared.task.executionSafetyMode, undefined);
  assert.equal(store.background.findTask(subtask.id)?.executionSafetyMode, undefined);
  assert.equal(store.background.findTask(followups[0].id)?.executionSafetyMode, undefined);
});

test("new partners, tasks, and project bootstrap tasks default to auto_approve regardless of legacy partner modes", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-default-auto-approve-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "默认帮我批准测试", activate: true });

  // 1. Newly created partner defaults to auto_approve
  const freshPartner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "新建伙伴",
  });
  assert.equal(freshPartner.executionSafetyMode, "auto_approve");

  // 2. Legacy partner with approve_high_risk: new task still defaults to auto_approve
  const legacyPartner = engine.handle("agent_upsert", {
    id: freshPartner.id,
    orgId: org.id,
    name: "旧模式伙伴",
    executionSafetyMode: "approve_high_risk",
  });
  assert.equal(legacyPartner.executionSafetyMode, "approve_high_risk");

  const newTask = await engine.handle("matter_create", {
    orgId: org.id,
    requestId: "matter-default-auto-1",
    title: "新任务默认帮我批准",
    text: "执行一次常规整理",
    ownerAgentId: legacyPartner.id,
  });
  assert.equal(newTask.task.executionSafetyMode, "auto_approve");

  // 3. Explicit task mode override is still honored (e.g., readonly)
  const explicitReadonlyTask = await engine.handle("matter_create", {
    orgId: org.id,
    requestId: "matter-explicit-readonly-1",
    title: "显式只读任务",
    text: "只读核查",
    ownerAgentId: legacyPartner.id,
    executionSafetyMode: "readonly",
  });
  assert.equal(explicitReadonlyTask.task.executionSafetyMode, "readonly");

  // 4. Newly created project bootstrap task defaults to auto_approve even with legacy partner mode
  const project = engine.handle("project_upsert", {
    orgId: org.id,
    name: "新项目",
  });
  const bootstrapTask = engine.handle("project_bootstrap_task", { projectId: project.id });
  assert.equal(bootstrapTask.task.executionSafetyMode, "auto_approve");
});

test("Codex App Server supports live mid-turn turn/steer via matter_instruct without queueing a duplicate followup", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockCodex = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const threadId = "thr-steer-live-1";
const turnId = "turn-steer-1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex-steer/1.0" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: { id: threadId },
        model: "gpt-5.4",
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: { type: "workspaceWrite", networkAccess: true, writableRoots: [] },
      },
    });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
    // Stay in-progress waiting for turn/steer from Keyline!
  } else if (msg.method === "turn/steer") {
    if (msg.params.threadId !== threadId || msg.params.expectedTurnId !== turnId) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "turn mismatch" } });
      return;
    }
    const textInput = (msg.params.input || []).find((i) => i.type === "text")?.text || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId } });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId: "msg-steer", delta: "STEER_RECEIVED:" + textInput },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turnId, turn: { id: turnId, status: "completed", items: [], error: null } },
    });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex-steer",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:codex-steer",
    slug: "codex-steer",
    name: "开发工程师",
    runtimeProviderId: provider.id,
    executionSafetyMode: "workspace_write",
  });

  const created = await engine.handle("matter_create", {
    requestId: "matter-steer-1",
    title: "实时插话验证",
    text: "开始长时间分析任务",
    ownerAgentId: agent.id,
  });

  // Wait until Codex turn/start has bound and registered the live steer handler
  await waitUntil(() => {
    const xray = engine.handle("matter_xray", { taskId: created.task.id });
    return xray.hasActiveLeadTurn && xray.canSteerActiveTurn ? xray : null;
  });

  // Send mid-run steer instruction
  const steeredXray = await engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "等一下！不要往 macbuild 提代码",
    deliveryMode: "steer",
  });
  assert.equal(store.background.listFollowupsForMatter(created.task.id).length, 0, "steer must not enqueue a duplicate followup task");
  const steerMail = steeredXray.timeline.find((ev) => ev.kind === "mail" && ev.subKind === "boss_instruction");
  assert.ok(steerMail, "steer instruction should be recorded on timeline");
  assert.equal(steerMail.metadata?.deliveryMode, "steer");

  // Wait for the steered root turn to finish and confirm it received our steer message
  const finished = await waitUntil(() => {
    const task = store.backgroundDetail(created.task.id, false).task;
    return task.status === "completed" ? task : null;
  });
  assert.match(finished.result?.text || "", /STEER_RECEIVED:/);
  assert.match(finished.result?.text || "", /不要往 macbuild 提代码/);
});

test("matter_cancel_followup cancels only the queued item and matter_prioritize_followup interrupts active turn to run immediately", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockCodex = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const threadId = "thr-interrupt-1";
let turnId = "turn-int-1";
let resumed = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex-int/1.0" } });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId }, model: "gpt-5.4" } });
  } else if (msg.method === "thread/resume") {
    resumed = true;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId || threadId }, model: "gpt-5.4" } });
  } else if (msg.method === "turn/start") {
    const textInput = (msg.params.input || []).find((i) => i.type === "text")?.text || "";
    turnId = textInput.includes("立刻切过来核查") ? "turn-int-2" : "turn-int-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
    if (textInput.includes("立刻切过来核查")) {
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "msg-2", delta: JSON.stringify({ ok: true, resumed }) },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turnId, turn: { id: turnId, status: "completed", items: [], error: null } },
      });
    }
    // Otherwise hold open until interrupted!
  } else if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turnId, turn: { id: turnId, status: "interrupted", items: [], error: null } },
    });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex-int",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:codex-int",
    slug: "codex-int",
    name: "开发工程师",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const channel = engine.handle("channel_create", {
    kind: "direct",
    title: "打断与插队测试",
    primaryAgentId: agent.id,
  });

  const rootTask = store.createBackgroundTask({
    requestId: "matter-int-1",
    title: "打断与插队验证",
    text: "长耗时分析任务",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
    matterPhase: "running",
    workspaceMode: "shared",
  });
  engine.tickBackground();

  await waitUntil(() => {
    const xray = engine.handle("matter_xray", { taskId: rootTask.id });
    return xray.hasActiveLeadTurn && xray.canSteerActiveTurn ? xray : null;
  });

  // Explicitly queue two followups behind the running root turn
  engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "第一条可取消的排队消息",
    deliveryMode: "queue",
  });
  engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "第二条需要立刻切过来核查",
    deliveryMode: "queue",
  });

  const queuedFollowups = store.background.listFollowupsForMatter(rootTask.id);
  assert.equal(queuedFollowups.length, 2);
  assert.equal(queuedFollowups[0].status, "queued");
  assert.equal(queuedFollowups[1].status, "queued");

  // 1. Cancel ONLY the first queued followup — root must stay running!
  engine.handle("matter_cancel_followup", { taskId: queuedFollowups[0].id });
  const cancelledFirst = store.background.findTask(queuedFollowups[0].id);
  assert.equal(cancelledFirst?.status, "stopped");
  assert.equal(cancelledFirst?.error, "已取消排队");
  assert.equal(store.background.findTask(rootTask.id)?.status, "running");

  // 2. Prioritize the second queued followup — interrupts root turn and launches followup #2 immediately!
  engine.handle("matter_prioritize_followup", { taskId: queuedFollowups[1].id });

  const doneSecond = await waitUntil(() => {
    const f = store.backgroundDetail(queuedFollowups[1].id, false).task;
    return f.status === "completed" ? f : null;
  });
  assert.equal(store.background.findTask(rootTask.id)?.status, "stopped");
  const payload = JSON.parse(doneSecond.result?.text || "{}");
  assert.equal(payload.ok, true);
  assert.equal(payload.resumed, true, "prioritized followup should seamlessly resume the same Codex thread");
});

test("idle matter_instruct and matter_retry_with_runtime start immediately without flashing followup_queued", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-no-queued-flash-");

  const mockCodex = join(dir, "mock-codex-immediate.mjs");
  writeFileSync(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadId = "thr-no-flash-1";
let turnId = "turn-no-flash-1";
let turnSeq = 0;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    if (msg.params?.threadId) threadId = msg.params.threadId;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
  } else if (msg.method === "turn/start") {
    turnSeq += 1;
    turnId = "turn-no-flash-" + turnSeq;
    const textInput = (msg.params?.input || []).map((i) => i.text || "").join("\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
    if (!textInput.includes("长耗时阻塞")) {
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "msg-" + turnSeq, delta: "DONE:" + turnSeq },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turnId, turn: { id: turnId, status: "completed", items: [], error: null } },
      });
    }
  } else if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turnId, turn: { id: turnId, status: "interrupted", items: [], error: null } },
    });
  }
});
`, { mode: 0o755 });

  const publishedSnapshots = [];
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), (snapshot) => {
    publishedSnapshots.push(snapshot);
  });
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex-no-flash",
    name: "Codex Immediate",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:codex-no-flash",
    slug: "codex-no-flash",
    name: "Mofli 开发工程师",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const channel = engine.handle("channel_create", {
    kind: "direct",
    title: "无排队闪烁测试",
    primaryAgentId: agent.id,
  });

  const rootTask = store.createBackgroundTask({
    requestId: "matter-no-flash-1",
    title: "无闪烁验证",
    text: "初始完成任务",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
    matterPhase: "running",
    workspaceMode: "shared",
  });
  engine.tickBackground();

  await waitUntil(() => {
    const task = store.backgroundDetail(rootTask.id, false).task;
    return task.status === "completed" ? task : null;
  });

  // 1. Send a normal follow-up on an idle Matter -> must synchronously enter "running" with a run attached,
  //    never returning followup_queued or publishing a transient queued snapshot for the new followup.
  publishedSnapshots.length = 0;
  const xrayAfterInstruct = await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "顺手检查一下测试状态",
  });
  const followupsAfter1 = store.background.listFollowupsForMatter(rootTask.id);
  assert.equal(followupsAfter1.length, 1);
  const f1 = followupsAfter1[0];
  const f1Event = xrayAfterInstruct.timeline.find((ev) => ev.kind === "followup" && ev.taskId === f1.id);
  assert.ok(f1Event, "expected followup timeline item");
  assert.equal(f1Event.subKind, "followup_running", "idle matter_instruct must not return followup_queued");
  assert.equal(f1Event.metadata?.status, "running");
  assert.ok(xrayAfterInstruct.runsByTask[f1.id], "idle matter_instruct must already attach a run");
  const sawQueuedF1Snapshot = publishedSnapshots.some((snap) =>
    (snap.backgroundTasks ?? []).some((t) => t.id === f1.id && t.status === "queued"),
  );
  assert.equal(sawQueuedF1Snapshot, false, "must not broadcast a transient queued snapshot before running");

  await waitUntil(() => {
    const task = store.backgroundDetail(f1.id, false).task;
    return task.status === "completed" ? task : null;
  });

  // 2. Retry with runtime on an idle Matter -> must also start synchronously without returning followup_queued.
  const xrayAfterRetry = await engine.handle("matter_retry_with_runtime", {
    taskId: rootTask.id,
    runtimeProviderId: provider.id,
    instruction: "换引擎复核一次",
  });
  const followupsAfter2 = store.background.listFollowupsForMatter(rootTask.id);
  assert.equal(followupsAfter2.length, 2);
  const f2 = followupsAfter2[1];
  const f2Event = xrayAfterRetry.timeline.find((ev) => ev.kind === "followup" && ev.taskId === f2.id);
  assert.ok(f2Event, "expected retry followup timeline item");
  assert.equal(f2Event.subKind, "followup_running", "idle matter_retry_with_runtime must not return followup_queued");
  assert.ok(xrayAfterRetry.runsByTask[f2.id]);

  await waitUntil(() => {
    const task = store.backgroundDetail(f2.id, false).task;
    return task.status === "completed" ? task : null;
  });

  // 3. While an active turn IS running:
  //    - deliveryMode: "queue" stays followup_queued without switching flag
  //    - deliveryMode: "interrupt" carries metadata.deliveryMode === "interrupt" so UI renders switching instead of queued
  await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "长耗时阻塞任务",
  });
  await waitUntil(() => {
    const xray = engine.handle("matter_xray", { taskId: rootTask.id });
    return xray.hasActiveLeadTurn && xray.canSteerActiveTurn ? xray : null;
  });

  const queuedXray = await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "明确排队等待的消息",
    deliveryMode: "queue",
  });
  const fQueued = store.background.listFollowupsForMatter(rootTask.id).at(-1);
  const fQueuedEvent = queuedXray.timeline.find((ev) => ev.kind === "followup" && ev.taskId === fQueued.id);
  assert.equal(fQueuedEvent?.subKind, "followup_queued");
  assert.equal(fQueuedEvent?.metadata?.deliveryMode, "queue");
  assert.notEqual(fQueuedEvent?.metadata?.switching, true);

  const prioritizedXray = await engine.handle("matter_prioritize_followup", {
    taskId: fQueued.id,
  });
  const fPrioritizedEvent = prioritizedXray.timeline.find((ev) => ev.kind === "followup" && ev.taskId === fQueued.id);
  assert.ok(
    fPrioritizedEvent?.subKind === "followup_running" || fPrioritizedEvent?.metadata?.switching === true,
    "prioritized followup should either be running or flagged as switching",
  );
  await waitUntil(() => {
    const task = store.backgroundDetail(fQueued.id, false).task;
    return task.status === "completed" ? task : null;
  });

  // Interrupt mode during an active turn should tag followup with deliveryMode: "interrupt"
  await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "长耗时阻塞第二轮",
  });
  await waitUntil(() => {
    const xray = engine.handle("matter_xray", { taskId: rootTask.id });
    return xray.hasActiveLeadTurn && xray.canSteerActiveTurn ? xray : null;
  });
  const interruptXray = await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "立刻打断切过来",
    deliveryMode: "interrupt",
  });
  const fInterrupt = store.background.listFollowupsForMatter(rootTask.id).at(-1);
  const fInterruptEvent = interruptXray.timeline.find((ev) => ev.kind === "followup" && ev.taskId === fInterrupt.id);
  assert.equal(fInterruptEvent?.metadata?.deliveryMode, "interrupt");
  await waitUntil(() => {
    const task = store.backgroundDetail(fInterrupt.id, false).task;
    return task.status === "completed" ? task : null;
  });
});

test("same-partner running subtask or review exposes hasActiveLeadTurn, unblocks matter_prioritize_followup, and isolates peer subtasks", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-subtask-lock-");
  const mockCodex = writeMockRuntime(dir, "codex-subtask", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadSeq = 0;
let threadId = "thr-sub-1";
let turnId = "turn-sub-1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex-subtask/1.0" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    threadSeq += 1;
    threadId = msg.params?.threadId || ("thr-sub-" + threadSeq);
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId }, model: "gpt-5.4" } });
  } else if (msg.method === "turn/start") {
    const textInput = (msg.params?.input || []).map((i) => i.text || "").join("\\n");
    turnId = "turn-sub-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
    if (!textInput.includes("HOLD_OPEN")) {
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "msg-" + turnId, delta: "OK:" + textInput.slice(0, 40) },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turnId, turn: { id: turnId, status: "completed", items: [], error: null } },
      });
    }
  } else if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turnId, turn: { id: turnId, status: "interrupted", items: [], error: null } },
    });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const primaryProvider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex-primary",
    name: "Codex Primary",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const relayProvider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex-relay",
    name: "Codex Relay",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const owner = engine.handle("agent_upsert", {
    id: "agent:owner-sublock",
    slug: "owner-sublock",
    name: "幕僚长",
    runtimeProviderId: primaryProvider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const peer = engine.handle("agent_upsert", {
    id: "agent:peer-sublock",
    slug: "peer-sublock",
    name: "协作研发",
    runtimeProviderId: primaryProvider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const channel = engine.handle("channel_create", {
    kind: "direct",
    title: "同伙伴子任务排队回归",
    primaryAgentId: owner.id,
  });

  const rootTask = store.createBackgroundTask({
    requestId: "matter-sublock-1",
    title: "精雕重拓扑验证",
    text: "先完成首轮",
    channelId: channel.id,
    assigneeAgentId: owner.id,
    ownerAgentId: owner.id,
    taskKind: "matter",
    matterPhase: "running",
    workspaceMode: "shared",
  });
  engine.tickBackground();
  await waitUntil(() => (store.backgroundDetail(rootTask.id, false).task.status === "completed" ? true : null));

  // 1. Same-partner cross-engine relay subtask (taskKind: "subtask", same assigneeAgentId)
  const relay = engine.orchestrator.dispatchMatterHandoff({
    channelId: channel.id,
    rootTaskId: rootTask.id,
    sourceTaskId: rootTask.id,
    fromAgentId: owner.id,
    toAgentId: owner.id,
    fromProviderId: primaryProvider.id,
    toProviderId: relayProvider.id,
    subject: "精雕重拓扑",
    summary: "HOLD_OPEN 正在调用 browser_snapshot",
    intent: "collaborate",
  });
  assert.ok(relay.wokenTaskId);
  const relayTask = store.background.findTask(relay.wokenTaskId);
  assert.equal(relayTask?.taskKind, "subtask");
  engine.tickBackground();

  await waitUntil(() => {
    const sub = store.background.findTask(relay.wokenTaskId);
    return sub?.status === "running" && engine.backgroundRuns.size > 0 ? sub : null;
  });

  const xrayWhileRelayRunning = engine.handle("matter_xray", { taskId: rootTask.id });
  assert.equal(
    xrayWhileRelayRunning.hasActiveLeadTurn,
    true,
    "same-owner running relay subtask must report hasActiveLeadTurn=true",
  );
  assert.equal(
    xrayWhileRelayRunning.canSteerActiveTurn,
    false,
    "delegated relay subtask must not advertise live steer",
  );

  // Queue a followup behind the running relay subtask
  await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "这个建模是对的吗？",
    deliveryMode: "queue",
  });
  const queuedFollowup = store.background.listFollowupsForMatter(rootTask.id).at(-1);
  assert.ok(queuedFollowup);
  assert.equal(queuedFollowup.status, "queued");

  // Prioritize ("直接发送") must interrupt the running relay subtask and run the followup!
  const prioritizedXray = engine.handle("matter_prioritize_followup", { taskId: queuedFollowup.id });
  const prioritizedEv = prioritizedXray.timeline.find((ev) => ev.kind === "followup" && ev.taskId === queuedFollowup.id);
  assert.ok(
    prioritizedEv?.subKind === "followup_running" || prioritizedEv?.metadata?.switching === true,
    "prioritizing queued followup blocked by same-owner subtask must switch instead of snapping back to queued",
  );
  // Repeating prioritize while the live relay run is still winding down must NOT prematurely
  // orphan-kill the live run or launch a concurrent second run in the same worktree/session.
  engine.handle("matter_prioritize_followup", { taskId: queuedFollowup.id });
  assert.ok(engine.backgroundRuns.size <= 1, "repeated prioritize must never launch a concurrent run");

  await waitUntil(() => {
    const f = store.backgroundDetail(queuedFollowup.id, false).task;
    return f.status === "completed" ? f : null;
  });
  assert.equal(store.background.findTask(relay.wokenTaskId)?.status, "stopped");

  // 2. Same-partner review turn (taskKind: "review") must expose hasActiveLeadTurn=true,
  //    refuse in-turn steering (canSteerActiveTurn=false), and interrupt cleanly on auto/insert!
  const reviewRelay = engine.orchestrator.dispatchMatterHandoff({
    channelId: channel.id,
    rootTaskId: rootTask.id,
    sourceTaskId: queuedFollowup.id,
    fromAgentId: owner.id,
    toAgentId: owner.id,
    fromProviderId: primaryProvider.id,
    toProviderId: relayProvider.id,
    subject: "独立复核",
    summary: "HOLD_OPEN 复核中",
    intent: "review",
  });
  assert.ok(reviewRelay.wokenTaskId);
  assert.equal(store.background.findTask(reviewRelay.wokenTaskId)?.taskKind, "review");
  engine.tickBackground();

  await waitUntil(() => {
    const rev = store.background.findTask(reviewRelay.wokenTaskId);
    return rev?.status === "running" && engine.backgroundRuns.size > 0 ? rev : null;
  });

  const xrayWhileReviewRunning = engine.handle("matter_xray", { taskId: rootTask.id });
  assert.equal(xrayWhileReviewRunning.hasActiveLeadTurn, true, "same-owner running review must report hasActiveLeadTurn=true");
  assert.equal(xrayWhileReviewRunning.canSteerActiveTurn, false, "review turn must not advertise live steer");

  await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "直接按最新结论推进",
    deliveryMode: "auto",
  });
  const afterReviewFollowup = store.background.listFollowupsForMatter(rootTask.id).at(-1);
  assert.ok(afterReviewFollowup);
  await waitUntil(() => {
    const f = store.backgroundDetail(afterReviewFollowup.id, false).task;
    return f.status === "completed" ? f : null;
  });
  assert.equal(store.background.findTask(reviewRelay.wokenTaskId)?.status, "stopped");

  // 3. Peer-partner running subtask (peer.id !== owner.id):
  //    - must NOT mark owner's hasActiveLeadTurn=true
  //    - prioritizing a queued followup explicitly targeting peer MUST interrupt peer's subtask
  const peerRelay = engine.orchestrator.dispatchMatterHandoff({
    channelId: channel.id,
    rootTaskId: rootTask.id,
    sourceTaskId: afterReviewFollowup.id,
    fromAgentId: owner.id,
    toAgentId: peer.id,
    subject: "协作子任务",
    summary: "HOLD_OPEN 协作伙伴执行中",
    intent: "collaborate",
  });
  assert.ok(peerRelay.wokenTaskId);
  engine.tickBackground();

  await waitUntil(() => {
    const sub = store.background.findTask(peerRelay.wokenTaskId);
    return sub?.status === "running" && engine.backgroundRuns.size > 0 ? sub : null;
  });

  const xrayWhilePeerRunning = engine.handle("matter_xray", { taskId: rootTask.id });
  assert.equal(
    xrayWhilePeerRunning.hasActiveLeadTurn,
    false,
    "peer-only running subtask must keep owner's hasActiveLeadTurn=false",
  );

  // Queue a followup targeting the busy peer, then prioritize it
  await engine.handle("matter_instruct", {
    taskId: rootTask.id,
    instruction: "切到新排查点",
    assigneeAgentId: peer.id,
    deliveryMode: "queue",
  });
  const peerQueuedFollowup = store.background.listFollowupsForMatter(rootTask.id).at(-1);
  assert.ok(peerQueuedFollowup);
  assert.equal(peerQueuedFollowup.status, "queued");
  assert.equal(peerQueuedFollowup.assigneeAgentId, peer.id);

  engine.handle("matter_prioritize_followup", { taskId: peerQueuedFollowup.id });
  await waitUntil(() => {
    const f = store.backgroundDetail(peerQueuedFollowup.id, false).task;
    return f.status === "completed" ? f : null;
  });
  assert.equal(store.background.findTask(peerRelay.wokenTaskId)?.status, "stopped");
});

test("AgentEngine persists Codex MCP elicitation always-grants across channels, cascades parallel pending approvals, and supports revoke", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockCodex = writeMockRuntime(dir, "codex", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let mode = "single";
const collected = {};
let remaining = 0;
const threadId = "thr-cua-1";
const turnId = "turn-cua-1";

function maybeFinish() {
  if (remaining > 0) return;
  send({
    jsonrpc: "2.0",
    method: "item/agentMessage/delta",
    params: { threadId, turnId, itemId: "m-1", delta: JSON.stringify(collected) },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } },
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/test" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId }, model: "gpt-5.4" } });
  } else if (msg.method === "turn/start") {
    const text = msg.params?.input?.[0]?.text || "";
    mode = text.includes("PARALLEL_CUA") ? "parallel" : (text.includes("XCODE_CUA") ? "xcode" : "single");
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    if (mode === "parallel") {
      remaining = 2;
      send({
        jsonrpc: "2.0",
        id: "el-par-1",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "cua_repl",
          mode: "form",
          message: 'Allow Computer Use to use "Safari"?',
          requestedSchema: { type: "object", properties: {} },
          _meta: { persist: ["session", "always"] },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "el-par-2",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "cua_repl",
          mode: "form",
          message: 'Allow Computer Use to use "Simulator"?',
          requestedSchema: { type: "object", properties: {} },
          _meta: { persist: ["session", "always"] },
        },
      });
    } else if (mode === "xcode") {
      remaining = 1;
      send({
        jsonrpc: "2.0",
        id: "el-xcode-1",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "cua_repl",
          mode: "form",
          message: 'Allow Computer Use to use "Xcode"?',
          requestedSchema: { type: "object", properties: {} },
          _meta: { persist: ["session", "always"] },
        },
      });
    } else {
      remaining = 1;
      send({
        jsonrpc: "2.0",
        id: "el-iphone-1",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "cua_repl",
          mode: "form",
          message: 'Allow Computer Use to use "iPhone Mirroring"?',
          requestedSchema: { type: "object", properties: {} },
          _meta: { persist: ["session", "always"] },
        },
      });
    }
  } else if (typeof msg.id === "string" && msg.id.startsWith("el-")) {
    collected[msg.id] = msg.result;
    remaining -= 1;
    maybeFinish();
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:codex-cua",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: mockCodex,
    config: BUILTIN_CLI_PRESETS.codex.config,
    available: true,
  });
  const agent = engine.handle("agent_upsert", {
    id: "agent:cua-dev",
    slug: "cua-dev",
    name: "superun 开发工程师",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const ch1 = engine.handle("channel_create", {
    kind: "team",
    title: "iPhone Mirroring 测试 1",
    primaryAgentId: agent.id,
  });
  const ch2 = engine.handle("channel_create", {
    kind: "team",
    title: "iPhone Mirroring 测试 2",
    primaryAgentId: agent.id,
  });

  // 1. Turn 1 in ch1: user clicks "始终允许" (accept_always)
  const run1 = engine.handle("send", {
    requestId: "cua-always-1",
    channelId: ch1.id,
    text: "操作 iPhone Mirroring",
  });
  const ap1 = await waitUntil(() => engine.handle("approvals_list", { channelId: ch1.id, status: "pending" })[0] ?? null);
  assert.deepEqual(ap1.options.map((o) => o.id), ["accept", "accept_session", "accept_always", "decline"]);
  engine.handle("approval_resolve", { approvalId: ap1.id, status: "approved", chosenOptionId: "accept_always" });
  const snap1 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch1.id });
    const r = s.runs.find((x) => x.id === run1.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap1.runs[0].status, "completed");
  assert.deepEqual(JSON.parse(snap1.messages.at(-1).text)["el-iphone-1"], {
    action: "accept",
    content: {},
    _meta: { persist: "always" },
  });

  // Verify persisted grant is listed via RPC
  const listed = engine.handle("mcp_elicitation_grants_list", {});
  assert.equal(listed.grants.length, 1);
  assert.equal(listed.grants[0].serverName, "cua_repl");

  // 2. Turn 2 in a brand-new channel ch2 (fresh codex app-server process):
  //    must auto-approve with ZERO popups and still send persist="always"
  const run2 = engine.handle("send", {
    requestId: "cua-always-2",
    channelId: ch2.id,
    text: "新会话再次操作 iPhone Mirroring",
  });
  const snap2 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch2.id });
    const r = s.runs.find((x) => x.id === run2.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap2.runs[0].status, "completed");
  assert.equal(engine.handle("approvals_list", { channelId: ch2.id }).length, 0);
  assert.deepEqual(JSON.parse(snap2.messages.at(-1).text)["el-iphone-1"], {
    action: "accept",
    content: {},
    _meta: { persist: "always" },
  });

  // 3. Parallel pending approvals in ch2: clicking "本会话放行" on one immediately cascades to the other
  const run3 = engine.handle("send", {
    requestId: "cua-parallel-3",
    channelId: ch2.id,
    text: "PARALLEL_CUA",
  });
  const parallelPending = await waitUntil(() => {
    const list = engine.handle("approvals_list", { channelId: ch2.id, status: "pending" });
    return list.length === 2 ? list : null;
  });
  engine.handle("approval_resolve", {
    approvalId: parallelPending[0].id,
    status: "approved",
    chosenOptionId: "accept_session",
  });
  const snap3 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch2.id });
    const r = s.runs.find((x) => x.id === run3.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap3.runs[0].status, "completed");
  assert.equal(engine.handle("approvals_list", { channelId: ch2.id, status: "pending" }).length, 0);
  const res3 = JSON.parse(snap3.messages.at(-1).text);
  assert.deepEqual(res3["el-par-1"], { action: "accept", content: {}, _meta: { persist: "session" } });
  assert.deepEqual(res3["el-par-2"], { action: "accept", content: {}, _meta: { persist: "session" } });

  // 4. Follow-up turn in the SAME channel ch2 (new codex app-server process) asking for a new app (Xcode):
  //    ch2 session grant covers all cua_repl confirmations across turns without popping up!
  const run4 = engine.handle("send", {
    requestId: "cua-session-followup-4",
    channelId: ch2.id,
    text: "XCODE_CUA",
  });
  const snap4 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch2.id });
    const r = s.runs.find((x) => x.id === run4.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap4.runs[0].status, "completed");
  assert.deepEqual(JSON.parse(snap4.messages.at(-1).text)["el-xcode-1"], {
    action: "accept",
    content: {},
    _meta: { persist: "session" },
  });

  // 5. Revoke the persisted grant -> prompts again in ch1
  const revokeRes = engine.handle("mcp_elicitation_grant_revoke", { id: listed.grants[0].id });
  assert.equal(revokeRes.removed, true);
  assert.equal(revokeRes.grants.length, 0);

  const run5 = engine.handle("send", {
    requestId: "cua-after-revoke-5",
    channelId: ch1.id,
    text: "撤销后再次操作 iPhone Mirroring",
  });
  const ap5 = await waitUntil(() => engine.handle("approvals_list", { channelId: ch1.id, status: "pending" })[0] ?? null);
  engine.handle("approval_resolve", { approvalId: ap5.id, status: "rejected", chosenOptionId: "decline" });
  const snap5 = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: ch1.id });
    const r = s.runs.find((x) => x.id === run5.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap5.runs[0].status, "completed");
  assert.deepEqual(JSON.parse(snap5.messages.at(-1).text)["el-iphone-1"], {
    action: "decline",
    content: null,
    _meta: null,
  });
});

test("AcpLocalAdapter safely bounds oversized multi-line agy CommandLine approvals and never crashes on callback errors", async (t) => {
  clearCliInteractiveProtocolCache();
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  onCleanup(clearCliInteractiveProtocolCache);
  const longMultiLineCommand = [
    'S="/Users/dev/CodeRepo/superun"',
    'echo "=== macbuild local branches ==="',
    "for b in feat/20261201/app-native-phase1 feat/20261202/wechat-auth fix/20261203/wechat-auth-nonblocking-build; do",
    '  echo "[$b] $(git -C "$S/superun-macbuild" log --oneline origin/main..$b)"',
    "done",
    `# padding ${"x".repeat(1200)}`,
  ].join("\n");
  const hugeExtraBlob = "z".repeat(40_000);

  const mockAgy = writeMockRuntime(dir, "agy", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stderr.write("Available subcommands:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const LONG_CMD = ${JSON.stringify(longMultiLineCommand)};
const HUGE_BLOB = ${JSON.stringify(hugeExtraBlob)};
let promptId = null;
let mode = "";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-long-sess" } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    mode = text.includes("AUTO_APPROVE_WECHAT") ? "auto" : "ask";
    send({
      jsonrpc: "2.0",
      id: "agy-long-perm-1",
      method: "session/request_permission",
      params: {
        toolCall: {
          toolCallId: "call_long_1",
          title: LONG_CMD,
          kind: "execute",
          rawInput: { CommandLine: LONG_CMD, hugePayload: HUGE_BLOB },
        },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      },
    });
  } else if (msg.id === "agy-long-perm-1" && promptId !== null) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ mode, outcome: msg.result?.outcome }) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`);

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: mockAgy,
    config: BUILTIN_CLI_PRESETS.agy.config,
    available: true,
  });

  // 1. workspace_write mode: oversized multi-line CommandLine (>1.3KB) + huge rawInput (>40KB)
  //    must cleanly create a bounded approval card instead of throwing and crashing agent-runner.
  const askAgent = engine.handle("agent_upsert", {
    id: "agent:agy-ask",
    slug: "agy-ask",
    name: "AGY 审批测试",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
  });
  const askChannel = engine.handle("channel_create", {
    kind: "team",
    title: "AGY 超长命令审批测试",
    primaryAgentId: askAgent.id,
  });
  const runAsk = engine.handle("send", {
    requestId: "agy-long-cmd-ask-1",
    channelId: askChannel.id,
    text: "ASK_LONG_CMD",
  });

  const pending = await waitUntil(() => engine.handle("approvals_list", { channelId: askChannel.id, status: "pending" })[0] ?? null);
  assert.ok(Buffer.byteLength(pending.title, "utf8") <= 320, `title exceeded 320 bytes: ${Buffer.byteLength(pending.title, "utf8")}`);
  assert.ok(!pending.title.includes("\n"), "approval title must be single-line");
  assert.ok(pending.title.includes("Antigravity CLI"));
  assert.ok(typeof pending.detail.command === "string" && pending.detail.command.includes("feat/20261202/wechat-auth"));
  assert.ok(Buffer.byteLength(JSON.stringify(pending.detail), "utf8") <= 32_768);
  engine.handle("approval_resolve", { approvalId: pending.id, status: "approved", chosenOptionId: "accept" });

  const snapAsk = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: askChannel.id });
    const r = s.runs.find((x) => x.id === runAsk.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snapAsk.runs[0].status, "completed", snapAsk.runs[0].error);
  assert.deepEqual(JSON.parse(snapAsk.messages.at(-1).text).outcome, { outcome: "selected", optionId: "allow_once" });

  // 2. auto_approve mode: same multi-line git command referencing feat/20261202/wechat-auth
  //    must auto-approve directly with zero popup cards.
  const autoAgent = engine.handle("agent_upsert", {
    id: "agent:agy-auto",
    slug: "agy-auto",
    name: "AGY 自动放行测试",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "auto_approve",
  });
  const autoChannel = engine.handle("channel_create", {
    kind: "team",
    title: "AGY wechat 分支命令自动放行",
    primaryAgentId: autoAgent.id,
  });
  const runAuto = engine.handle("send", {
    requestId: "agy-long-cmd-auto-1",
    channelId: autoChannel.id,
    text: "AUTO_APPROVE_WECHAT",
  });
  const snapAuto = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: autoChannel.id });
    const r = s.runs.find((x) => x.id === runAuto.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snapAuto.runs[0].status, "completed", snapAuto.runs[0].error);
  assert.equal(engine.handle("approvals_list", { channelId: autoChannel.id }).length, 0);
  assert.deepEqual(JSON.parse(snapAuto.messages.at(-1).text).outcome, { outcome: "selected", optionId: "allow_once" });

  // 3. Direct AcpLocalAdapter test: if onPermissionRequest rejects/throws, adapter catches it cleanly,
  //    sends a selected reject_once response back to ACP child, and NEVER produces an unhandledRejection.
  const { AcpLocalAdapter } = await import("./runtime-adapter.ts");
  const adapter = new AcpLocalAdapter();
  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount += 1; };
  process.on("unhandledRejection", onUnhandled);
  onCleanup(() => process.off("unhandledRejection", onUnhandled));
  onCleanup(() => adapter.dispose());

  const events = [];
  await adapter.run({
    runId: "acp-throw-test",
    channelId: "ch-throw",
    provider: {
      id: "rt:agy-direct",
      name: "Antigravity CLI",
      kind: "acp_local",
      preset: "agy",
      command: mockAgy,
      config: { args: ["acp", "--stdio"] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    agent: autoAgent,
    executionSafetyMode: "workspace_write",
    prompt: "ASK_THROW_TEST",
    systemContext: "",
    attachments: [],
    cwd: dir,
    taskDir: dir,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
    onPermissionRequest: async () => {
      throw new Error("simulated approval store error");
    },
  }, (ev) => events.push(ev));

  assert.equal(unhandledCount, 0, "onPermissionRequest rejection must not leak as unhandledRejection");
  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "ACP turn should still finish after cleanly rejecting failed permission callback");
  assert.deepEqual(JSON.parse(completed.finalText).outcome, { outcome: "selected", optionId: "reject_once" });
  assert.ok(events.some((e) => e.type === "cli_log" && e.stream === "stderr" && e.line.includes("simulated approval store error")));
});

test("PauseableTimeout supports activity-renewed idle watchdog, hard total ceiling, and nested pause/resume", async () => {
  // 1. Touching keeps the idle watchdog alive past idleTimeoutMs
  let reason1 = null;
  const pt1 = new PauseableTimeout(600, (r) => { reason1 = r; }, { idleTimeoutMs: 120, minTimeoutMs: 20 });
  for (let i = 0; i < 4; i += 1) {
    await new Promise((r) => setTimeout(r, 55));
    pt1.touch();
  }
  assert.equal(reason1, null, "active touch() calls must keep extending idleTimeoutMs");
  pt1.dispose();

  // 2. Silence past idleTimeoutMs triggers reason='idle'
  let reason2 = null;
  const pt2 = new PauseableTimeout(800, (r) => { reason2 = r; }, { idleTimeoutMs: 90, minTimeoutMs: 20 });
  await waitUntil(() => reason2 !== null, 600, 15);
  assert.equal(reason2, "idle");
  assert.equal(pt2.getReason(), "idle");
  pt2.dispose();

  // 3. Continuous activity past total timeout still triggers reason='total'
  let reason3 = null;
  const pt3 = new PauseableTimeout(180, (r) => { reason3 = r; }, { idleTimeoutMs: 120, minTimeoutMs: 20 });
  const touchLoop = setInterval(() => pt3.touch(), 35);
  try {
    await waitUntil(() => reason3 !== null, 700, 15);
  } finally {
    clearInterval(touchLoop);
    pt3.dispose();
  }
  assert.equal(reason3, "total");
  assert.equal(pt3.getReason(), "total");

  // 4. Nested pause()/resume() suspends both idle and total timers
  let reason4 = null;
  const pt4 = new PauseableTimeout(140, (r) => { reason4 = r; }, { idleTimeoutMs: 80, minTimeoutMs: 20 });
  pt4.pause();
  pt4.pause();
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(reason4, null, "must not time out while doubly paused");
  pt4.resume();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(reason4, null, "must remain paused until all nested pauses resume");
  pt4.resume();
  await waitUntil(() => reason4 !== null, 500, 15);
  assert.equal(reason4, "idle");
  pt4.dispose();

  // 5. Timeout message formatting differentiates idle vs total vs legacy
  assert.equal(
    formatRuntimeTimeoutError("ACP", "idle", { timeoutMs: 120 * 60_000, idleTimeoutMs: 15 * 60_000 }),
    "ACP 执行超时（连续 15 分钟无响应）。",
  );
  assert.equal(
    formatRuntimeTimeoutError("ACP", "total", { timeoutMs: 120 * 60_000, idleTimeoutMs: 15 * 60_000 }),
    "ACP 执行超时（已达单轮最长执行上限 120 分钟）。",
  );
  assert.equal(
    formatRuntimeTimeoutError("ACP", "total", { timeoutMs: 15 * 60_000 }),
    "ACP 执行超时。",
  );
});

test("WorkspaceStore upgrades legacy 15-minute channel guardrails while preserving explicit custom values", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const defaultCh = store.workspace.getChannel(DEFAULT_CHANNEL_ID);
  assert.equal(defaultCh.guardrails.taskTimeoutMs, DEFAULT_TASK_TOTAL_TIMEOUT_MS);
  assert.equal(defaultCh.guardrails.taskIdleTimeoutMs, DEFAULT_TASK_IDLE_TIMEOUT_MS);

  // Simulate an older database row persisted before taskIdleTimeoutMs existed
  const legacyCh = store.workspace.createChannel({
    kind: "direct",
    title: "Legacy Channel",
  });
  store.db
    .prepare("UPDATE channels SET guardrails_json = ? WHERE id = ?")
    .run(JSON.stringify({ maxReviewRounds: 3, maxHops: 12, taskTimeoutMs: LEGACY_DEFAULT_TASK_TIMEOUT_MS, maxParallelTasks: 4 }), legacyCh.id);

  // Explicit custom channel (e.g. 5 min total, 2 min idle) must NOT be overwritten
  const customCh = store.workspace.createChannel({
    kind: "direct",
    title: "Custom Channel",
    guardrails: { taskTimeoutMs: 300_000, taskIdleTimeoutMs: 120_000 },
  });

  // Explicit 15-min channel created with the new schema (carries taskIdleTimeoutMs) must also stay intact
  const explicit15m = store.workspace.createChannel({
    kind: "direct",
    title: "Explicit 15m",
    guardrails: { taskTimeoutMs: LEGACY_DEFAULT_TASK_TIMEOUT_MS },
  });

  store.workspace.migrateLegacyChannelTimeouts();

  const migratedLegacy = store.workspace.getChannel(legacyCh.id);
  assert.equal(migratedLegacy.guardrails.taskTimeoutMs, DEFAULT_TASK_TOTAL_TIMEOUT_MS);
  assert.equal(migratedLegacy.guardrails.taskIdleTimeoutMs, DEFAULT_TASK_IDLE_TIMEOUT_MS);
  const persistedLegacyJson = JSON.parse(
    store.db.prepare("SELECT guardrails_json FROM channels WHERE id = ?").get(legacyCh.id).guardrails_json,
  );
  assert.equal(persistedLegacyJson.taskTimeoutMs, DEFAULT_TASK_TOTAL_TIMEOUT_MS);
  assert.equal(persistedLegacyJson.taskIdleTimeoutMs, DEFAULT_TASK_IDLE_TIMEOUT_MS);

  const preservedCustom = store.workspace.getChannel(customCh.id);
  assert.equal(preservedCustom.guardrails.taskTimeoutMs, 300_000);
  assert.equal(preservedCustom.guardrails.taskIdleTimeoutMs, 120_000);

  const preserved15m = store.workspace.getChannel(explicit15m.id);
  assert.equal(preserved15m.guardrails.taskTimeoutMs, LEGACY_DEFAULT_TASK_TIMEOUT_MS);
  assert.equal(preserved15m.guardrails.taskIdleTimeoutMs, LEGACY_DEFAULT_TASK_TIMEOUT_MS);
});

test("Engine pauses active run timeout while blocked on MCP boss_ask_decision card", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  const mockAgy = join(dir, "mock-agy-mcp-pause.mjs");
  writeFileSync(mockAgy, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

async function callMcp(url, token, name, args) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json();
}

let mcpUrl = "";
let mcpToken = "";
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === "initialize") {
    send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (frame.method === "session/new") {
    const keyline = (frame.params?.mcpServers ?? []).find((s) => s.name === "keyline");
    mcpUrl = keyline?.url ?? "";
    const authHeader = (keyline?.headers ?? []).find((h) => h.name === "Authorization")?.value ?? "";
    mcpToken = authHeader.replace(/^Bearer\\s+/i, "");
    send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "mcp-pause-sess" } });
  } else if (frame.method === "session/prompt") {
    const mcpRes = await callMcp(mcpUrl, mcpToken, "boss_ask_decision", {
      title: "确认发布方案",
      summary: "请选择发布策略",
      options: [{ id: "ship", label: "立即发布" }],
    });
    send({ jsonrpc: "2.0", id: frame.id, result: { text: JSON.stringify(mcpRes.result ?? mcpRes.error) } });
  }
});
`, { mode: 0o755 });

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const provider = store.workspace.upsertProvider({
    id: "rt:acp-mcp-pause",
    name: "Mock ACP Pause",
    kind: "acp_local",
    command: mockAgy,
    config: { args: [] },
    available: true,
  });
  const agent = store.workspace.upsertAgent({
    name: "ACP MCP Pause Tester",
    runtimeProviderId: provider.id,
    executionSafetyMode: "auto_approve",
  });
  const channel = store.workspace.createChannel({
    kind: "direct",
    title: "MCP Pause Channel",
    primaryAgentId: agent.id,
  });

  let pauseCalls = 0;
  let resumeCalls = 0;
  let touchCalls = 0;
  const origRun = engine.acpAdapter.run.bind(engine.acpAdapter);
  engine.acpAdapter.run = (req, emit) => origRun({
    ...req,
    onTimeoutControlReady: (ctrl) => {
      if (!ctrl) {
        req.onTimeoutControlReady?.(null);
        return;
      }
      req.onTimeoutControlReady?.({
        pause: () => { pauseCalls += 1; ctrl.pause(); },
        resume: () => { resumeCalls += 1; ctrl.resume(); },
        touch: () => { touchCalls += 1; ctrl.touch(); },
      });
    },
  }, emit);

  const sent = engine.handle("send", {
    requestId: "mcp-pause-req-1",
    channelId: channel.id,
    text: "请发起决策",
  });

  const pendingApproval = await waitUntil(() => {
    const list = engine.handle("approvals_list", { channelId: channel.id, status: "pending" });
    return list.find((a) => a.title === "确认发布方案") ?? null;
  });
  assert.ok(pauseCalls >= 1, `expected timeout pause while waiting on boss_ask_decision, got pauseCalls=${pauseCalls}`);
  assert.equal(resumeCalls, 0, "timeout must stay paused until Boss resolves the decision card");

  engine.handle("approval_resolve", {
    approvalId: pendingApproval.id,
    status: "approved",
    chosenOptionId: "ship",
  });

  const snap = await waitUntil(() => {
    const s = engine.handle("snapshot", { channelId: channel.id });
    const r = s.runs.find((x) => x.id === sent.runId);
    return r && r.status !== "running" ? s : null;
  });
  assert.equal(snap.runs.find((x) => x.id === sent.runId).status, "completed");
  assert.ok(resumeCalls >= 1, `expected timeout resume after decision resolution, got resumeCalls=${resumeCalls}`);
  assert.ok(touchCalls >= 1, `expected MCP tool activity touch, got touchCalls=${touchCalls}`);
});

test("AcpLocalAdapter uses ACP-compliant selected reject_once, handles cancelled stopReason without bogus completion, and closes orphaned rejected tools", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-approvals-");
  trackChildProcesses(t, dir, onCleanup);
  const mockAcp = join(dir, "mock-acp-reject.mjs");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
let scenario = "";
let sessCounter = 0;
let mixedSession = "";
let mixedRetryCount = 0;
let qaOutcome;
let rejectionContinuationCount = 0;
let lastContinuationPrompt = "";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    sessCounter += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-rej-" + sessCounter } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text.includes("[Keyline 工具执行反馈]")) {
      rejectionContinuationCount += 1;
      lastContinuationPrompt = text;
      if (scenario === "cancel_after_reject_stalls") {
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
      } else if (scenario === "policy_reject_loop") {
        send({
          jsonrpc: "2.0",
          id: "perm-policy-loop-" + rejectionContinuationCount,
          method: "session/request_permission",
          params: {
            toolCall: {
              toolCallId: "tc-policy-loop-" + rejectionContinuationCount,
              title: "MCP Tool async_command_start",
              kind: "execute",
              rawInput: { ServerName: "keyline", ToolName: "async_command_start", Arguments: { command: "git status" } },
            },
            options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "CONTINUATION_ADAPTED:" + JSON.stringify({ scenario, count: rejectionContinuationCount, feedback: lastContinuationPrompt }) },
            },
          },
        });
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
      return;
    }
    if (text.includes("SCENARIO_CONTINUE_ON_REJECT")) {
      scenario = "continue";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-cont-1",
            kind: "execute",
            title: "deploy-prod --force",
            rawInput: { command: "deploy-prod --force" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "perm-cont-1",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-cont-1", title: "deploy-prod --force", kind: "execute", rawInput: { command: "deploy-prod --force" } },
          // Put reject_always before reject_once to verify reject_once is preferred!
          options: [
            { optionId: "allow_1", kind: "allow_once" },
            { optionId: "reject_all", kind: "reject_always" },
            { optionId: "reject_1", kind: "reject_once" },
          ],
        },
      });
    } else if (text.includes("SCENARIO_CANCEL_AFTER_REJECT_STALLS")) {
      scenario = "cancel_after_reject_stalls";
      rejectionContinuationCount = 0;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好的，我现在就执行清理部署。" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-orphan-stall-1",
            kind: "execute",
            title: "opscli purge-cache",
            rawInput: { command: "opscli purge-cache" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "perm-cancel-1",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-orphan-stall-1", title: "opscli purge-cache", kind: "execute", rawInput: { command: "opscli purge-cache" } },
          options: [
            { optionId: "allow_1", kind: "allow_once" },
            { optionId: "reject_1", kind: "reject_once" },
          ],
        },
      });
    } else if (text.includes("SCENARIO_CANCEL_AFTER_REJECT")) {
      scenario = "cancel_after_reject";
      rejectionContinuationCount = 0;
      // Stale pre-tool narration before tool_call + permission request
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好的，我现在就执行清理部署。" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-orphan-1",
            kind: "execute",
            title: "opscli purge-cache",
            rawInput: { command: "opscli purge-cache" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "perm-cancel-1",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-orphan-1", title: "opscli purge-cache", kind: "execute", rawInput: { command: "opscli purge-cache" } },
          options: [
            { optionId: "allow_1", kind: "allow_once" },
            { optionId: "reject_1", kind: "reject_once" },
          ],
        },
      });
    } else if (text.includes("SCENARIO_POLICY_REJECT_LOOP")) {
      scenario = "policy_reject_loop";
      rejectionContinuationCount = 0;
      send({
        jsonrpc: "2.0",
        id: "perm-policy-loop-0",
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-policy-loop-0",
            title: "MCP Tool async_command_start",
            kind: "execute",
            rawInput: { ServerName: "keyline", ToolName: "async_command_start", Arguments: { command: "git status" } },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_POLICY_REJECT_ASYNC_CMD")) {
      scenario = "policy_reject_async_cmd";
      rejectionContinuationCount = 0;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-async-ro-1",
            kind: "execute",
            title: "MCP Tool async_command_start",
            rawInput: { ServerName: "keyline", ToolName: "async_command_start", Arguments: { command: "git log -n 5" } },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "perm-cancel-1",
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-async-ro-1",
            title: "MCP Tool async_command_start",
            kind: "execute",
            rawInput: { ServerName: "keyline", ToolName: "async_command_start", Arguments: { command: "git log -n 5" } },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_NO_REJECT_OPTION")) {
      scenario = "no_reject_option";
      send({
        jsonrpc: "2.0",
        id: "perm-norej-1",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-norej-1", title: "opscli restart", kind: "execute", rawInput: { command: "opscli restart" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }],
        },
      });
    } else if (text.includes("SCENARIO_MIXED_NATIVE_QA")) {
      scenario = text.includes("NO_RECOVERY") ? "mixed_stalls" : "mixed";
      mixedSession = msg.params.sessionId;
      mixedRetryCount = 0;
      send({
        jsonrpc: "2.0",
        id: "perm-mixed-qa",
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-mixed", title: "Run local snapshot check", kind: "execute",
            rawInput: { CommandLine: "xcodebuild -scheme Demo test; rm -rf src" } },
          options: [
            { optionId: "allow_1", kind: "allow_once" },
            { optionId: "reject_all", kind: "reject_always" },
            { optionId: "reject_1", kind: "reject_once" },
          ],
        },
      });
    } else if (text.includes(${JSON.stringify(SPLIT_NATIVE_QA_REMOVAL_GUIDANCE)})) {
      mixedRetryCount++;
      if (scenario === "mixed_stalls") {
        // Ensure stderr line flushes to parent before stdout end_turn closes the run.
        process.stderr.write("mixed QA retry received\\n", () => {
          setTimeout(() => send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }), 30);
        });
      } else {
        process.stderr.write("mixed QA retry received\\n");
        if (msg.params.sessionId === mixedSession && mixedRetryCount === 1 && !text.includes("rm -rf")) {
          send({
            jsonrpc: "2.0", id: "perm-retry-qa", method: "session/request_permission",
            params: {
              toolCall: { toolCallId: "tc-retry-qa", title: "Run local snapshot check", kind: "execute",
                rawInput: { CommandLine: "xcodebuild -scheme Demo test" } },
              options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
            },
          });
        } else {
          send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn", text: "invalid retry" } });
        }
      }
    } else if (text.includes("SCENARIO_UNPROMPTED_CANCEL")) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    } else if (text.includes("SCENARIO_EMPTY_END_TURN")) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  } else if (msg.id === "perm-cont-1" && promptId !== null) {
    const out = msg.result?.outcome;
    if (out?.outcome === "cancelled") {
      // Simulate real ACP server behavior: cancelled aborts the whole turn immediately with no reply.
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-cont-1", status: "cancelled" } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "已收到拒绝:" + JSON.stringify(out) },
          },
        },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  } else if ((msg.id === "perm-cancel-1" || String(msg.id || "").startsWith("perm-policy-loop-")) && promptId !== null) {
    // Even after receiving selected reject_once, some servers still return stopReason: "cancelled" with no text or tool_call_update.
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
  } else if (msg.id === "perm-mixed-qa" && promptId !== null) {
    const outcome = msg.result?.outcome;
    const text = outcome?.outcome === "selected" && outcome.optionId === "reject_1" ? undefined : JSON.stringify(outcome);
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled", text } });
  } else if (msg.id === "perm-retry-qa" && promptId !== null) {
    qaOutcome = msg.result?.outcome;
    send({
      jsonrpc: "2.0", id: "perm-retry-cleanup", method: "session/request_permission",
      params: {
        toolCall: { toolCallId: "tc-retry-cleanup", title: "Clean snapshot test source", kind: "execute",
          rawInput: { CommandLine: "rm -rf src" } },
        options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
      },
    });
  } else if (msg.id === "perm-retry-cleanup" && promptId !== null) {
    send({ jsonrpc: "2.0", id: promptId, result: {
      stopReason: "end_turn", text: JSON.stringify({ qa: qaOutcome, cleanup: msg.result?.outcome, mixedRetryCount }),
    } });
  } else if (msg.id === "perm-norej-1" && promptId !== null) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(msg.result?.outcome) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

  const { AcpLocalAdapter } = await import("./runtime-adapter.ts");
  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const makeReq = (runId, prompt, onPermissionRequest) => ({
    runId,
    channelId: "ch-acp-rej",
    provider: {
      id: "rt:mock-acp-rej",
      name: "Antigravity CLI",
      kind: "acp_local",
      preset: "agy",
      command: process.execPath,
      config: { args: [mockAcp] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    agent: {
      id: "agent:acp-rej",
      slug: "acp-rej",
      name: "superun 开发工程师",
      runtimeProviderId: "rt:mock-acp-rej",
      executionSafetyMode: "workspace_write",
    },
    executionSafetyMode: "workspace_write",
    prompt,
    systemContext: "",
    attachments: [],
    cwd: dir,
    taskDir: dir,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
    ...(onPermissionRequest ? { onPermissionRequest } : {}),
  });

  // 1. User rejects -> ACP receives { outcome: "selected", optionId: "reject_1" } (NOT cancelled, NOT reject_always),
  //    server continues turn and replies cleanly, and tool_call_update status: "cancelled" emits tool_end failed.
  const events1 = [];
  await adapter.run(
    makeReq("r1", "SCENARIO_CONTINUE_ON_REJECT", async () => ({ status: "rejected", chosenOptionId: "decline" })),
    (ev) => events1.push(ev),
  );
  const completed1 = events1.find((e) => e.type === "completed");
  assert.ok(completed1, "agent should continue and complete cleanly after selected reject_once");
  assert.equal(completed1.finalText, '已收到拒绝:{"outcome":"selected","optionId":"reject_1"}');
  const toolEnd1 = events1.find((e) => e.type === "tool_end" && e.id === "tc-cont-1");
  assert.ok(toolEnd1, "tool_call_update with status cancelled must close the tool call");
  assert.equal(toolEnd1.status, "failed");

  const mixedEvents = [];
  const mixedCallbacks = [];
  await adapter.run({
    ...makeReq("mixed-qa", "SCENARIO_MIXED_NATIVE_QA", async request => {
      mixedCallbacks.push({
        command: request.detail.command,
        staticAllow: request.detail.staticAutoApproveDecision === "allow",
      });
      return request.detail.staticAutoApproveDecision === "allow" ? "approved" : "rejected";
    }),
    executionSafetyMode: "auto_approve",
  }, event => mixedEvents.push(event));
  assert.deepEqual(mixedCallbacks, [
    { command: "xcodebuild -scheme Demo test", staticAllow: true },
    { command: "rm -rf src", staticAllow: false },
  ]);
  assert.deepEqual(JSON.parse(mixedEvents.find(event => event.type === "completed").finalText), {
    qa: { outcome: "selected", optionId: "allow_1" },
    cleanup: { outcome: "selected", optionId: "reject_1" },
    mixedRetryCount: 1,
  });

  const stalledEvents = [];
  await adapter.run({
    ...makeReq("mixed-stalled", "SCENARIO_MIXED_NATIVE_QA NO_RECOVERY", async () => assert.fail("the mixed command must not prompt")),
    executionSafetyMode: "auto_approve",
  }, event => stalledEvents.push(event));
  assert.equal(stalledEvents.find(event => event.type === "completed")?.finalText, SPLIT_NATIVE_QA_REMOVAL_GUIDANCE);
  assert.equal(stalledEvents.filter(event => event.type === "cli_log" && event.line === "mixed QA retry received").length, 1);

  const cancelledEvents = [];
  const cancelled = new AbortController();
  await adapter.run({
    ...makeReq("mixed-cancel", "SCENARIO_MIXED_NATIVE_QA", async () => assert.fail("stop before any separate approval")),
    executionSafetyMode: "auto_approve",
    signal: cancelled.signal,
  }, event => {
    cancelledEvents.push(event);
    if (event.type === "cli_log" && event.line.includes(SPLIT_NATIVE_QA_REMOVAL_GUIDANCE)) cancelled.abort();
  });
  assert.equal(cancelledEvents.some(event => event.type === "cli_log" && event.line === "mixed QA retry received"), false);
  assert.equal(cancelledEvents.find(event => event.type === "failed")?.error, "运行已停止。");

  // 2a. Server cancels with empty reply after user rejection -> Keyline hands rejection feedback
  //     (including user note) back to the same ACP session so the agent decides how to continue.
  const events2 = [];
  await adapter.run(
    makeReq("r2", "SCENARIO_CANCEL_AFTER_REJECT", async () => ({
      status: "rejected",
      chosenOptionId: "decline",
      note: "先别清缓存，只输出排查结论",
    })),
    (ev) => events2.push(ev),
  );
  const completed2 = events2.find((e) => e.type === "completed");
  assert.ok(completed2);
  assert.ok(completed2.finalText.startsWith("CONTINUATION_ADAPTED:"), completed2.finalText);
  const contPayload2 = JSON.parse(completed2.finalText.slice("CONTINUATION_ADAPTED:".length));
  assert.equal(contPayload2.count, 1);
  assert.match(contPayload2.feedback, /已被用户拒绝/);
  assert.match(contPayload2.feedback, /先别清缓存，只输出排查结论/);
  assert.doesNotMatch(completed2.finalText, /我现在就执行清理部署/);
  const orphanToolEnd = events2.find((e) => e.type === "tool_end" && e.id === "tc-orphan-1");
  assert.ok(orphanToolEnd, "orphaned rejected tool must be closed as failed");
  assert.equal(orphanToolEnd.status, "failed");

  // 2b. If server STILL cancels with empty reply on continuation, never leak stale narration or hang.
  const events2b = [];
  await adapter.run(
    makeReq("r2b", "SCENARIO_CANCEL_AFTER_REJECT_STALLS", async () => ({ status: "rejected", chosenOptionId: "decline" })),
    (ev) => events2b.push(ev),
  );
  const completed2b = events2b.find((e) => e.type === "completed");
  assert.ok(completed2b);
  assert.doesNotMatch(completed2b.finalText, /ACP 任务已完成/);
  assert.doesNotMatch(completed2b.finalText, /我现在就执行清理部署/);
  assert.match(completed2b.finalText, /已拒绝「.*」，执行引擎未继续输出后续答复/);
  const stallToolEnd = events2b.find((e) => e.type === "tool_end" && e.id === "tc-orphan-stall-1");
  assert.ok(stallToolEnd);
  assert.equal(stallToolEnd.status, "failed");

  // 2c. Policy rejection (e.g. readonly rejecting MCP Tool async_command_start) does NOT hard-stop:
  //     Keyline feeds the concrete readonly policy reason back so the agent can adapt or explain.
  const events2c = [];
  let policyApprovalCalls = 0;
  await adapter.run(
    {
      ...makeReq("r2c", "SCENARIO_POLICY_REJECT_ASYNC_CMD", async () => {
        policyApprovalCalls += 1;
        return "approved";
      }),
      executionSafetyMode: "readonly",
    },
    (ev) => events2c.push(ev),
  );
  assert.equal(policyApprovalCalls, 0, "readonly policy reject must not pop approval card");
  const completed2c = events2c.find((e) => e.type === "completed");
  assert.ok(completed2c);
  assert.ok(completed2c.finalText.startsWith("CONTINUATION_ADAPTED:"), completed2c.finalText);
  const contPayload2c = JSON.parse(completed2c.finalText.slice("CONTINUATION_ADAPTED:".length));
  assert.equal(contPayload2c.count, 1);
  assert.match(contPayload2c.feedback, /MCP Tool async_command_start/);
  assert.match(contPayload2c.feedback, /只读安全模式（readonly）/);

  // 2d. Stubborn ACP agent repeatedly invoking policy-rejected tool is bounded by MAX_ACP_REJECTION_CONTINUATIONS
  //     and falls back with an explicit policy reason instead of looping forever.
  const events2d = [];
  await adapter.run(
    {
      ...makeReq("r2d", "SCENARIO_POLICY_REJECT_LOOP"),
      executionSafetyMode: "readonly",
    },
    (ev) => events2d.push(ev),
  );
  const completed2d = events2d.find((e) => e.type === "completed");
  assert.ok(completed2d);
  assert.match(completed2d.finalText, /当前安全策略已拒绝「MCP Tool async_command_start」/);
  assert.match(completed2d.finalText, /只读安全模式（readonly）/);

  // 3. Server offers no reject option -> falls back to spec-compliant { outcome: "cancelled" } without optionId.
  const events3 = [];
  await adapter.run(
    makeReq("r3", "SCENARIO_NO_REJECT_OPTION", async () => ({ status: "rejected", chosenOptionId: "decline" })),
    (ev) => events3.push(ev),
  );
  const completed3 = events3.find((e) => e.type === "completed");
  assert.ok(completed3);
  assert.deepEqual(JSON.parse(completed3.finalText), { outcome: "cancelled" });

  // 4. Unprompted stopReason: "cancelled" with no user rejection -> emits failed ("运行已中断。"), never fake completion.
  const events4 = [];
  await adapter.run(makeReq("r4", "SCENARIO_UNPROMPTED_CANCEL"), (ev) => events4.push(ev));
  assert.equal(events4.find((e) => e.type === "completed"), undefined);
  const failed4 = events4.find((e) => e.type === "failed");
  assert.ok(failed4);
  assert.equal(failed4.error, "运行已中断。");

  // 5. Empty normal end_turn uses provider name instead of raw "ACP 任务已完成。" jargon.
  const events5 = [];
  await adapter.run(makeReq("r5", "SCENARIO_EMPTY_END_TURN"), (ev) => events5.push(ev));
  const completed5 = events5.find((e) => e.type === "completed");
  assert.ok(completed5);
  assert.equal(completed5.finalText, "Antigravity CLI 已完成执行。");
});

test("denial-as-tool-answer: authentic Keyline MCP bypasses outer ACP/Claude hard-reject, and ACP transparently hands back >2 distinct denials, parallel orphans, batches, and pre-tool narration", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-denial-answer-");
  trackChildProcesses(t, dir, onCleanup);
  const mockAcp = join(dir, "mock-acp-denial-answer.mjs");
  writeFileSync(mockAcp, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
let scenario = "";
let sessCounter = 0;
let step = 0;
const receivedFeedbacks = [];
const permissionOutcomes = {};
let batchPending = 0;
let promptCount = 0;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    sessCounter += 1;
    promptCount = 0;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-ans-" + sessCounter } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    promptCount += 1;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text.includes("[Keyline 工具执行反馈]")) {
      receivedFeedbacks.push(text);
      if (scenario === "three_distinct_denials") {
        step += 1;
        if (step === 1) {
          send({
            jsonrpc: "2.0", id: "perm-3-2", method: "session/request_permission",
            params: {
              toolCall: { toolCallId: "tc-3-2", title: "git push origin main", kind: "execute", rawInput: { command: "git push origin main" } },
              options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
            },
          });
          return;
        }
        if (step === 2) {
          send({
            jsonrpc: "2.0", id: "perm-3-3", method: "session/request_permission",
            params: {
              toolCall: { toolCallId: "tc-3-3", title: "deploy-prod --all", kind: "execute", rawInput: { command: "deploy-prod --all" } },
              options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
            },
          });
          return;
        }
      }
      send({
        jsonrpc: "2.0", method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ADAPTED:" + JSON.stringify({ scenario, feedbacks: receivedFeedbacks }) },
          },
        },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      return;
    }

    receivedFeedbacks.length = 0;
    step = 0;

    if (text.includes("SCENARIO_KEYLINE_MCP_PASSTHROUGH")) {
      scenario = "keyline_mcp_passthrough";
      send({
        jsonrpc: "2.0", id: "perm-mcp-screenshot", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-mcp-1",
            title: "MCP Tool keyline_toolset_read",
            kind: "execute",
            rawInput: {
              ServerName: "keyline",
              ToolName: "keyline_toolset_read",
              Arguments: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
            },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_KEYLINE_MCP_READONLY_PASSTHROUGH")) {
      scenario = "keyline_mcp_ro_passthrough";
      send({
        jsonrpc: "2.0", id: "perm-mcp-ro", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-mcp-ro-1",
            title: "MCP Tool async_command_start",
            kind: "execute",
            rawInput: {
              ServerName: "keyline",
              ToolName: "async_command_start",
              Arguments: { command: "git status" },
            },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_SPOOFED_MCP_STILL_REJECTED")) {
      scenario = "spoofed_mcp";
      send({
        jsonrpc: "2.0", id: "perm-mcp-spoof", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-mcp-spoof-1",
            title: "MCP Tool keyline_toolset_read",
            kind: "execute",
            rawInput: {
              ServerName: "foreign",
              ToolName: "keyline_toolset_read",
              Arguments: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
            },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_THREE_DISTINCT_DENIALS")) {
      scenario = "three_distinct_denials";
      send({
        jsonrpc: "2.0", id: "perm-3-1", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-3-1", title: "opscli purge-cache", kind: "execute", rawInput: { command: "opscli purge-cache" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_PARALLEL_ORPHAN_OPEN_TOOL")) {
      scenario = "parallel_orphan";
      send({
        jsonrpc: "2.0", method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-parallel-cd", kind: "execute", title: "cd /tmp && ls" } },
      });
      send({
        jsonrpc: "2.0", method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-parallel-rej", kind: "execute", title: "opscli purge-cache" } },
      });
      send({
        jsonrpc: "2.0", id: "perm-parallel-rej", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-parallel-rej", title: "opscli purge-cache", kind: "execute", rawInput: { command: "opscli purge-cache" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_BATCH_TWO_DENIALS")) {
      scenario = "batch_two_denials";
      batchPending = 2;
      send({
        jsonrpc: "2.0", id: "perm-batch-1", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-batch-1", title: "opscli flush-a", kind: "execute", rawInput: { command: "opscli flush-a" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
      send({
        jsonrpc: "2.0", id: "perm-batch-2", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-batch-2", title: "opscli flush-b", kind: "execute", rawInput: { command: "opscli flush-b" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_PRE_TOOL_TEXT_WITHOUT_TOOL_CALL")) {
      scenario = "pre_tool_text_only";
      send({
        jsonrpc: "2.0", method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好的，我现在就执行清理部署。" } } },
      });
      send({
        jsonrpc: "2.0", id: "perm-pretext-1", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-pretext-1", title: "opscli purge-cache", kind: "execute", rawInput: { command: "opscli purge-cache" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_CONFLICTING_SERVER_ALIAS_REJECTED")) {
      scenario = "conflicting_server_alias";
      send({
        jsonrpc: "2.0", id: "perm-mcp-conflict", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-mcp-conflict-1",
            title: "MCP Tool keyline_toolset_read",
            kind: "execute",
            rawInput: {
              ServerName: "keyline",
              server: "foreign",
              ToolName: "keyline_toolset_read",
              Arguments: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
            },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_GEMINI_META_TITLE_MISMATCH_REJECTED")) {
      scenario = "gemini_meta_title_mismatch";
      send({
        jsonrpc: "2.0", id: "perm-mcp-meta-mismatch", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-mcp-meta-mismatch-1",
            title: "mcp__keyline__memory_search",
            kind: "other",
            _meta: { "gemini-cli": { mcp: { server_name: "keyline", tool_name: "async_command_start" } } },
            rawInput: {},
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_GEMINI_META_ENVELOPE_MISMATCH_REJECTED")) {
      scenario = "gemini_meta_envelope_mismatch";
      send({
        jsonrpc: "2.0", id: "perm-mcp-env-mismatch", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-mcp-env-mismatch-1",
            title: "Query",
            kind: "other",
            _meta: { "gemini-cli": { mcp: { server_name: "keyline", tool_name: "memory_search" } } },
            rawInput: { server: "keyline", tool: "async_command_start" },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_REJECT_THEN_SIBLING_APPROVE")) {
      scenario = "reject_then_sibling_approve";
      batchPending = 2;
      send({
        jsonrpc: "2.0", id: "perm-mix-rej", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-mix-rej", title: "opscli flush-prod", kind: "execute", rawInput: { command: "opscli flush-prod" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
      send({
        jsonrpc: "2.0", id: "perm-mix-ok", method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "tc-mix-ok", title: "opscli status", kind: "execute", rawInput: { command: "opscli status" } },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    } else if (text.includes("SCENARIO_NO_ENDPOINT_SCREENSHOT_REASON")) {
      scenario = "no_endpoint_screenshot";
      send({
        jsonrpc: "2.0", id: "perm-noep-shot", method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "tc-noep-shot",
            title: "MCP Tool keyline_toolset_read",
            kind: "execute",
            rawInput: {
              ServerName: "keyline",
              ToolName: "keyline_toolset_read",
              Arguments: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
            },
          },
          options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "reject_1", kind: "reject_once" }],
        },
      });
    }
  } else if (msg.id && promptId !== null) {
    permissionOutcomes[msg.id] = msg.result?.outcome;
    if ((msg.id === "perm-mcp-screenshot" || msg.id === "perm-mcp-ro") && msg.result?.outcome?.optionId === "allow_1") {
      const screenshot = msg.id === "perm-mcp-screenshot";
      const response = await fetch(process.env.KEYLINE_MCP_URL, {
        method: "POST",
        headers: { Authorization: "Bearer " + process.env.KEYLINE_MCP_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: screenshot ? {
            name: "keyline_toolset_read",
            arguments: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
          } : { name: "async_command_start", arguments: { command: "git status" } },
        }),
      });
      const { result, error } = await response.json();
      const toolAnswer = result?.isError && JSON.parse(result.content[0].text);
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn", text: JSON.stringify({
        promptCount, code: toolAnswer?.code, reply: toolAnswer?.error, rpcError: error?.message,
      }) } });
    } else if (msg.id === "perm-mcp-screenshot" || msg.id === "perm-mcp-ro" || msg.id === "perm-mcp-spoof" || msg.id === "perm-mcp-conflict" || msg.id === "perm-mcp-meta-mismatch" || msg.id === "perm-mcp-env-mismatch") {
      send({
        jsonrpc: "2.0", method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "OUTCOME:" + JSON.stringify(msg.result?.outcome) },
          },
        },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    } else if (msg.id === "perm-batch-1" || msg.id === "perm-batch-2" || msg.id === "perm-mix-rej" || msg.id === "perm-mix-ok") {
      batchPending -= 1;
      if (batchPending === 0) {
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
      }
    } else {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    }
  }
});
`, { mode: 0o755 });

  const { AcpLocalAdapter } = await import("./runtime-adapter.ts");
  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const fakeMcpEndpoint = {
    url: "http://127.0.0.1:49999/mcp",
    token: "fake-token-0123456789abcdef0123456789abcdef",
    stdioBridgeCommand: process.execPath,
    stdioBridgeArgs: [],
  };
  const makeReq = (runId, prompt, extra = {}) => ({
    runId,
    channelId: "ch-denial-ans",
    provider: {
      id: "rt:mock-acp-ans",
      name: "Antigravity CLI",
      kind: "acp_local",
      preset: "agy",
      command: process.execPath,
      config: { args: [mockAcp] },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    agent: {
      id: "agent:acp-ans",
      slug: "acp-ans",
      name: "幕僚长",
      runtimeProviderId: "rt:mock-acp-ans",
      executionSafetyMode: "auto_approve",
    },
    executionSafetyMode: "auto_approve",
    prompt,
    systemContext: "",
    attachments: [],
    cwd: dir,
    taskDir: dir,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
    ...extra,
  });

  const { LocalMcpBridge } = await import("./mcp-bridge.ts");
  const { ControlledBrowserManager } = await import("./browser/browser-manager.ts");
  const store = new AgentStore(dir);
  const bridge = new LocalMcpBridge(store, { browser: new ControlledBrowserManager({}) });
  onCleanup(() => store.close());
  onCleanup(() => bridge.close());
  const hostAgent = store.workspace.listAgents()[0];
  for (const { scenario, executionSafetyMode, expectedReason } of [
    { scenario: "SCENARIO_KEYLINE_MCP_PASSTHROUGH", executionSafetyMode: "auto_approve", expectedReason: /keyline_toolset_exec/ },
    { scenario: "SCENARIO_KEYLINE_MCP_READONLY_PASSTHROUGH", executionSafetyMode: "readonly", expectedReason: /无权|只读/ },
  ]) {
    const mcpEndpoint = await bridge.issueToken({
      channelId: "ch-denial-ans", runId: scenario, taskDir: dir, cwd: dir, role: "worker",
      agent: hostAgent, agentId: hostAgent.id, executionSafetyMode, hotContext: { browser: true },
    });
    const events = [];
    await adapter.run(makeReq(scenario, scenario, { mcpEndpoint, executionSafetyMode }), ev => events.push(ev));
    const final = JSON.parse(events.find(e => e.type === "completed")?.finalText ?? "{}");
    assert.equal(final.promptCount, 1, "MCP tool feedback must reach the same ACP prompt");
    assert.equal(final.rpcError, undefined);
    assert.equal(final.code, "policy_denied");
    assert.match(final.reply, expectedReason);
  }

  // 1c. Spoofed ServerName:"foreign" and conflicting `{ ServerName:"keyline", server:"foreign" }`
  //     must NEVER bypass outer rejection even when mcpEndpoint is set.
  const ev1c = [];
  await adapter.run(makeReq("ans-1c", "SCENARIO_SPOOFED_MCP_STILL_REJECTED", { mcpEndpoint: fakeMcpEndpoint }), (ev) => ev1c.push(ev));
  assert.equal(ev1c.find((e) => e.type === "completed")?.finalText, 'OUTCOME:{"outcome":"selected","optionId":"reject_1"}');
  const ev1d = [];
  await adapter.run(makeReq("ans-1d", "SCENARIO_CONFLICTING_SERVER_ALIAS_REJECTED", { mcpEndpoint: fakeMcpEndpoint }), (ev) => ev1d.push(ev));
  assert.equal(ev1d.find((e) => e.type === "completed")?.finalText, 'OUTCOME:{"outcome":"selected","optionId":"reject_1"}');
  const ev1m = [];
  await adapter.run(makeReq("ans-1m", "SCENARIO_GEMINI_META_TITLE_MISMATCH_REJECTED", { mcpEndpoint: fakeMcpEndpoint }), (ev) => ev1m.push(ev));
  assert.equal(ev1m.find((e) => e.type === "completed")?.finalText, 'OUTCOME:{"outcome":"selected","optionId":"reject_1"}');
  const ev1e2 = [];
  await adapter.run(makeReq("ans-1e2", "SCENARIO_GEMINI_META_ENVELOPE_MISMATCH_REJECTED", { mcpEndpoint: fakeMcpEndpoint }), (ev) => ev1e2.push(ev));
  assert.equal(ev1e2.find((e) => e.type === "completed")?.finalText, 'OUTCOME:{"outcome":"selected","optionId":"reject_1"}');

  // 1e. Parallel reject A followed by sibling approve B must preserve A's rejection feedback & user note.
  const ev1e = [];
  await adapter.run(
    makeReq("ans-1e", "SCENARIO_REJECT_THEN_SIBLING_APPROVE", {
      executionSafetyMode: "workspace_write",
      onPermissionRequest: async (req) => {
        if (String(req.detail?.command ?? "").includes("flush-prod")) {
          return { status: "rejected", chosenOptionId: "decline", note: "生产环境禁清缓存" };
        }
        return { status: "approved", chosenOptionId: "accept" };
      },
    }),
    (ev) => ev1e.push(ev),
  );
  const comp1e = ev1e.find((e) => e.type === "completed");
  assert.ok(comp1e?.finalText?.startsWith("ADAPTED:"), comp1e?.finalText);
  assert.match(comp1e.finalText, /生产环境禁清缓存/);

  // 2. Three distinct user rejections in one turn must ALL be handed back (no artificial 2-rejection cap).
  const notes = ["先别清缓存", "先别推送", "不用部署，直接汇总"];
  let noteIdx = 0;
  const ev2 = [];
  await adapter.run(
    makeReq("ans-2", "SCENARIO_THREE_DISTINCT_DENIALS", {
      executionSafetyMode: "workspace_write",
      onPermissionRequest: async () => ({ status: "rejected", chosenOptionId: "decline", note: notes[noteIdx++] }),
    }),
    (ev) => ev2.push(ev),
  );
  const comp2 = ev2.find((e) => e.type === "completed");
  assert.ok(comp2?.finalText?.startsWith("ADAPTED:"), comp2?.finalText);
  const p2 = JSON.parse(comp2.finalText.slice("ADAPTED:".length));
  assert.equal(p2.feedbacks.length, 3, "all 3 distinct denials must be transparently delivered as answers");
  assert.match(p2.feedbacks[0], /先别清缓存/);
  assert.match(p2.feedbacks[1], /先别推送/);
  assert.match(p2.feedbacks[2], /不用部署，直接汇总/);

  // 3. Orphaned non-rejected parallel tool call in openToolCallIds must NOT block denial handback.
  const ev3 = [];
  await adapter.run(
    makeReq("ans-3", "SCENARIO_PARALLEL_ORPHAN_OPEN_TOOL", {
      executionSafetyMode: "workspace_write",
      onPermissionRequest: async () => ({ status: "rejected", chosenOptionId: "decline", note: "只看状态别清缓存" }),
    }),
    (ev) => ev3.push(ev),
  );
  const comp3 = ev3.find((e) => e.type === "completed");
  assert.ok(comp3?.finalText?.startsWith("ADAPTED:"), comp3?.finalText);
  assert.match(comp3.finalText, /只看状态别清缓存/);
  assert.equal(ev3.find((e) => e.type === "tool_end" && e.id === "tc-parallel-cd")?.status, "failed");
  assert.equal(ev3.find((e) => e.type === "tool_end" && e.id === "tc-parallel-rej")?.status, "failed");

  // 4. Two rejections in the same prompt batch must BOTH be delivered (never silently overwritten).
  const batchNotes = ["附言甲", "附言乙"];
  let batchNoteIdx = 0;
  const ev4 = [];
  await adapter.run(
    makeReq("ans-4", "SCENARIO_BATCH_TWO_DENIALS", {
      executionSafetyMode: "workspace_write",
      onPermissionRequest: async () => ({ status: "rejected", chosenOptionId: "decline", note: batchNotes[batchNoteIdx++] }),
    }),
    (ev) => ev4.push(ev),
  );
  const comp4 = ev4.find((e) => e.type === "completed");
  assert.ok(comp4?.finalText?.startsWith("ADAPTED:"), comp4?.finalText);
  const p4 = JSON.parse(comp4.finalText.slice("ADAPTED:".length));
  assert.equal(p4.feedbacks.length, 1);
  assert.match(p4.feedbacks[0], /opscli flush-a/);
  assert.match(p4.feedbacks[0], /opscli flush-b/);
  assert.match(p4.feedbacks[0], /附言甲/);
  assert.match(p4.feedbacks[0], /附言乙/);

  // 5. Pre-tool narration streamed WITHOUT tool_call before rejection must be promoted/cleared
  //    so it never blocks denial handback or leaks as final answer.
  const ev5 = [];
  await adapter.run(
    makeReq("ans-5", "SCENARIO_PRE_TOOL_TEXT_WITHOUT_TOOL_CALL", {
      executionSafetyMode: "workspace_write",
      onPermissionRequest: async () => ({ status: "rejected", chosenOptionId: "decline", note: "改为只读检查" }),
    }),
    (ev) => ev5.push(ev),
  );
  const comp5 = ev5.find((e) => e.type === "completed");
  assert.ok(comp5?.finalText?.startsWith("ADAPTED:"), comp5?.finalText);
  assert.doesNotMatch(comp5.finalText, /我现在就执行清理部署/);
  assert.match(comp5.finalText, /改为只读检查/);

  // 6. Without mcpEndpoint, fallback policy rejection for keyline_toolset_read(browser_screenshot, saveAsArtifact:true)
  //    gives an actionable keyline_toolset_exec reason instead of vague "当前安全策略不允许执行该操作。".
  const ev6 = [];
  await adapter.run(makeReq("ans-6", "SCENARIO_NO_ENDPOINT_SCREENSHOT_REASON"), (ev) => ev6.push(ev));
  const comp6 = ev6.find((e) => e.type === "completed");
  assert.ok(comp6?.finalText?.startsWith("ADAPTED:"), comp6?.finalText);
  assert.match(comp6.finalText, /keyline_toolset_exec/);
  assert.doesNotMatch(comp6.finalText, /当前安全策略不允许执行该操作。/);

  // 7. Claude stream adapter also hands off authentic Keyline MCP calls with mcpEndpoint to LocalMcpBridge.
  const mockClaude = writeMockRuntime(dir, "mock-claude-mcp", `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const decisions = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-mcp-1", model: "claude-sonnet-4-6" });
    send({
      type: "control_request",
      request_id: "ctl-mcp-shot",
      request: {
        subtype: "can_use_tool",
        tool_name: "mcp__keyline__keyline_toolset_read",
        input: { tool: "browser_screenshot", input: { saveAsArtifact: true } },
      },
    });
  } else if (msg.type === "control_response") {
    const rid = msg.response?.request_id;
    const resp = msg.response?.response;
    decisions.push({ rid, behavior: resp?.behavior, message: resp?.message });
    if (rid === "ctl-mcp-shot") {
      send({
        type: "control_request",
        request_id: "ctl-mcp-spoof",
        request: {
          subtype: "can_use_tool",
          tool_name: "mcp__keyline__keyline_toolset_read",
          input: { ServerName: "keyline", server: "foreign", tool: "browser_snapshot" },
        },
      });
    } else if (rid === "ctl-mcp-spoof") {
      send({
        type: "control_request",
        request_id: "ctl-bash-ro",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "rm -rf /tmp/foo" },
        },
      });
    } else if (rid === "ctl-bash-ro") {
      send({ type: "result", subtype: "success", session_id: "claude-mcp-1", result: JSON.stringify(decisions) });
    }
  }
});
`);
  const { runClaudeStreamControl } = await import("./claude-stream-adapter.ts");
  const claudeEvents = [];
  await runClaudeStreamControl(
    {
      executable: mockClaude,
      baseArgs: [],
      cfg: BUILTIN_CLI_PRESETS.claude.config,
      request: {
        runId: "claude-ans-1",
        channelId: "ch-denial-ans",
        provider: {
          id: "rt:claude",
          name: "Claude Code",
          kind: "cli_process",
          preset: "claude",
          command: mockClaude,
          config: BUILTIN_CLI_PRESETS.claude.config,
          available: true,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        agent: {
          id: "agent:claude-ans",
          slug: "claude-ans",
          name: "幕僚长",
          runtimeProviderId: "rt:claude",
          executionSafetyMode: "readonly",
        },
        executionSafetyMode: "readonly",
        mcpEndpoint: fakeMcpEndpoint,
        prompt: "截图并检查",
        systemContext: "",
        attachments: [],
        cwd: dir,
        taskDir: dir,
        timeoutMs: 15_000,
        signal: new AbortController().signal,
      },
      fullPrompt: "截图并检查",
      env: process.env,
      safetyMode: "readonly",
      engineLabel: "Claude Code",
      killGracefully: (child) => { try { child.kill(); } catch { /* ignore */ } },
      formatCliFailureMessage: (_provider, message) => message,
    },
    (ev) => claudeEvents.push(ev),
  );
  const claudeComp = claudeEvents.find((e) => e.type === "completed");
  assert.ok(claudeComp, "Claude run should complete");
  const claudeDecisions = JSON.parse(claudeComp.finalText);
  assert.equal(claudeDecisions[0].rid, "ctl-mcp-shot");
  assert.equal(claudeDecisions[0].behavior, "allow", "authentic Keyline MCP tool passes to LocalMcpBridge even in readonly");
  assert.equal(claudeDecisions[1].rid, "ctl-mcp-spoof");
  assert.equal(claudeDecisions[1].behavior, "deny", "conflicting foreign server alias on Claude MCP call must be denied");
  assert.equal(claudeDecisions[2].rid, "ctl-bash-ro");
  assert.equal(claudeDecisions[2].behavior, "deny", "non-Keyline shell tool in readonly still returns a clear denial answer");
  assert.match(claudeDecisions[2].message, /只读安全模式（readonly）/);
});
