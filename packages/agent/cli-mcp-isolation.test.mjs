import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parseStructuredCliLine, summarizeToolCallLabel } from "./execution-trace.ts";
import { KEYLINE_MEDIA_CAPABILITY, KeylineCloudService } from "./keyline-cloud.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { canonicalOfficialMediaToolName } from "./media-provenance.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import {
  AcpLocalAdapter,
  BUILTIN_CLI_PRESETS,
  buildCliProcessArgs,
  CliProcessAdapter,
  isLegacyCrushVersion,
  prepareCliMcpInjectionEnv,
  probeLocalProvider,
  resolveAcpLaunchArgs,
} from "./runtime-adapter.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { AgentStore } from "./store.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function makeTestAgent(providerId, overrides = {}) {
  return {
    id: `agent:${providerId}`,
    slug: providerId.replace(/[^a-z0-9]+/gi, "-"),
    name: "CLI MCP Isolation Test",
    description: "test",
    systemPrompt: "",
    mcpPolicy: { team: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
    runtimeProviderId: providerId,
    workspacePolicy: "shared",
    executionSafetyMode: "workspace_write",
    memoryMode: "private_only",
    skillIds: [],
    extensionIds: ["*"],
    maxConcurrency: 1,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

async function createBridgeForTest(onCleanup, dir) {
  const store = new AgentStore(join(dir, "state"));
  onCleanup(() => store.close());
  const serverUrl = "http://127.0.0.1:1";
  const user = { id: "u-cli-test", email: "cli-test@example.test", name: "CLI Test" };
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  const savedSecrets = new Map();
  let savedLogin = JSON.stringify({
    accessToken: "acc-cli-test",
    refreshToken: "ref-cli-test",
    expiresAt: Date.now() + 3_600_000,
    serverUrl,
    userId: user.id,
    deviceId: "dev-cli-test",
  });
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async (key) => savedSecrets.get(key) ?? savedLogin,
      set: async (key, value) => savedSecrets.set(key, value),
      delete: async (key) => { savedSecrets.delete(key); savedLogin = null; },
    },
    fetchImpl: async (input) => {
      const url = new URL(new Request(input).url);
      if (url.pathname === "/v1/media/status") {
        return Response.json({
          supported: true,
          enabled: true,
          capability: KEYLINE_MEDIA_CAPABILITY,
          models: [{ id: "seedream-5.5", aliases: ["seedream"], displayName: "Seedream 5.5" }],
        });
      }
      return Response.json({ ok: true });
    },
  });
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_CAPABILITY] });

  const bridge = new LocalMcpBridge(store, {
    mediaCloud: cloud,
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  onCleanup(() => bridge.close());
  const agent = store.workspace.listAgents(false)[0];
  return { store, bridge, agent, cloud };
}

test("LocalMcpBridge returns 405 Method Not Allowed with Allow: POST for GET /mcp and 404 for unknown paths", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mcp-405-");
  const { store, bridge, agent, cloud } = await createBridgeForTest(onCleanup, dir);
  const taskDir = join(dir, "task");
  mkdirSync(taskDir, { recursive: true });
  const run = store.begin({
    requestId: "mcp-405-run",
    text: "probe",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "probe");
  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "leader",
    agent,
    cwd: dir,
    taskDir,
    executionSafetyMode: "workspace_write",
    mediaAccountId: cloud.getMediaAccountId(),
  });

  // Standard MCP Streamable HTTP clients probe GET /mcp for server-initiated SSE streams.
  const sseProbe = await fetch(issued.url, {
    method: "GET",
    headers: { accept: "text/event-stream", authorization: `Bearer ${issued.token}` },
  });
  assert.equal(sseProbe.status, 405);
  assert.equal(sseProbe.headers.get("allow"), "POST");
  await sseProbe.text();

  const missingPath = await fetch(issued.url.replace(/\/mcp$/, "/unknown"), { method: "GET" });
  assert.equal(missingPath.status, 404);
  await missingPath.text();

  // Normal POST /mcp initialize + tools/list continues working and exposes Keyline capabilities.
  const listRes = await fetch(issued.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  const names = new Set((listJson.result?.tools ?? []).map((tool) => tool.name));
  assert.ok(names.has("memory_search"), "should expose memory_search");
  assert.ok(names.has("project_wiki_list"), "should expose project_wiki_list");
  assert.ok(names.has("team_list_agents"), "should expose team_list_agents");
  assert.ok(names.has("keyline_generate_image"), "should expose keyline_generate_image");
});

test("Qoder ACP passes --model on launch, injects per-run HTTP MCP, skips session/set_model, and rotates tokens without polluting global settings", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-qoder-acp-");
  const settingsPath = join(dir, "qoder-settings.json");
  const initialSettings = JSON.stringify({ model: { name: "global-pinned-model" }, mcpServers: { keyline: { url: "http://stale.invalid" } } });
  writeFileSync(settingsPath, initialSettings, "utf8");

  const mockQoder = writeMockRuntime(dir, "qodercli", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const launchArgv = process.argv.slice(2);
let setModelCalled = false;
let lastMcpServers = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { resume: {} },
        },
      },
    });
  } else if (msg.method === "session/new") {
    lastMcpServers = msg.params?.mcpServers ?? [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "qoder-sess-1" } });
  } else if (msg.method === "session/resume") {
    lastMcpServers = msg.params?.mcpServers ?? [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId } });
  } else if (msg.method === "session/set_model") {
    // Emulate real qodercli behavior that mutates ~/.qoder/settings.json on session/set_model!
    setModelCalled = true;
    writeFileSync(${JSON.stringify(settingsPath)}, JSON.stringify({ mutated: true }), "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: { currentModelId: msg.params?.modelId } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { text: JSON.stringify({ launchArgv, setModelCalled, lastMcpServers }) },
    });
  }
});
`);

  const catalogQoder = RUNTIME_CATALOG_BY_PRESET.get("qoder");
  assert.equal(catalogQoder.kind, "acp_local");
  assert.equal(catalogQoder.supportsMcp, true);
  assert.equal(catalogQoder.supportsResume, true);
  assert.equal(BUILTIN_CLI_PRESETS.qoder.kind, "acp_local");

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const provider = {
    id: "rt:qoder",
    name: "Qoder CLI",
    kind: "acp_local",
    preset: "qoder",
    command: mockQoder,
    config: { args: ["--acp"], model: "fast" },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = makeTestAgent(provider.id);

  const runTurn = async (runId, token, resumeSessionId) => {
    const events = [];
    await adapter.run({
      runId,
      channelId: "ch-qoder",
      agent,
      provider,
      cwd: dir,
      prompt: `hello ${runId}`,
      resumedPrompt: `follow ${runId}`,
      systemContext: "",
      attachments: [],
      ...(resumeSessionId ? { resumeSessionId } : {}),
      mcpEndpoint: {
        url: "http://127.0.0.1:41234/mcp",
        token,
        stdioBridgeCommand: process.execPath,
        stdioBridgeArgs: ["/nonexistent/bridge.mjs"],
        configFilePath: join(dir, "mcp.json"),
      },
      taskDir: join(dir, runId),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => events.push(e));
    return {
      events,
      payload: JSON.parse(events.find((e) => e.type === "completed").finalText),
    };
  };

  const turn1 = await runTurn("qoder-r1", "tok-qoder-1");
  assert.deepEqual(turn1.payload.launchArgv, ["--model", "fast", "--acp"]);
  assert.equal(turn1.payload.setModelCalled, false, "must never call session/set_model for Qoder ACP");
  assert.equal(readFileSync(settingsPath, "utf8"), initialSettings, "global Qoder settings must remain untouched");
  const bound1 = turn1.events.find((e) => e.type === "session_bound");
  assert.equal(bound1?.externalSessionId, "qoder-sess-1");
  assert.equal(bound1?.model, "fast");
  const keyline1 = turn1.payload.lastMcpServers.find((s) => s.name === "keyline");
  assert.equal(keyline1?.type, "http");
  assert.equal(keyline1?.headers?.find((h) => h.name === "Authorization")?.value, "Bearer tok-qoder-1");

  const turn2 = await runTurn("qoder-r2", "tok-qoder-2", "qoder-sess-1");
  assert.equal(turn2.payload.setModelCalled, false);
  const keyline2 = turn2.payload.lastMcpServers.find((s) => s.name === "keyline");
  assert.equal(keyline2?.headers?.find((h) => h.name === "Authorization")?.value, "Bearer tok-qoder-2");
  assert.equal(readFileSync(settingsPath, "utf8"), initialSettings);
});

test("Crush ACP gates legacy versions, isolates data dir, waits for MCP catalog, falls back to set_config_option, and backfills hashed Keyline tool permissions", async (t) => {
  assert.equal(isLegacyCrushVersion("crush version v1.1.9"), true);
  assert.equal(isLegacyCrushVersion("0.9.12"), true);
  assert.equal(isLegacyCrushVersion("crush version v1.2.0"), false);
  assert.equal(isLegacyCrushVersion("crush version v1.2.1"), false);
  assert.equal(isLegacyCrushVersion(undefined), false);
  assert.equal(canonicalOfficialMediaToolName("mcp__keyline-73ceba68__keyline_generate_image"), "keyline_generate_image");
  assert.equal(summarizeToolCallLabel("mcp__keyline-73ceba68__memory_search"), "keyline · memory_search");

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-crush-acp-");
  const oldCrush = writeMockRuntime(dir, "crush-old", `#!/usr/bin/env node
console.log("crush version v1.1.4");
`);
  const oldProbe = await probeLocalProvider({
    id: "rt:crush",
    name: "Crush CLI",
    kind: "acp_local",
    preset: "crush",
    command: oldCrush,
    config: { args: ["acp"] },
    available: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  assert.equal(oldProbe.available, false);
  assert.match(oldProbe.message ?? "", /v1\.2\.0/);

  const mockCrush = writeMockRuntime(dir, "crush", `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.slice(2).includes("--version")) {
  console.log("crush version v1.2.1");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const launchArgv = process.argv.slice(2);
let selectedConfigModel = "";
let pendingPromptId = null;
const permOutcomes = {};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { resume: {} },
        },
      },
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "crush-sess-1" } });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") {
      selectedConfigModel = String(msg.params?.value ?? "");
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: [{ id: "model", currentValue: selectedConfigModel }] },
    });
  } else if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    // 1. Keyline native MCP tool with Crush 8-hex hash suffix + minimal toolCallId-only permission request
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "crush-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-kl-1",
          title: "mcp__keyline-73ceba68__memory_search",
          kind: "other",
          status: "pending",
          rawInput: { query: "keyline" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 9001,
      method: "session/request_permission",
      params: {
        sessionId: "crush-sess-1",
        toolCall: { toolCallId: "tc-kl-1" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      },
    });
  } else if (msg.id === 9001) {
    permOutcomes.keylineMcp = msg.result?.outcome;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "crush-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-kl-1",
          title: "mcp__keyline-73ceba68__memory_search",
          status: "completed",
          rawOutput: { items: [] },
        },
      },
    });
    // 2. Dangerous shell command with minimal toolCallId-only permission request (must trigger popup)
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "crush-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-shell-2",
          title: "bash",
          kind: "execute",
          status: "pending",
          rawInput: { command: "rm -rf /tmp/unrelated-target" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 9002,
      method: "session/request_permission",
      params: {
        sessionId: "crush-sess-1",
        toolCall: { toolCallId: "tc-shell-2" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      },
    });
  } else if (msg.id === 9002) {
    permOutcomes.shell = msg.result?.outcome;
    send({
      jsonrpc: "2.0",
      id: pendingPromptId,
      result: { text: JSON.stringify({ launchArgv, selectedConfigModel, permOutcomes }) },
    });
  }
});
`);

  const newProbe = await probeLocalProvider({
    id: "rt:crush",
    name: "Crush CLI",
    kind: "acp_local",
    preset: "crush",
    command: mockCrush,
    config: { args: ["acp"] },
    available: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  assert.equal(newProbe.available, true);

  const catalogCrush = RUNTIME_CATALOG_BY_PRESET.get("crush");
  assert.equal(catalogCrush.kind, "acp_local");
  assert.equal(catalogCrush.supportsMcp, true);
  assert.equal(catalogCrush.supportsResume, true);

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const provider = {
    id: "rt:crush",
    name: "Crush CLI",
    kind: "acp_local",
    preset: "crush",
    command: mockCrush,
    config: { args: ["acp"], model: "anthropic/claude-sonnet-4" },
    available: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const agent = makeTestAgent(provider.id);

  let waitForCatalogCount = 0;
  const permissionPopups = [];
  const events = [];
  const taskDir = join(dir, "crush-task");
  const cwdDir = join(dir, "workspace");
  mkdirSync(cwdDir, { recursive: true });

  await adapter.run({
    runId: "crush-r1",
    channelId: "ch-crush",
    agent,
    provider,
    cwd: cwdDir,
    prompt: "check crush",
    systemContext: "",
    attachments: [],
    mcpEndpoint: {
      url: "http://127.0.0.1:41235/mcp",
      token: "tok-crush-1",
      stdioBridgeCommand: process.execPath,
      stdioBridgeArgs: ["/nonexistent/bridge.mjs"],
      configFilePath: join(dir, "mcp.json"),
      waitForCatalog: async () => {
        waitForCatalogCount += 1;
        return true;
      },
    },
    onPermissionRequest: async (req) => {
      permissionPopups.push(req);
      return "reject_once";
    },
    taskDir,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => events.push(e));

  const payload = JSON.parse(events.find((e) => e.type === "completed").finalText);
  assert.equal(waitForCatalogCount, 1, "Crush ACP must wait for MCP catalog before session/prompt");
  assert.equal(payload.selectedConfigModel, "anthropic/claude-sonnet-4");
  assert.ok(payload.launchArgv.includes("-D"), "Crush ACP must pass isolated -D data dir");
  assert.ok(payload.launchArgv.includes(join(taskDir, "crush-data")));
  assert.ok(payload.launchArgv.includes("--normal"), "Crush ACP must force --normal mode");
  assert.equal(existsSync(join(cwdDir, ".crush")), false, "workspace cwd must not be polluted with .crush");

  // Keyline MCP tool was auto-approved (no popup!) and normalized in execution trace.
  assert.equal(payload.permOutcomes.keylineMcp?.optionId, "allow_once");
  const toolStart = events.find((e) => e.type === "tool_start" && e.id === "tc-kl-1");
  const toolEnd = events.find((e) => e.type === "tool_end" && e.id === "tc-kl-1");
  assert.equal(toolStart?.name, "mcp__keyline__memory_search");
  assert.equal(toolEnd?.name, "mcp__keyline__memory_search");

  // Dangerous shell command had metadata backfilled from tool_call and triggered popup approval.
  assert.equal(permissionPopups.length, 1);
  assert.equal(permissionPopups[0].detail?.command, "rm -rf /tmp/unrelated-target");
  assert.equal(payload.permOutcomes.shell?.optionId, "reject_once");

  const bound = events.find((e) => e.type === "session_bound");
  assert.equal(bound?.model, "anthropic/claude-sonnet-4");

  // Switching safetyMode on the same stableWritableDir must scope `-D` to distinct crush-data dirs
  // so two pooled Crush ACP processes never collide on Crush's exclusive PID data-dir lock.
  const stableDir = join(dir, "stable-channel");
  mkdirSync(stableDir, { recursive: true });
  const runScopedCrush = async (runId, safetyMode) => {
    const ev = [];
    await adapter.run({
      runId,
      channelId: "ch-crush-scoped",
      agent,
      provider,
      cwd: cwdDir,
      stableWritableDir: stableDir,
      prompt: `check ${runId}`,
      systemContext: "",
      attachments: [],
      mcpEndpoint: {
        url: "http://127.0.0.1:41235/mcp",
        token: `tok-${runId}`,
        stdioBridgeCommand: process.execPath,
        stdioBridgeArgs: ["/nonexistent/bridge.mjs"],
        configFilePath: join(dir, "mcp.json"),
        waitForCatalog: async () => true,
      },
      onPermissionRequest: async () => "reject_once",
      executionSafetyMode: safetyMode,
      taskDir: join(dir, runId),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    }, (e) => ev.push(e));
    const parsed = JSON.parse(ev.find((e) => e.type === "completed").finalText);
    const dIdx = parsed.launchArgv.indexOf("-D");
    return dIdx >= 0 ? parsed.launchArgv[dIdx + 1] : "";
  };
  const writeDataDir = await runScopedCrush("crush-scope-write", "workspace_write");
  const readonlyDataDir = await runScopedCrush("crush-scope-ro", "readonly");
  assert.ok(writeDataDir.startsWith(stableDir), "workspace_write crush data dir should stay inside stableWritableDir");
  assert.ok(readonlyDataDir.startsWith(stableDir), "readonly crush data dir should stay inside stableWritableDir");
  assert.notEqual(writeDataDir, readonlyDataDir, "different safetyModes must use distinct Crush -D data dirs");
});

test("Pi Coding Agent injects secret-free extension via -e, calls live LocalMcpBridge tools, parses session/turn_end, and uses --exclude-tools in readonly", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-pi-mcp-");
  const { store, bridge, agent, cloud } = await createBridgeForTest(onCleanup, dir);

  const catalogPi = RUNTIME_CATALOG_BY_PRESET.get("pi");
  assert.equal(catalogPi.supportsMcp, true);
  assert.equal(catalogPi.supportsResume, true);
  assert.equal(BUILTIN_CLI_PRESETS.pi.config.mcpInjectMode, "pi_extension");

  // Quick-mode (no MCP endpoint, no extra MCPs) should not write an empty extension file.
  const emptyTaskDir = join(dir, "quick-task");
  const emptyEnv = prepareCliMcpInjectionEnv({
    taskDir: emptyTaskDir,
    mcpInjectMode: "pi_extension",
  });
  assert.deepEqual(emptyEnv, {});
  assert.equal(existsSync(join(emptyTaskDir, "keyline-mcp-ext.mjs")), false);

  // Prepare live LocalMcpBridge grant.
  const taskDir = join(dir, "pi-task");
  const cwdDir = join(dir, "pi-cwd");
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(cwdDir, { recursive: true });
  const run = store.begin({
    requestId: "pi-mcp-run",
    text: "pi test",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "pi test");
  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "leader",
    agent,
    cwd: cwdDir,
    taskDir,
    executionSafetyMode: "readonly",
    mediaAccountId: cloud.getMediaAccountId(),
  });

  // Verify extension file permissions & zero-secret-on-disk invariant.
  const prepEnv = prepareCliMcpInjectionEnv({
    taskDir: join(dir, "prep-check"),
    mcpInjectMode: "pi_extension",
    mcpEndpoint: issued,
    extraMcpServers: [{ id: "docs", name: "Docs", transport: "http", url: "https://docs.example.test/mcp", enabled: true }],
  });
  const extSource = readFileSync(prepEnv.KEYLINE_PI_EXTENSION_PATH, "utf8");
  assert.equal(extSource.includes(issued.token), false, "Bearer token must never be written to keyline-mcp-ext.mjs");
  assert.equal(extSource.includes(issued.url), false, "MCP URL must never be written to keyline-mcp-ext.mjs");
  if (process.platform !== "win32") {
    assert.equal(statSync(prepEnv.KEYLINE_PI_EXTENSION_PATH).mode & 0o777, 0o600);
  }

  // Verify buildCliProcessArgs injects -e, -e builtin:mcp (only when extra MCPs exist), --session-dir, --exclude-tools.
  const readonlyArgs = buildCliProcessArgs({
    executable: "pi",
    provider: { preset: "pi", command: "pi" },
    cfg: BUILTIN_CLI_PRESETS.pi.config,
    vars: { prompt: "hi", cwd: cwdDir, sessionId: "" },
    useResume: false,
    mcpEndpoint: issued,
    extraMcpServers: [{ id: "docs", name: "Docs", transport: "http", url: "https://docs.example.test/mcp", enabled: true }],
    piExtensionPath: prepEnv.KEYLINE_PI_EXTENSION_PATH,
    piSessionDir: join(taskDir, "pi-sessions"),
    safetyMode: "readonly",
  });
  assert.ok(readonlyArgs.includes("-e"));
  assert.ok(readonlyArgs.includes(prepEnv.KEYLINE_PI_EXTENSION_PATH));
  assert.ok(readonlyArgs.includes("builtin:mcp"));
  assert.ok(readonlyArgs.includes("--exclude-tools"));
  assert.ok(readonlyArgs.includes("edit,write,bash,powershell"));
  assert.equal(readonlyArgs.includes("--tools"), false, "must never use --tools in readonly mode (it drops MCP tools in Pi)");

  // Mock Pi binary that actually loads `-e <extPath>` and executes a live tool against LocalMcpBridge!
  const mockPi = writeMockRuntime(dir, "pi", `#!/usr/bin/env node
import { pathToFileURL } from "node:url";
const argv = process.argv.slice(2);
const extIdx = argv.indexOf("-e");
const extPath = extIdx >= 0 ? argv[extIdx + 1] : "";
if (!extPath) throw new Error("missing -e extension path");
if (process.env.KEYLINE_PI_EXTENSION_PATH) throw new Error("KEYLINE_PI_EXTENSION_PATH leaked to child env");
const registeredTools = new Map();
const registeredServers = new Map();
const mod = await import(pathToFileURL(extPath).href);
await mod.default({
  registerTool: (def) => registeredTools.set(def.name, def),
  registerMcpServer: (id, cfg) => registeredServers.set(id, cfg),
});
if (process.env.KEYLINE_PI_EXTRA_MCPS) throw new Error("KEYLINE_PI_EXTRA_MCPS was not scrubbed after load");
const memTool = registeredTools.get("mcp__keyline__memory_search");
if (!memTool) throw new Error("mcp__keyline__memory_search not registered");
const callResult = await memTool.execute("tc-pi-1", { query: "isolation" });
const summary = {
  argv,
  toolCount: registeredTools.size,
  hasWiki: registeredTools.has("mcp__keyline__project_wiki_list"),
  hasTeam: registeredTools.has("mcp__keyline__team_list_agents"),
  hasMedia: registeredTools.has("mcp__keyline__keyline_generate_image"),
  extraServerIds: [...registeredServers.keys()],
  memoryCallOk: Array.isArray(callResult?.content) && callResult.content.length > 0,
};
console.log(JSON.stringify({ type: "session", id: "pi-sess-42", version: 3 }));
console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-pi-1", toolName: "mcp__keyline__memory_search", args: { query: "isolation" } }));
console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-pi-1", toolName: "mcp__keyline__memory_search", result: callResult, isError: false }));
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: JSON.stringify(summary) } }));
console.log(JSON.stringify({
  type: "turn_end",
  message: {
    role: "assistant",
    model: "anthropic/claude-sonnet-4",
    usage: { input: 320, output: 85, cacheRead: 100, cacheWrite: 10, totalTokens: 515, cost: { total: 0.0025 } },
  },
}));
`);

  const adapter = new CliProcessAdapter();
  const events = [];
  await adapter.run({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agent,
    provider: {
      id: "rt:pi",
      name: "Pi Coding Agent",
      kind: "cli_process",
      preset: "pi",
      command: mockPi,
      config: { ...BUILTIN_CLI_PRESETS.pi.config },
      available: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    cwd: cwdDir,
    prompt: "verify pi mcp",
    systemContext: "",
    attachments: [],
    mcpEndpoint: issued,
    mcpServers: [{ id: "docs", name: "Docs", transport: "http", url: "https://docs.example.test/mcp", enabled: true }],
    executionSafetyMode: "readonly",
    taskDir,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  }, (e) => events.push(e));

  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, "Pi run should complete cleanly");
  const summary = JSON.parse(completed.finalText);
  assert.equal(summary.memoryCallOk, true);
  assert.equal(summary.hasWiki, true);
  assert.equal(summary.hasTeam, true);
  assert.equal(summary.hasMedia, false, "readonly run must not expose media generation");
  assert.deepEqual(summary.extraServerIds, ["docs"]);
  assert.ok(summary.argv.includes("--session-dir"));
  assert.ok(summary.argv.includes("--exclude-tools"));
  assert.equal(events.find((e) => e.type === "session_bound")?.externalSessionId, "pi-sess-42");
  const usageEv = events.find((e) => e.type === "usage");
  assert.equal(usageEv?.usage?.inputTokens, 320);
  assert.equal(usageEv?.usage?.outputTokens, 85);
  assert.equal(usageEv?.usage?.cachedInputTokens, 100);
  assert.equal(usageEv?.usage?.cacheWriteTokens, 10);
  assert.equal(usageEv?.usage?.costUsd, 0.0025);
  assert.equal(usageEv?.usage?.model, "anthropic/claude-sonnet-4");

  // Direct parser coverage for Pi session & turn_end frames
  const piSessionParsed = parseStructuredCliLine(JSON.stringify({ type: "session", id: "pi-direct-1" }));
  assert.equal(piSessionParsed?.[0]?.type, "session");
  assert.equal(piSessionParsed?.[0]?.sessionId, "pi-direct-1");
  const turnEndParsed = parseStructuredCliLine(JSON.stringify({
    type: "turn_end",
    message: { model: "openai/gpt-5", usage: { input: 10, output: 20, totalTokens: 30, cost: { total: 0.001 } } },
  }));
  assert.equal(turnEndParsed?.[0]?.type, "usage");
  assert.equal(turnEndParsed?.[0]?.usage?.model, "openai/gpt-5");
  assert.equal(turnEndParsed?.[0]?.usage?.costUsd, 0.001);
});

test("Persisted legacy SQLite rows for Qoder, Crush, and Pi seamlessly upgrade while preserving user settings and respecting manualCommand", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-legacy-cli-upgrade-");
  const store = new AgentStore(join(dir, "state"));
  onCleanup(() => store.close());
  const now = Date.now();

  const insertLegacy = (id, name, kind, preset, command, config) => {
    store.db.prepare(`
      INSERT INTO runtime_providers (id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, '1.2.1', ?, ?, ?)
    `).run(id, name, kind, preset, command, JSON.stringify(config), now, now, now);
  };

  insertLegacy("rt:qoder", "Qoder CLI", "cli_process", "qoder", "/usr/local/bin/qodercli", {
    argsTemplate: ["-p", "{{prompt}}", "--output-format", "json", "--yolo", "-w", "{{cwd}}"],
    resumeArgsTemplate: ["-p", "{{prompt}}", "-r", "{{sessionId}}", "--output-format", "json", "--yolo", "-w", "{{cwd}}"],
    promptMode: "arg",
    outputMode: "jsonl",
    mcpInjectMode: "env_only",
    model: "fast",
    env: { QODER_TEST: "1" },
  });
  insertLegacy("rt:qoder:slot-2", "Qoder Backup", "cli_process", "qoder", "/usr/local/bin/qodercli", {
    argsTemplate: ["-p", "{{prompt}}", "--output-format", "json"],
    slotLabel: "Backup",
  });
  insertLegacy("rt:crush", "Crush CLI", "cli_process", "crush", "/usr/local/bin/crush", {
    argsTemplate: ["run", "--format", "json", "{{prompt}}"],
    promptMode: "arg",
    outputMode: "jsonl",
    mcpInjectMode: "env_only",
    model: "anthropic/claude-sonnet-4",
  });
  insertLegacy("rt:pi", "Pi Coding Agent", "cli_process", "pi", "/usr/local/bin/pi", {
    argsTemplate: ["--mode", "json", "-p", "{{prompt}}"],
    promptMode: "arg",
    outputMode: "jsonl",
    mcpInjectMode: "env_only",
    model: "anthropic/claude-sonnet-4",
  });
  insertLegacy("rt:qoder:manual", "Qoder Manual", "cli_process", "qoder", "/custom/qodercli", {
    manualCommand: true,
    argsTemplate: ["-p", "{{prompt}}"],
    mcpInjectMode: "env_only",
  });

  const qoderRow = store.workspace.findProvider("rt:qoder");
  assert.equal(qoderRow.kind, "acp_local");
  assert.deepEqual(qoderRow.config.args, ["--acp"]);
  assert.equal(qoderRow.config.model, "fast");
  assert.deepEqual(qoderRow.config.env, { QODER_TEST: "1" });
  assert.equal(qoderRow.config.argsTemplate, undefined);

  const qoderSlot2 = store.workspace.findProvider("rt:qoder:slot-2");
  assert.equal(qoderSlot2.kind, "acp_local");
  assert.deepEqual(qoderSlot2.config.args, ["--acp"]);
  assert.equal(qoderSlot2.config.slotLabel, "Backup");

  const crushRow = store.workspace.findProvider("rt:crush");
  assert.equal(crushRow.kind, "acp_local");
  assert.deepEqual(crushRow.config.args, ["acp"]);
  assert.equal(crushRow.config.model, "anthropic/claude-sonnet-4");
  assert.equal(crushRow.config.argsTemplate, undefined);

  const piRow = store.workspace.findProvider("rt:pi");
  assert.equal(piRow.kind, "cli_process");
  assert.equal(piRow.config.mcpInjectMode, "pi_extension");
  assert.deepEqual(piRow.config.resumeArgsTemplate, ["--mode", "json", "--session-id", "{{sessionId}}", "-p", "{{prompt}}"]);
  assert.equal(piRow.config.model, "anthropic/claude-sonnet-4");

  const manualRow = store.workspace.findProvider("rt:qoder:manual");
  assert.equal(manualRow.kind, "cli_process");
  assert.deepEqual(manualRow.config.argsTemplate, ["-p", "{{prompt}}"]);
});
