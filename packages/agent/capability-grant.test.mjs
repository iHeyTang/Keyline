import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  buildAutonomyProtocolLines,
  buildCapabilityRequestTurnGuidance,
} from "./autonomy-protocol.ts";
import { formatRemoteApprovalPrompt } from "./connectors/remote-approval.ts";
import { AgentEngine } from "./engine.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

const { buildFeishuApprovalCard } = providerExports("feishu");

function tempDir(t, prefix = "keyline-cap-grant-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

test("boss_request_capability prompts, permission classifier, approval grant, and rejection flow", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);

  // Create a Feishu-style assistant partner whose Keyline micro-tools permission is disabled
  const assistant = store.workspace.upsertAgent({
    id: "agent:feishu-helper",
    slug: "feishu-helper",
    name: "superun 飞书事务助理",
    description: "飞书事务助理",
    systemPrompt: "负责飞书日常事务处理。",
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "read_global_write_private",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: {
      team: true,
      artifacts: true,
      memoryRead: true,
      memoryWrite: false,
      extensions: false,
      partnerAdmin: false,
    },
  });

  const engine = new AgentEngine(store, async () => null, () => {});
  t.after(async () => {
    await engine.close();
    store.close();
  });

  // 1. Prompt & turn-level anti-downgrade guidance
  const autonomyText = buildAutonomyProtocolLines({
    mode: "foreground_chat",
    trustScope: "owner",
    canAskDirectDecision: true,
    canWriteMemory: false,
  }).join("\n");
  assert.match(autonomyText, /boss_request_capability/);
  assert.match(autonomyText, /严禁.*降级/);

  const turnHint = buildCapabilityRequestTurnGuidance(
    "你应该做个小工具，用来记录我所有的待办的任务以及分支和MR进度",
    assistant,
  );
  assert.ok(turnHint, "should inject capability request guidance when extensions is disabled");
  assert.match(turnHint, /boss_request_capability/);
  assert.match(turnHint, /HTML/);

  assert.equal(
    buildCapabilityRequestTurnGuidance("帮我总结一下今天的会议纪要", assistant),
    undefined,
  );

  // 2. Runtime permission classifier allows boss_request_capability directly without double prompt
  assert.deepEqual(
    classifyKeylineNativeMcpPermission("mcp__keyline__boss_request_capability"),
    { decision: "allow", actionKind: "capability_grant" },
  );

  // 3. Exposed in owner chats (desktop & Feishu owner_dm) and NEVER in untrusted/trusted external chats
  const run = store.begin({
    requestId: "req-cap-1",
    text: "帮我做个待办台账小工具",
    channelId: "channel:general",
    agentId: assistant.id,
  }, "帮我做个待办台账小工具");

  const ownerGrant = await engine.mcp.issueToken({
    runId: run.id,
    channelId: "channel:general",
    agentId: assistant.id,
    role: "leader",
    agent: assistant,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const ownerList = await mcpPost(ownerGrant.url, ownerGrant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  const ownerTools = ownerList.json.result.tools.map((tool) => tool.name);
  assert.ok(ownerTools.includes("boss_request_capability"));
  assert.equal(ownerTools.includes("keyline_save_micro_tool"), false, "extensions disabled initially");

  for (const scope of ["trusted_external", "untrusted_external"]) {
    const extGrant = await engine.mcp.issueToken({
      runId: `run-ext-${scope}`,
      channelId: "channel:general",
      agentId: assistant.id,
      role: "leader",
      agent: assistant,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: scope,
    });
    const extList = await mcpPost(extGrant.url, extGrant.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    assert.equal(
      extList.json.result.tools.some((tool) => tool.name === "boss_request_capability"),
      false,
      `boss_request_capability must not be exposed for ${scope}`,
    );
  }

  // 4. Rejection flow keeps permission off and explicitly forbids downgrade workarounds
  const rejectPromise = mcpPost(ownerGrant.url, ownerGrant.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "boss_request_capability",
      arguments: {
        capability: "extensions",
        reason: "为你开发并原生安装「我的待办台账」Keyline 小工具",
        nextStep: "开发并原生安装「我的待办台账」Keyline 小工具",
      },
    },
  });

  let pendingReject;
  for (let i = 0; i < 40; i++) {
    pendingReject = store.workspace.listApprovals({ status: "pending" })
      .find((ap) => ap.actionKind === "capability_grant");
    if (pendingReject) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pendingReject, "should create pending capability_grant approval");
  assert.equal(pendingReject.detail.capability, "extensions");
  assert.equal(pendingReject.options[0].id, "grant_capability");

  // Verify Feishu / IM remote approval formatting for capability_grant
  const remoteText = formatRemoteApprovalPrompt({
    shortCode: "A1",
    approval: pendingReject,
    agentName: assistant.name,
  });
  assert.match(remoteText, /Keyline 小工具与扩展/);
  assert.match(remoteText, /一键开通并继续/);
  const feishuCard = buildFeishuApprovalCard({
    shortCode: "A1",
    approval: pendingReject,
    agentName: assistant.name,
    state: "pending",
  });
  assert.match(JSON.stringify(feishuCard), /Keyline 小工具与扩展/);
  assert.match(JSON.stringify(feishuCard), /grant_capability/);

  engine.resolveApprovalWithSideEffects({
    approvalId: pendingReject.id,
    status: "rejected",
    chosenOptionId: "reject",
    source: "mobile",
  });
  const rejectRes = await rejectPromise;
  const rejectPayload = JSON.parse(rejectRes.json.result.content[0].text);
  assert.equal(rejectPayload.status, "rejected");
  assert.equal(rejectPayload.granted, false);
  assert.match(rejectPayload.instruction, /严禁.*降级/);
  assert.equal(store.workspace.getAgent(assistant.id).mcpPolicy.extensions, false);

  // 5. Approval flow (including from Feishu mobile approval!) persists permission and unlocks micro-tool MCP tools
  const approvePromise = mcpPost(ownerGrant.url, ownerGrant.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "boss_request_capability",
      arguments: {
        capability: "extensions",
        reason: "为你开发并原生安装「我的待办台账」Keyline 小工具",
        nextStep: "开发并原生安装「我的待办台账」Keyline 小工具",
      },
    },
  });

  let pendingApprove;
  for (let i = 0; i < 40; i++) {
    pendingApprove = store.workspace.listApprovals({ status: "pending" })
      .find((ap) => ap.actionKind === "capability_grant");
    if (pendingApprove) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pendingApprove);

  engine.resolveApprovalWithSideEffects({
    approvalId: pendingApprove.id,
    status: "approved",
    chosenOptionId: "grant_capability",
    source: "mobile",
  });

  const approveRes = await approvePromise;
  const approvePayload = JSON.parse(approveRes.json.result.content[0].text);
  assert.equal(approvePayload.status, "granted");
  assert.equal(approvePayload.approved, true);
  assert.equal(approvePayload.granted, true);
  assert.equal(approvePayload.needsSessionRefresh, true);
  assert.equal(approvePayload.sessionWillAutoResume, true);

  const updatedAgent = store.workspace.getAgent(assistant.id);
  assert.equal(updatedAgent.mcpPolicy.extensions, true);
  assert.deepEqual(updatedAgent.extensionIds, ["*"]);

  // Live tools/list on the same grant immediately exposes micro-tool APIs
  const refreshedList = await mcpPost(ownerGrant.url, ownerGrant.token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/list",
  });
  const refreshedTools = refreshedList.json.result.tools.map((tool) => tool.name);
  assert.ok(refreshedTools.includes("keyline_save_micro_tool"));
  assert.ok(refreshedTools.includes("keyline_import_tool_package"));
  assert.ok(refreshedTools.includes("keyline_run_tool"));

  // Per-turn hint now stays silent since extensions is enabled
  assert.equal(
    buildCapabilityRequestTurnGuidance("帮我做个待办台账小工具", updatedAgent),
    undefined,
  );

  // 6. Calling boss_request_capability again returns already_granted without creating another approval
  const dedupRes = await mcpPost(ownerGrant.url, ownerGrant.token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "boss_request_capability",
      arguments: {
        capability: "extensions",
        reason: "重复申请测试",
      },
    },
  });
  const dedupPayload = JSON.parse(dedupRes.json.result.content[0].text);
  assert.equal(dedupPayload.status, "already_granted");
  assert.equal(dedupPayload.needsSessionRefresh, false);
  assert.equal(store.workspace.listApprovals({ status: "pending" }).length, 0);
});

test("AgentEngine seamlessly refreshes CLI session within the same run after owner approves boss_request_capability", async (t) => {
  const dir = tempDir(t, "keyline-cap-resume-");
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);

  const provider = store.workspace.upsertProvider({
    id: "rt:fake-cli",
    name: "Fake CLI",
    kind: "cli_process",
    preset: "codex",
    command: process.execPath,
    args: [],
    available: true,
    enabled: true,
    config: { model: "fake-1" },
  });

  const assistant = store.workspace.upsertAgent({
    id: "agent:feishu-no-ext",
    slug: "feishu-no-ext",
    name: "飞书小助手",
    description: "测试伙伴",
    systemPrompt: "协助主人处理事务。",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "read_global_write_private",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: {
      team: true,
      artifacts: true,
      memoryRead: true,
      memoryWrite: false,
      extensions: false,
      partnerAdmin: false,
    },
  });

  const engine = new AgentEngine(store, async () => null, () => {});
  t.after(async () => {
    await engine.close();
    store.close();
  });

  const observedAttempts = [];
  engine.cliAdapter = {
    dispose: () => {},
    run: async (launch, onEvent) => {
      const listRes = await mcpPost(launch.mcpEndpoint.url, launch.mcpEndpoint.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const toolNames = listRes.json.result.tools.map((tool) => tool.name);
      observedAttempts.push({
        attemptNumber: observedAttempts.length + 1,
        resumeSessionId: launch.resumeSessionId,
        prompt: launch.prompt,
        systemContext: launch.systemContext,
        turnContext: launch.turnContext ?? "",
        hasMicroToolSave: toolNames.includes("keyline_save_micro_tool"),
      });

      if (observedAttempts.length === 1) {
        onEvent({ type: "session_bound", externalSessionId: "ext-sess-before-grant" });
        // Attempt 1 requests missing `extensions` capability; approve it asynchronously
        const callPromise = mcpPost(launch.mcpEndpoint.url, launch.mcpEndpoint.token, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "boss_request_capability",
            arguments: {
              capability: "extensions",
              reason: "为你开发并原生安装待办台账小工具",
              nextStep: "原生安装「我的待办台账」小工具",
            },
          },
        });
        for (let i = 0; i < 40; i++) {
          const pending = store.workspace.listApprovals({ status: "pending" })
            .find((ap) => ap.actionKind === "capability_grant");
          if (pending) {
            engine.resolveApprovalWithSideEffects({
              approvalId: pending.id,
              status: "approved",
              chosenOptionId: "grant_capability",
              source: "desktop",
            });
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        const callRes = await callPromise;
        const payload = JSON.parse(callRes.json.result.content[0].text);
        assert.equal(payload.sessionWillAutoResume, true);
        onEvent({ type: "completed", finalText: "已获得权限，正在继续为你完成。" });
        return;
      }

      // Attempt 2 should now see `keyline_save_micro_tool` in fresh tools/list and deliver the real final reply
      assert.equal(toolNames.includes("keyline_save_micro_tool"), true);
      onEvent({ type: "completed", finalText: "「我的待办台账」Keyline 原生小工具已安装完成，可在工具面板直接打开。" });
    },
  };

  const sent = engine.send({
    requestId: "req-auto-resume-1",
    text: "帮我做个 Keyline 小工具记录待办任务和 git 分支进度",
    channelId: "channel:general",
    agentId: assistant.id,
    connection: {
      provider: "compatible",
      model: "external-runtime",
      baseUrl: "",
      apiKey: null,
      primaryLanguage: "zh-CN",
    },
  });

  // Wait for the run to complete (both Attempt 1 and auto-resumed Attempt 2)
  let runRecord;
  let snap;
  for (let i = 0; i < 100; i++) {
    snap = store.snapshot(undefined, "channel:general");
    runRecord = snap.runs.find((r) => r.id === sent.runId);
    if (runRecord && runRecord.status !== "running") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(runRecord?.status, "completed");
  assert.equal(observedAttempts.length, 2, "should seamlessly run Attempt 2 after capability approval");

  // Attempt 1 saw missing extensions warning and no keyline_save_micro_tool
  assert.equal(observedAttempts[0].hasMicroToolSave, false);
  assert.match(observedAttempts[0].systemContext, /当前未开通/);
  assert.match(observedAttempts[0].turnContext, /boss_request_capability/);

  // Attempt 2 started a fresh CLI session (resumeSessionId cleared) with updated tools/list and prompt
  assert.equal(observedAttempts[1].resumeSessionId, undefined);
  assert.equal(observedAttempts[1].hasMicroToolSave, true);
  assert.match(observedAttempts[1].prompt, /权限已由主人一键开通/);
  assert.match(observedAttempts[1].prompt, /帮我做个 Keyline 小工具记录待办任务和 git 分支进度/);
  assert.doesNotMatch(observedAttempts[1].turnContext, /小工具权限前置申请强约束/);

  // Final persisted assistant message is Attempt 2's real delivery, not Attempt 1's transition stub
  const finalAssistant = snap.messages.find((m) => m.runId === sent.runId && m.role === "assistant");
  assert.match(finalAssistant?.text ?? "", /Keyline 原生小工具已安装完成/);
});

test("boss_request_capability upgrades a specific tool whitelist without forcing a session refresh", async (t) => {
  const dir = tempDir(t, "keyline-cap-whitelist-");
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);

  const restricted = store.workspace.upsertAgent({
    id: "agent:restricted-ext",
    slug: "restricted-ext",
    name: "受限伙伴",
    description: "测试工具白名单升级",
    systemPrompt: "测试",
    workspacePolicy: "shared",
    skillIds: [],
    extensionIds: ["keyline.diff"],
    mcpPolicy: {
      team: true,
      artifacts: true,
      memoryRead: true,
      memoryWrite: false,
      extensions: true,
      partnerAdmin: false,
    },
  });

  const engine = new AgentEngine(store, async () => null, () => {});
  t.after(async () => {
    await engine.close();
    store.close();
  });

  const run = store.begin({
    requestId: "req-whitelist-1",
    text: "运行 json-viewer",
    channelId: "channel:general",
    agentId: restricted.id,
  }, "运行 json-viewer");

  const grant = await engine.mcp.issueToken({
    runId: run.id,
    channelId: "channel:general",
    agentId: restricted.id,
    role: "leader",
    agent: restricted,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  const callPromise = mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "boss_request_capability",
      arguments: {
        capability: "extensions",
        toolId: "keyline.json-viewer",
        reason: "需要调用 JSON 查看器完成格式化",
      },
    },
  });

  let pending;
  for (let i = 0; i < 40; i++) {
    pending = store.workspace.listApprovals({ status: "pending" })
      .find((ap) => ap.actionKind === "capability_grant");
    if (pending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pending);

  engine.resolveApprovalWithSideEffects({
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: "grant_capability",
    source: "desktop",
  });

  const res = await callPromise;
  const payload = JSON.parse(res.json.result.content[0].text);
  assert.equal(payload.status, "granted");
  assert.equal(payload.needsSessionRefresh, false);
  assert.equal(payload.sessionWillAutoResume, false);
  assert.deepEqual(
    store.workspace.getAgent(restricted.id).extensionIds,
    ["keyline.diff", "keyline.json-viewer"],
  );
});

test("legacy SQLite approval_requests schema upgrades cleanly to accept capability_grant", (t) => {
  const dir = tempDir(t, "keyline-cap-migrate-");
  const initialStore = new AgentStore(dir);
  initialStore.close();

  // Downgrade approval_requests to pre-capability_grant CHECK constraint
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("DROP TABLE approval_requests");
  db.exec(`
    CREATE TABLE approval_requests (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id),
      task_id TEXT REFERENCES background_tasks(id),
      root_task_id TEXT REFERENCES background_tasks(id),
      run_id TEXT REFERENCES runs(id),
      agent_id TEXT NOT NULL REFERENCES agents(id),
      action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover', 'secret_input')),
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
  db.close();

  const migratedStore = new AgentStore(dir);
  t.after(() => migratedStore.close());
  seedTestTeam(migratedStore.workspace);

  const created = migratedStore.workspace.createApproval({
    channelId: "channel:general",
    agentId: "agent:coordinator",
    actionKind: "capability_grant",
    title: "允许开启 Keyline 小工具权限？",
    detail: { capability: "extensions", capabilityLabel: "Keyline 小工具与扩展" },
  });
  assert.equal(created.actionKind, "capability_grant");
});
