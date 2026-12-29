import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildAutonomyProtocolLines, buildSecretRequestTurnGuidance } from "./autonomy-protocol.ts";
import { buildCodexAppServerSpawnArgs } from "./codex-app-server-adapter.ts";
import { AgentEngine } from "./engine.ts";
import {
  createInMemoryToolSecretStore,
  MicroToolA2UISessionManager,
  redactSecretText,
  redactSecretValues,
  runMicroToolSandbox,
} from "./micro-tool-runner.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";

async function mcpPost(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test("boss_request_secret availability, keychain_generic blind flow, and strict zero-leak guardrails", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-secret-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const chief = store.workspace.getAgent("agent:coordinator");
  const toolSecretMap = createInMemoryToolSecretStore();
  const hostCalls = [];
  const engine = new AgentEngine(
    store,
    async (method, args) => {
      hostCalls.push({ method, args });
      if (method === "tool.secret_get") {
        return { value: await toolSecretMap.get(args.slug, args.projectScope, args.key) };
      }
      if (method === "tool.secret_has") {
        return { exists: await toolSecretMap.has(args.slug, args.projectScope, args.key) };
      }
      if (method === "tool.secret_keys") {
        return { keys: await toolSecretMap.keys(args.slug, args.projectScope) };
      }
      if (method === "tool.secret_delete") {
        return { deleted: await toolSecretMap.delete(args.slug, args.projectScope, args.key) };
      }
      return null;
    },
    () => {},
  );
  onCleanup(() => engine.close());

  // Ensure autonomy prompt instructs agents to use boss_request_secret and forbids Terminal/.command workarounds
  const promptText = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canEscalateMatter: true,
    canWriteMemory: true,
  }).join("\n");
  assert.match(promptText, /boss_request_secret/);
  assert.match(promptText, /Terminal/);

  // Per-turn secret reminder triggers for secret/token prompts (even on resumed threads) and stays silent on ordinary turns
  const turnHint = buildSecretRequestTurnGuidance("你再试一次，帮我配置这个token");
  assert.ok(turnHint);
  assert.match(turnHint, /boss_request_secret/);
  assert.match(turnHint, /Terminal/);
  assert.equal(buildSecretRequestTurnGuidance("帮我总结一下今天的会议纪要"), undefined);

  // Codex MCP spawn args extend keyline tool_timeout_sec so interactive secret cards don't time out at 60s
  const codexArgs = buildCodexAppServerSpawnArgs({
    mcpEndpoint: { url: "http://127.0.0.1:43210/mcp", token: "t", configFilePath: "/tmp/mcp.json" },
    mcpInjectMode: "codex_config",
    appendCodexMcpServerFlags: () => {},
  });
  assert.ok(codexArgs.includes("mcp_servers.keyline.tool_timeout_sec=900"));

  // Ensure runtime permission classifier auto-allows boss_request_secret (no double prompt)
  assert.deepEqual(
    classifyKeylineNativeMcpPermission("mcp__keyline__boss_request_secret"),
    { decision: "allow", actionKind: "secret_input" },
  );

  // 1) Owner direct chat AND Matter both expose boss_request_secret; untrusted_external does NOT
  const directRun = store.begin({
    requestId: "req-direct-1",
    text: "测试直连",
    channelId: "channel:general",
    agentId: chief.id,
  }, "测试直连");
  const directGrant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: directRun.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const directList = await mcpPost(directGrant.url, directGrant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const directToolNames = directList.json.result.tools.map((tool) => tool.name);
  assert.ok(directToolNames.includes("boss_request_secret"));
  assert.equal(
    directToolNames.filter((n) => n === "boss_request_secret").length,
    1,
    "tools/list must never expose duplicate boss_request_secret descriptors",
  );
  assert.equal(new Set(directToolNames).size, directToolNames.length, "tools/list must have unique tool names");

  const extGrant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: "run-ext-1",
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "untrusted_external",
  });
  const extList = await mcpPost(extGrant.url, extGrant.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.equal(extList.json.result.tools.some((tool) => tool.name === "boss_request_secret"), false);

  const matter = store.createBackgroundTask({
    requestId: "req-secret-matter",
    title: "配置 Mofli 下载统计令牌",
    text: "帮我配置下载统计",
    attachments: [],
    channelId: "channel:general",
    assigneeAgentId: chief.id,
  });
  const matterGrant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: directRun.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const matterList = await mcpPost(matterGrant.url, matterGrant.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
    params: {},
  });
  assert.ok(matterList.json.result.tools.some((tool) => tool.name === "boss_request_secret"));

  // 2) Reject reserved OS/browser keychain service names
  const badKeychain = await mcpPost(matterGrant.url, matterGrant.token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "非法目标",
        summary: "测试拦截系统钥匙串",
        targetKind: "keychain_generic",
        service: "com.apple.security.keychain",
        account: "root",
        fields: [{ id: "pw", label: "密码" }],
      },
    },
  });
  assert.ok(badKeychain.json.error, "should reject reserved Apple keychain service");

  // 3) Valid keychain_generic blind-input flow inside a Matter (matching user screenshot!)
  const callPromise = mcpPost(matterGrant.url, matterGrant.token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "配置 Mofli 官网下载统计令牌",
        summary: "请粘贴 DESKPET_STATS_TOKEN 的实际值，将直接写入本机系统钥匙串。",
        targetKind: "keychain_generic",
        service: "Mofli Deskpet Stats",
        account: "deskpet-stats",
        fields: [
          {
            id: "DESKPET_STATS_TOKEN",
            label: "官网统计主令牌",
            placeholder: "粘贴 DESKPET_STATS_TOKEN 实际值",
          },
        ],
      },
    },
  });

  // Wait briefly for approval_requests row to be persisted
  let pending;
  for (let i = 0; i < 40; i++) {
    const list = store.workspace.listApprovals({ status: "pending", limit: 10 });
    pending = list.find((ap) => ap.actionKind === "secret_input");
    if (pending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pending, "should create pending secret_input approval");
  assert.equal(pending.rootTaskId, matter.id);
  assert.equal(pending.detail.desktopOnly, true);
  assert.equal(pending.detail.target.kind, "keychain_generic");
  assert.equal(pending.detail.target.service, "Mofli Deskpet Stats");
  assert.equal(pending.detail.target.account, "deskpet-stats");

  // Internal approval_get RPC works (used by Rust before blind-write)
  const fetched = await engine.handle("approval_get", { approvalId: pending.id });
  assert.equal(fetched.id, pending.id);
  assert.equal(fetched.actionKind, "secret_input");

  // Security check: approving without secretFulfilled MUST throw
  await assert.rejects(
    async () => engine.handle("approval_resolve", {
      approvalId: pending.id,
      status: "approved",
      chosenOptionId: "secret_saved",
      note: "should-never-be-saved",
    }),
    /安全输入表单/,
  );

  // Security check: remote IM forwarding skips secret_input completely
  await engine.connectors.notifyApprovalCreated(pending);
  assert.equal(engine.connectors.remoteApprovalsById?.size ?? 0, 0);

  // Simulate Rust completing direct OS Keychain write and sending ONLY non-secret metadata
  const resolved = await engine.handle("approval_resolve", {
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: "secret_saved",
    note: "MUST_BE_STRIPPED",
    rememberPreference: true,
    secretFulfilled: {
      targetKind: "keychain_generic",
      savedFieldIds: ["DESKPET_STATS_TOKEN"],
    },
  });
  assert.equal(resolved.status, "approved");
  assert.equal(resolved.decisionNote, undefined, "secret_input approval must never persist decisionNote");

  const rpcRes = await callPromise;
  const parsedToolResult = JSON.parse(rpcRes.json.result.content[0].text);
  assert.deepEqual(parsedToolResult, {
    status: "saved",
    configured: true,
    targetKind: "keychain_generic",
    targetSummary: (process.platform === "darwin" ? "系统钥匙串" : "系统凭据库") + " · Mofli Deskpet Stats / deskpet-stats",
    savedFieldIds: ["DESKPET_STATS_TOKEN"],
  });
  // Verify matter automatically resumed to running
  const refreshedMatter = store.background.findTask(matter.id);
  assert.equal(refreshedMatter.matterPhase, "running");
});

test("boss_request_secret supports mcp_secret placeholder sync and tool_secret permission gating", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-secret-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const chief = store.workspace.getAgent("agent:coordinator");
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(() => engine.close());

  // Register an MCP server with no secrets yet
  const srv = store.workspace.upsertMcpServer({
    name: "Stripe MCP",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@stripe/mcp"],
    env: {},
    headers: {},
    enabled: true,
  });

  // Register two micro-tools: one without `secrets` permission, one with `secrets` permission
  const noSecretTool = store.workspace.upsertTool({
    id: "tool:plain-tool",
    slug: "plain-tool",
    title: "普通工具",
    description: "无密钥权限",
    sourceKind: "agent_authored",
    version: "1.0.0",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permissions: ["storage"],
    showInLauncher: false,
    enabled: true,
  });
  const secretTool = store.workspace.upsertTool({
    id: "tool:mofli-stats",
    slug: "mofli-stats",
    title: "Mofli 下载统计",
    description: "统计下载量",
    sourceKind: "agent_authored",
    version: "1.0.0",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permissions: ["net:read", "secrets"],
    showInLauncher: false,
    enabled: true,
  });

  // Verify tool_secret_target_resolve returns accurate permission & slug
  const resolvedPlain = await engine.handle("tool_secret_target_resolve", { toolId: noSecretTool.id });
  assert.equal(resolvedPlain.hasSecretsPermission, false);
  const resolvedSecret = await engine.handle("tool_secret_target_resolve", { toolId: secretTool.id });
  assert.equal(resolvedSecret.hasSecretsPermission, true);
  assert.equal(resolvedSecret.slug, "mofli-stats");

  const run2 = store.begin({
    requestId: "req-mcp-secret",
    text: "配置 MCP",
    channelId: "channel:general",
    agentId: chief.id,
  }, "配置 MCP");
  const grant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: run2.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  // Calling tool_secret on a tool WITHOUT `secrets` permission must fail cleanly
  const denied = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "配置普通工具密钥",
        summary: "测试权限拦截",
        targetKind: "tool_secret",
        toolId: noSecretTool.id,
        fields: [{ id: "api_key", label: "API Key" }],
      },
    },
  });
  assert.ok(denied.json.error);

  // Calling mcp_secret blind-input updates SQLite placeholders to "__keychain__" upon Rust fulfill
  const mcpReqPromise = mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "配置 Stripe MCP 密钥",
        summary: "填入 STRIPE_API_KEY 后将直接加密存入钥匙串。",
        targetKind: "mcp_secret",
        mcpServerId: srv.id,
        fields: [
          { id: "STRIPE_API_KEY", label: "Stripe Secret Key", mcpFieldKind: "env" },
        ],
      },
    },
  });

  let pending;
  for (let i = 0; i < 40; i++) {
    pending = store.workspace.listApprovals({ status: "pending", limit: 10 })
      .find((ap) => ap.actionKind === "secret_input");
    if (pending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pending);

  await engine.handle("approval_resolve", {
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: "secret_saved",
    secretFulfilled: {
      targetKind: "mcp_secret",
      savedFieldIds: ["STRIPE_API_KEY"],
      mcpEnvKeys: ["STRIPE_API_KEY"],
      mcpHeaderKeys: [],
    },
  });

  const rpcRes = await mcpReqPromise;
  const payload = JSON.parse(rpcRes.json.result.content[0].text);
  assert.equal(payload.status, "saved");
  assert.equal(payload.configured, true);

  const updatedSrv = store.workspace.listMcpServers(false).find((s) => s.id === srv.id);
  assert.equal(updatedSrv.env.STRIPE_API_KEY, "__keychain__");
});

test("micro-tool ctx.secrets enforces permissions, isolates scopes, redacts leaked secrets, and preserves prompt_secret effect", async (t) => {
  const { dir: root, onCleanup } = createTemporaryDirectory(t, "keyline-tool-secrets-");
  trackChildProcesses(t, root, onCleanup);
  const pkgAllowed = join(root, "pkg-allowed");
  const pkgDenied = join(root, "pkg-denied");
  const pkgA2ui = join(root, "pkg-a2ui");
  const dataRoot = join(root, "data");
  mkdirSync(pkgAllowed, { recursive: true });
  mkdirSync(pkgDenied, { recursive: true });
  mkdirSync(pkgA2ui, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });

  const SECRET_VALUE = "sk_live_super_secret_mofli_9876543210";
  const OTHER_SECRET = "sk_other_tool_secret_111122223333";

  const secretStore = createInMemoryToolSecretStore();
  secretStore.setForTest("mofli-stats", undefined, "stats_token", SECRET_VALUE);
  secretStore.setForTest("mofli-stats", "proj-b", "stats_token", "sk_proj_b_secret_55556666");
  secretStore.setForTest("other-tool", undefined, "stats_token", OTHER_SECRET);

  // 1) Allowed tool reads its secret, checks keys/has, and intentionally attempts to echo the secret -> MUST BE REDACTED!
  writeFileSync(join(pkgAllowed, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    slug: "mofli-stats",
    title: "Mofli 下载统计",
    description: "test",
    version: "1.0.0",
    entry: "command.mjs",
    ui: "schema",
    permissions: ["secrets"],
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
  }));
  writeFileSync(join(pkgAllowed, "command.mjs"), `
    export default async function run(input, ctx) {
      const hasToken = await ctx.secrets.has("stats_token");
      const keys = await ctx.secrets.keys();
      const token = await ctx.secrets.get("stats_token");
      if (input.throwLeak) {
        throw new Error("Upstream failed with bearer " + token);
      }
      return {
        output: {
          hasToken,
          keys,
          tokenLength: token ? token.length : 0,
          leakedEcho: "Bearer " + token,
        },
        artifacts: [
          { name: "debug.txt", mimeType: "text/plain", text: "token=" + token },
        ],
      };
    }
  `);

  const allowedTool = {
    id: "tool:mofli-stats",
    slug: "mofli-stats",
    title: "Mofli 下载统计",
    description: "test",
    sourceKind: "agent_authored",
    version: "1.0.0",
    packageDir: pkgAllowed,
    hasCustomView: false,
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permissions: ["secrets"],
    showInLauncher: false,
    enabled: true,
    humanRunCount: 0,
    agentRunCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const runRes = await runMicroToolSandbox(allowedTool, {}, {
    actor: "agent",
    rootDataDir: dataRoot,
    secretStore,
  });
  assert.equal(runRes.output.hasToken, true);
  assert.deepEqual(runRes.output.keys, ["stats_token"]);
  assert.equal(runRes.output.tokenLength, SECRET_VALUE.length);
  assert.equal(runRes.output.leakedEcho, "Bearer [REDACTED]");
  assert.equal(runRes.artifacts[0].text, "token=[REDACTED]");
  assert.equal(JSON.stringify(runRes).includes(SECRET_VALUE), false);

  // Error leak is ALSO redacted!
  await assert.rejects(
    async () => runMicroToolSandbox(allowedTool, { throwLeak: true }, {
      actor: "agent",
      rootDataDir: dataRoot,
      secretStore,
    }),
    (err) => {
      assert.match(err.message, /Bearer \[REDACTED\]/i);
      assert.equal(err.message.includes(SECRET_VALUE), false);
      return true;
    },
  );

  // Project-bound isolation: project "proj-a" does NOT see "proj-b" or global secret!
  const projectBoundTool = { ...allowedTool, scopeMode: "project_bound" };
  const projARes = await runMicroToolSandbox(projectBoundTool, {}, {
    actor: "agent",
    rootDataDir: dataRoot,
    secretStore,
    projectContext: { id: "proj-a", name: "A", wikiDir: root },
  });
  assert.equal(projARes.output.hasToken, false);
  assert.deepEqual(projARes.output.keys, []);

  // 2) Denied tool WITHOUT `secrets` permission MUST fail when calling ctx.secrets.get()
  writeFileSync(join(pkgDenied, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    slug: "no-secrets",
    title: "无密钥工具",
    description: "test",
    version: "1.0.0",
    entry: "command.mjs",
    ui: "schema",
    permissions: [],
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
  }));
  writeFileSync(join(pkgDenied, "command.mjs"), `
    export default async function run(input, ctx) {
      return await ctx.secrets.get("stats_token");
    }
  `);
  await assert.rejects(
    async () => runMicroToolSandbox({ ...allowedTool, id: "tool:no-secrets", slug: "no-secrets", packageDir: pkgDenied, permissions: [] }, {}, {
      actor: "human",
      rootDataDir: dataRoot,
      secretStore,
    }),
    /未声明 secrets 权限/,
  );

  // 3) A2UI micro-tool: emits `prompt_secret` effect when unconfigured, redacts accidental echoes when configured
  writeFileSync(join(pkgA2ui, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    slug: "mofli-stats",
    title: "Mofli 下载统计",
    description: "A2UI test",
    version: "1.0.0",
    entry: "command.mjs",
    ui: "a2ui",
    permissions: ["secrets"],
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
  }));
  writeFileSync(join(pkgA2ui, "command.mjs"), `
    function renderStatus(status) {
      return {
        rootId: "root",
        components: [
          { id: "root", type: "Column", children: ["txt", "btn"] },
          { id: "txt", type: "Text", text: { path: "/status" } },
          { id: "btn", type: "Button", label: "配置令牌", action: { name: "configure" } },
        ],
        dataModel: { status },
      };
    }
    async function loadSecretStatus(ctx) {
      const configured = await ctx.secrets.has("stats_token");
      const leaked = configured ? await ctx.secrets.get("stats_token") : "";
      return renderStatus(configured ? "OK:" + leaked : "NEED_CONFIG");
    }
    export function init(_input, ctx) {
      void loadSecretStatus(ctx).then((next) => ctx.update(next));
      return renderStatus("CHECKING");
    }
    export async function onAction(action, state, ctx) {
      if (action.actionName === "configure") {
        return {
          messages: [],
          effects: [{
            type: "prompt_secret",
            key: "stats_token",
            title: "配置 Mofli 官网统计令牌",
            label: "官网统计主令牌",
            afterAction: "refresh",
          }],
        };
      }
      return loadSecretStatus(ctx);
    }
  `);

  const pushedUpdates = [];
  const sessions = new MicroToolA2UISessionManager(
    process.execPath,
    dataRoot,
    secretStore,
    ({ update }) => { pushedUpdates.push(update); },
  );
  onCleanup(() => sessions.closeAll());
  const a2uiTool = { ...allowedTool, packageDir: pkgA2ui, hasCustomView: true };
  const initRes = await sessions.initSession(a2uiTool, {});
  assert.match(JSON.stringify(initRes), /CHECKING/);
  const deadline = Date.now() + 3_000;
  while (pushedUpdates.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(pushedUpdates.length, 1, "expected async ctx.update after background secret check");
  assert.equal(JSON.stringify(pushedUpdates[0]).includes(SECRET_VALUE), false, "A2UI pushed update must redact secret");
  assert.match(JSON.stringify(pushedUpdates[0]), /OK:\[REDACTED\]/);

  const refreshRes = await sessions.dispatchAction(initRes.sessionId, {
    surfaceId: "mofli-stats",
    actionName: "refresh",
    sourceComponentId: "btn",
    context: {},
    dataModel: {},
  });
  assert.equal(JSON.stringify(refreshRes).includes(SECRET_VALUE), false, "A2UI action response must redact secret");
  assert.match(JSON.stringify(refreshRes), /OK:\[REDACTED\]/);

  const actionRes = await sessions.dispatchAction(initRes.sessionId, {
    surfaceId: "mofli-stats",
    actionName: "configure",
    sourceComponentId: "btn",
    context: {},
    dataModel: {},
  });
  assert.equal(actionRes.effects?.length, 1);
  assert.equal(actionRes.effects[0].type, "prompt_secret");
  assert.equal(actionRes.effects[0].key, "stats_token");
  assert.equal(actionRes.effects[0].afterAction, "refresh");
});

test("legacy SQLite approval_requests schema upgrades cleanly to accept secret_input", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-migrate-");
  const initialStore = new AgentStore(dir);
  seedTestTeam(initialStore.workspace);
  const chief = initialStore.workspace.getAgent("agent:coordinator");
  initialStore.close();

  // Downgrade approval_requests to pre-secret_input CHECK constraint
  const dbPath = join(dir, "agent.sqlite");
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("PRAGMA foreign_keys = OFF;");
  rawDb.exec(`
    DROP TABLE approval_requests;
    CREATE TABLE approval_requests (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id),
      task_id TEXT REFERENCES background_tasks(id),
      root_task_id TEXT REFERENCES background_tasks(id),
      run_id TEXT REFERENCES runs(id),
      agent_id TEXT NOT NULL REFERENCES agents(id),
      action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      attempted_json TEXT NOT NULL DEFAULT '[]',
      options_json TEXT NOT NULL DEFAULT '[]',
      chosen_option_id TEXT,
      detail_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
      decision_note TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    ) STRICT;
    PRAGMA user_version = 10;
  `);
  rawDb.close();

  // Re-opening AgentStore should run ensureApprovalActionKindsSchema() cleanly
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const survivingPartner = store.workspace.listAgents(false)[0];
  assert.ok(survivingPartner, "v32 migration should preserve a primary partner");
  const created = store.workspace.createApproval({
    channelId: "channel:general",
    agentId: survivingPartner.id,
    actionKind: "secret_input",
    title: "迁移后盲填测试",
    detail: { desktopOnly: true, target: { kind: "keychain_generic", service: "Demo", account: "acct" }, fields: [{ id: "tok", label: "Token" }] },
  });
  assert.equal(created.actionKind, "secret_input");
});

test("redactSecretText and redactSecretValues handle nested objects and ignore short values", () => {
  const secrets = new Set(["short", "super_secret_token_12345"]);
  assert.equal(redactSecretText("short and super_secret_token_12345", secrets), "short and [REDACTED]");
  const cleaned = redactSecretValues({ a: ["x", { nested: "key=super_secret_token_12345" }] }, secrets);
  assert.deepEqual(cleaned, { a: ["x", { nested: "key=[REDACTED]" }] });
});

test("boss_request_secret publishes readable guidance to Matter mail and Direct Chat messages with clickable actionUrl", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-secret-guide-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const chief = store.workspace.getAgent("agent:coordinator");
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(() => engine.close());

  // 1) Matter flow: guidance is posted as a persistent status mail linked via guidanceForApprovalId
  const matter = store.createBackgroundTask({
    requestId: "req-guide-matter",
    title: "配置 Mofli 下载统计",
    text: "帮我配置 GitHub 令牌",
    attachments: [],
    channelId: "channel:general",
    assigneeAgentId: chief.id,
  });
  const matterRun = store.begin({
    requestId: "req-guide-matter-run",
    text: "帮我配置 GitHub 令牌",
    channelId: "channel:general",
    agentId: chief.id,
  }, "帮我配置 GitHub 令牌");
  const matterGrant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: matterRun.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  const matterCall = mcpPost(matterGrant.url, matterGrant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "配置 Mofli 下载统计的 GitHub 只读令牌",
        summary: "在 GitHub 页面（github.com/settings/personal-access-tokens/new）创建令牌，Repository access 选 Public repositories。",
        actionUrl: "github.com/settings/personal-access-tokens/new",
        actionLabel: "打开 GitHub 令牌页面",
        targetKind: "keychain_generic",
        service: "Mofli GitHub Read",
        account: "github_read_token",
        fields: [{ id: "github_read_token", label: "GitHub 只读令牌" }],
      },
    },
  });

  let matterPending;
  for (let i = 0; i < 40; i++) {
    matterPending = store.workspace.listApprovals({ status: "pending", limit: 10 })
      .find((ap) => ap.rootTaskId === matter.id && ap.actionKind === "secret_input");
    if (matterPending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(matterPending, "should create Matter secret approval");
  assert.equal(matterPending.detail.actionUrl, "https://github.com/settings/personal-access-tokens/new");
  assert.equal(matterPending.detail.actionLabel, "打开 GitHub 令牌页面");

  const matterMails = store.workspace.listMail({ rootTaskId: matter.id, limit: 20 });
  const guidanceMail = matterMails.find((m) => m.metadata?.guidanceForApprovalId === matterPending.id);
  assert.ok(guidanceMail, "should persist a guidance mail in Matter thread");
  assert.equal(guidanceMail.kind, "status");
  assert.equal(guidanceMail.subject, "配置 Mofli 下载统计的 GitHub 只读令牌");
  assert.match(
    guidanceMail.body,
    /\[github\.com\/settings\/personal-access-tokens\/new\]\(https:\/\/github\.com\/settings\/personal-access-tokens\/new\)/,
  );

  await engine.handle("approval_resolve", {
    approvalId: matterPending.id,
    status: "rejected",
    chosenOptionId: "cancel",
  });
  await matterCall;

  // 2) Direct chat flow: guidance is persisted as an assistant message linked via detail.guidanceMessageId
  const directRun = store.begin({
    requestId: "req-guide-direct",
    text: "帮我配置 OpenAI Key",
    channelId: "channel:general",
    agentId: chief.id,
  }, "帮我配置 OpenAI Key");
  const directGrant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: directRun.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  const directCall = mcpPost(directGrant.url, directGrant.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "配置 OpenAI API Key",
        summary: "请创建只读模型访问权限的 API Key，并在下方盲填卡片中提交。",
        actionUrl: "https://platform.openai.com/api-keys",
        actionLabel: "打开 OpenAI 控制台",
        targetKind: "keychain_generic",
        service: "Demo OpenAI Key",
        account: "openai_api_key",
        fields: [{ id: "openai_api_key", label: "OpenAI API Key" }],
      },
    },
  });

  let directPending;
  for (let i = 0; i < 40; i++) {
    directPending = store.workspace.listApprovals({ status: "pending", limit: 10 })
      .find((ap) => !ap.rootTaskId && ap.runId === directRun.id && ap.actionKind === "secret_input");
    if (directPending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(directPending, "should create Direct Chat secret approval");
  assert.equal(typeof directPending.detail.guidanceMessageId, "string");

  const snap = store.snapshot(undefined, "channel:general");
  const guideMsg = snap.messages.find((m) => m.id === directPending.detail.guidanceMessageId);
  assert.ok(guideMsg, "should persist guidance as a real assistant message in Direct Chat");
  assert.equal(guideMsg.role, "assistant");
  assert.match(guideMsg.text, /\*\*配置 OpenAI API Key\*\*/);
  assert.match(guideMsg.text, /\[打开 OpenAI 控制台 ↗\]\(https:\/\/platform\.openai\.com\/api-keys\)/);

  await engine.handle("approval_resolve", {
    approvalId: directPending.id,
    status: "rejected",
    chosenOptionId: "cancel",
  });
  await directCall;
});

test("boss_request_secret supports ephemeral_secret one-time flow, target-aware options, and matter-close purge", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-secret-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const chief = store.workspace.getAgent("agent:coordinator");
  const hostCalls = [];
  const engine = new AgentEngine(
    store,
    async (method, args) => {
      hostCalls.push({ method, args });
      if (method === "ephemeral.secret_purge") {
        return { removed: 1 };
      }
      return null;
    },
    () => {},
  );
  onCleanup(() => engine.close());

  // Autonomy prompts explicitly steer one-time passwords to ephemeral_secret
  const promptText = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canEscalateMatter: true,
    canWriteMemory: true,
  }).join("\n");
  assert.match(promptText, /ephemeral_secret/);
  const turnHint = buildSecretRequestTurnGuidance("请帮我解锁旧签名钥匙串密码");
  assert.ok(turnHint);
  assert.match(turnHint, /ephemeral_secret/);

  const matter = store.createBackgroundTask({
    requestId: "req-ephemeral-matter",
    title: "再试一次旧 Bowong 签名钥匙串",
    text: "解锁签名钥匙串并继续发版",
    attachments: [],
    channelId: "channel:general",
    assigneeAgentId: chief.id,
  });
  const run = store.begin({
    requestId: "req-ephemeral-run",
    text: "解锁签名钥匙串",
    channelId: "channel:general",
    agentId: chief.id,
  }, "解锁签名钥匙串", matter.id);
  const grant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: run.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  // Tool schema exposes ephemeral_secret alongside persistent targets
  const listRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const secretTool = listRes.json.result.tools.find((tool) => tool.name === "boss_request_secret");
  assert.ok(secretTool);
  assert.ok(secretTool.inputSchema.properties.targetKind.enum.includes("ephemeral_secret"));

  // Duplicate targetKey or invalid key fails fast before prompting
  const dupRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "重复字段测试",
        summary: "测试重复 key 校验",
        targetKind: "ephemeral_secret",
        fields: [
          { id: "a", label: "密码 A", targetKey: "same_key" },
          { id: "b", label: "密码 B", targetKey: "same_key" },
        ],
      },
    },
  });
  assert.ok(dupRes.json.error, "should reject duplicate ephemeral field targetKey");

  // Valid ephemeral_secret call clamps TTL and sets one-time button copy
  const callPromise = mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "boss_request_secret",
      arguments: {
        title: "再试一次旧 Bowong 签名钥匙串",
        summary: "请输入上一次发版创建专用钥匙串时设置的密码，仅用于本次解锁，不会写入系统钥匙串。",
        targetKind: "ephemeral_secret",
        purpose: "解锁旧 Bowong 签名钥匙串",
        ttlSeconds: 9999,
        fields: [
          {
            id: "legacy_bowong_keychain_password",
            label: "旧 Bowong 签名钥匙串解锁密码",
            hint: "上一次发版创建专用钥匙串时设置的密码。",
          },
        ],
      },
    },
  });

  let pending;
  for (let i = 0; i < 40; i++) {
    pending = store.workspace.listApprovals({ status: "pending", limit: 10 })
      .find((ap) => ap.rootTaskId === matter.id && ap.actionKind === "secret_input");
    if (pending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pending, "should create pending ephemeral_secret approval");
  assert.equal(pending.detail.target.kind, "ephemeral_secret");
  assert.equal(pending.detail.target.ttlSeconds, 1800);
  assert.equal(pending.detail.target.purpose, "解锁旧 Bowong 签名钥匙串");
  assert.match(pending.detail.targetSummary, /临时安全文件/);
  assert.match(pending.detail.targetSummary, /30 分钟后自动销毁/);
  assert.equal(pending.options[0].label, "安全提交（仅本次使用）");
  assert.equal(pending.options[1].label, "暂不提供");

  const fakePath = join(dir, "legacy_bowong_keychain_password.secret");
  await engine.handle("approval_resolve", {
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: "secret_saved",
    secretFulfilled: {
      targetKind: "ephemeral_secret",
      savedFieldIds: ["legacy_bowong_keychain_password"],
      ephemeralHandleId: "eph_test_handle_1",
      expiresInSeconds: 1800,
      secretFiles: {
        legacy_bowong_keychain_password: fakePath,
      },
    },
  });

  const toolResp = await callPromise;
  const payload = JSON.parse(toolResp.json.result.content[0].text);
  assert.equal(payload.status, "saved");
  assert.equal(payload.targetKind, "ephemeral_secret");
  assert.equal(payload.ephemeral, true);
  assert.equal(payload.expiresInSeconds, 1800);
  assert.equal(payload.secretFiles.legacy_bowong_keychain_password, fakePath);
  assert.match(payload.usageReminder, /NEVER echo\/print/i);

  // Closing the matter triggers ephemeral.secret_purge on the desktop host
  await engine.handle("matter_set_disposition", {
    taskId: matter.id,
    disposition: "closed",
  });
  assert.ok(
    hostCalls.some((c) => c.method === "ephemeral.secret_purge" && c.args.rootTaskId === matter.id),
    "closing a matter should trigger ephemeral.secret_purge for its rootTaskId",
  );
});
