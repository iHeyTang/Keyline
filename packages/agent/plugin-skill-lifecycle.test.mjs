import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

const { feishuSlug } = providerExports("feishu");

const im = "plugin:" + feishuSlug + ":lark-im";
const pluginTree = taskDir => join(taskDir, "skills", ".plugins");
function files(taskDir) {
  const root = pluginTree(taskDir);
  return existsSync(root) ? readdirSync(root, { recursive: true }).filter(f => f.endsWith("SKILL.md")).sort() : [];
}

function setup(t, preset = "gemini") {
  const dir = mkdtempSync(join(tmpdir(), "kl-skill-lifecycle-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => null, () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function provider(name, kind) {
    return store.workspace.upsertProvider({
      id: "rt:test-" + name, name, kind, preset: name, command: process.execPath, args: [],
      available: true, enabled: true, config: {},
    });
  }
  const primary = provider(preset, "cli_process");
  const backup = provider("opencode", "acp_local");
  const agent = store.workspace.upsertAgent({
    ...store.workspace.listAgents()[0], runtimeProviderId: primary.id, executionSafetyMode: "workspace_write",
  });
  const channelId = store.workspace.listChannels()[0].id;
  const ep = store.connectors.upsertEndpoint({ platform: "feishu", label: "test", externalAppId: "test" });
  const scope = { slug: feishuSlug, agentId: agent.id };
  const grant = (actionId, enabled = true) =>
    engine.handle("plugin_capability_grant", { ...scope, endpointId: ep.id, actionId, enabled });
  const toggle = (skillId, enabled) => engine.handle("plugin_capability_skill", { ...scope, skillId, enabled });
  const active = () => engine.foregroundRuns.get(channelId);
  async function wait() {
    for (let i = 0; i < 400 && active(); i++) await delay(10);
    assert.ok(!active(), "run did not finish");
  }
  async function run(callback, mode = "readonly", failover = false) {
    let error;
    const adapter = {
      dispose() {},
      async run(launch, emit) {
        try {
          await callback(launch);
        } catch (e) { error ??= e; }
        if (failover && launch.provider.id === primary.id) {
          emit({ type: "failed", error: "HTTP 429 Too Many Requests: rate limit exceeded", recoverable: true });
        } else {
          emit({ type: "completed", finalText: "done" });
        }
      },
    };
    engine.cliAdapter = engine.acpAdapter = adapter;
    const { runId } = engine.startExternalRun({
      requestId: randomUUID(), text: "$" + im, agentId: agent.id, channelId, executionSafetyMode: mode,
      connection: { provider: "compatible", model: "external-runtime", baseUrl: "", apiKey: null, primaryLanguage: "zh-CN" },
    }, agent, primary, undefined, { providerChain: failover ? [primary, backup] : [primary] });
    await wait();
    if (error) throw error;
    return runId;
  }
  const tool = id => engine.capabilities.listTools({agentId:agent.id, channelId}).find(t => t.target.actionId === id).tool.name;
  return { engine, agent, store, grant, toggle, run, active, wait, tool };
}

test("per-turn readonly applies to the actual grant, skill_read, tool classification and files", async t => {
  const { grant, run, engine, store, agent, tool } = setup(t);
  await grant("bot.reply");
  let launch;
  await run(async current => {
    launch = current;
    const g = engine.mcp.grants.get(current.mcpEndpoint.token);
    assert.equal(g.agent.executionSafetyMode, "readonly");
    engine.mcp.refreshRunGrantAgent(current.runId, agent);
    assert.equal(g.agent.executionSafetyMode, "readonly");
    assert.equal(current.resolvePluginToolRisk(tool("bot.reply")), undefined);
    assert.equal(engine.mcp.toolsForGrant(g).some(entry => entry.name === tool("bot.reply")), false);
    assert.ok(!(await engine.mcp.executeHandlerTool(g, "skill_list", {})).skills.some(skill => skill.id === im));
    await assert.rejects(engine.mcp.executeHandlerTool(g, "skill_read", { id: im }));
    assert.deepEqual(files(current.taskDir), []);
    assert.doesNotMatch([current.systemContext, current.turnContext].join("\n"), /<skill id="plugin:builtin-feishu:lark-im"|kl_bot_reply/);
  });
  assert.equal(launch.executionSafetyMode, "readonly");
  assert.equal(store.workspace.getAgent(agent.id).executionSafetyMode, "workspace_write");
});

test("skills acquired or re-enabled mid-run are materialized, revoked ones disappear and cleanup is final", async t => {
  const { grant, toggle, run, tool, engine } = setup(t);
  let taskDir;
  await run(async launch => {
    taskDir = launch.taskDir;
    const names = () => files(taskDir).map(f => f.split("/").at(-2)).sort();
    assert.deepEqual(names(), []);
    await grant("bot.reply");
    const reply = tool("bot.reply");
    assert.equal(launch.resolvePluginToolRisk(reply), "write");
    assert.equal(launch.resolvePluginToolRisk("fake_" + reply), undefined);
    const legacy = name => ({ pluginSlug: "v1", pluginName: "v1", tool: { name, riskLevel: "read" } });
    engine.plugins.listPluginAgentTools = () => [legacy(reply), legacy("kl_legacy")];
    assert.equal(launch.resolvePluginToolRisk(reply), undefined, "duplicate names are ambiguous");
    assert.equal(launch.resolvePluginToolRisk("kl_legacy"), undefined, "a v1 contribution cannot claim a capability grant");
    engine.plugins.listPluginAgentTools = () => [];
    assert.deepEqual(names(), ["lark-im", "lark-shared"]);
    await grant("bot.lookup");
    const promptPath = join(taskDir, "prompt.md");
    writeFileSync(promptPath, tool("bot.lookup"));
    await grant("bot.lookup", false);
    assert.equal(existsSync(promptPath), false, "revoking one action retires the prompt even when both actions share a skill");
    assert.deepEqual(names(), ["lark-im", "lark-shared"]);
    await toggle("lark-im", false);
    assert.deepEqual(names(), ["lark-shared"]);
    await toggle("lark-im", true);
    assert.deepEqual(names(), ["lark-im", "lark-shared"]);
    await grant("bot.reply", false);
    assert.deepEqual(names(), []);
    assert.equal(launch.resolvePluginToolRisk(reply), undefined);
    await grant("bot.rows");
    assert.deepEqual(names(), ["lark-base", "lark-shared"]);
  }, "workspace_write");
  assert.ok(taskDir);
  assert.equal(existsSync(pluginTree(taskDir)), false);
});

test("Gemini to ACP failover rebuilds authorized prompt and rotates the grant without persisting old instructions", async t => {
  const { grant, run, engine, tool } = setup(t);
  await grant("bot.lookup");
  const lookup = tool("bot.lookup");
  let token;
  const attempts = [];
  await run(async launch => {
    attempts.push(launch.provider.preset);
    const context = [launch.systemContext, launch.turnContext].join("\n");
    assert.doesNotMatch(readFileSync(join(launch.taskDir, "brief.md"), "utf8"), /<skill id="plugin:builtin-feishu:lark-im"|kl_bot_lookup/);
    if (attempts.length === 1) {
      token = launch.mcpEndpoint.token;
      assert.equal(launch.resolvePluginToolRisk(lookup), "read");
      assert.match(launch.turnContext, /<skill id="plugin:builtin-feishu:lark-im"/);
      writeFileSync(join(launch.taskDir, "prompt.md"), context);
      await grant("bot.lookup", false);
      await grant("bot.rows");
    } else {
      assert.equal(engine.mcp.grants.has(token), false);
      assert.notEqual(launch.mcpEndpoint.token, token);
      assert.equal(launch.resolvePluginToolRisk(lookup), undefined);
      assert.doesNotMatch(context, /<skill id="plugin:builtin-feishu:lark-im"|kl_bot_lookup/);
      assert.equal(existsSync(join(launch.taskDir, "prompt.md")), false);
      assert.match(context, /lark-base/);
      assert.ok(!files(launch.taskDir).some(f => f.includes("/lark-im/")));
    }
  }, "workspace_write", true);
  assert.deepEqual(attempts, ["gemini", "opencode"]);
});

for (const preset of ["pi", "crush", "aider", "doubao", "qoder"]) {
  test(preset + " receives draft-only guidance, no MCP token or execution claims", async t => {
    const { grant, run } = setup(t, preset);
    await grant("bot.lookup");
    let seen = false;
    await run(async launch => {
      seen = true;
      assert.equal(launch.mcpEndpoint, undefined);
      assert.deepEqual(launch.mcpServers, []);
      assert.ok(files(launch.taskDir).some(f => f.includes("/lark-im/")));
      const context = [launch.systemContext, launch.turnContext, readFileSync(join(launch.taskDir, "brief.md"), "utf8")].join("\n");
      assert.match(context, /未接入 Keyline MCP/);
      assert.doesNotMatch(context, /kl_bot_lookup|boss_request_secret|boss_request_capability|skill_read|<skill id="plugin:builtin-feishu:lark-im"/);
    });
    assert.equal(seen, true);
  });
}

test("broker detach preserves live files, reattach checks current authorization and restores readonly", async t => {
  const { grant, run, engine, active, wait, tool, store } = setup(t);
  await grant("bot.lookup");
  await grant("bot.reply");
  let record;
  await run(async launch => {
    launch.onBrokerDetachReady(() => ({ kind: "cli", brokerProcId: "fake", lastSeq: 0 }));
    record = active().captureBrokerDetach();
  });
  assert.ok(files(record.taskDir).some(f => f.includes("/lark-im/")));
  await grant("bot.lookup", false);
  // Simulate a new engine's empty in-memory grant map and queued proxy traffic.
  engine.mcp.revokeRun(record.runId);
  store.getPendingPlannedRestartCheckpoint = () => ({ detachedBrokerRuns: [record] });
  engine.schedulePlannedRestartAutoResume = () => {};
  let upstreamAt;
  let finish;
  const registered = new Promise(resolve => { finish = resolve; });
  engine.brokerClient = {
    isConnected: () => true, inspectProcess: async () => ({ alive: true }), getMcpProxyUrl: () => null,
    connectExistingOnly: async () => true,
    registerMcpUpstream: async () => {
      upstreamAt = { mode: engine.mcp.grants.get(record.mcpGrant.token)?.agent.executionSafetyMode, files: files(record.taskDir) };
      finish();
      return null;
    },
  };
  let observed;
  engine.cliAdapter.reattach = async (_state, launch, emit) => {
    const g = engine.mcp.grants.get(record.mcpGrant.token);
    observed = { mode: launch.executionSafetyMode, grantMode: g?.agent.executionSafetyMode,
      files: files(launch.taskDir), risk: launch.resolvePluginToolRisk(tool("bot.reply")) };
    await registered;
    emit({ type: "completed", finalText: "done" });
  };
  try {
    await engine.bootstrapRuntimeBrokerAndPlannedResume(0);
    await wait();
    assert.deepEqual(upstreamAt, { mode: "readonly", files: [] });
    assert.deepEqual(observed, { mode: "readonly", grantMode: "readonly", files: [], risk: undefined });
    assert.equal(engine.mcp.grants.has(record.mcpGrant.token), false);
    assert.deepEqual(files(record.taskDir), []);
  } finally {
    finish();
    engine.brokerClient = null;
  }
});

test("files-only broker reuses a verified tree without a grant, and keeps watching for changes", async t => {
  const { grant, toggle, run, engine, active, wait } = setup(t, "pi");
  await grant("bot.lookup");
  let record;
  await run(async launch => {
    launch.onBrokerDetachReady(() => ({ kind: "cli", brokerProcId: "fake", lastSeq: 0 }));
    record = active().captureBrokerDetach();
  });
  assert.equal(record.mcpGrant, undefined);
  const path = join(pluginTree(record.taskDir), files(record.taskDir).find(f => f.includes("/lark-im/")));
  const before = statSync(path);
  engine.brokerClient = { isConnected: () => true, inspectProcess: async () => ({ alive: true }), getMcpProxyUrl: () => null };
  let observed;
  engine.cliAdapter.reattach = async (_state, launch, emit) => {
    const current = statSync(path);
    await toggle("lark-im", false);
    observed = { token: launch.mcpEndpoint?.token, inode: current.ino, created: current.birthtimeMs, after: existsSync(path) };
    emit({ type: "completed", finalText: "done" });
  };
  try {
    assert.ok(await engine.reattachDetachedBrokerRun(record));
    await wait();
    assert.deepEqual(observed, { token: undefined, inode: before.ino, created: before.birthtimeMs, after: false });
    assert.deepEqual(files(record.taskDir), []);
  } finally {
    engine.brokerClient = null;
  }
});
