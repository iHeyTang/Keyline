import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { describeMemoryScope, isDeviceMemoryScope } from "./memory-scope.ts";
import {
  MEMORY_UPDATES_FILENAME,
  applyCliMemoryUpdatesFile,
  buildTurnRelevantMemoryHint,
  buildUnifiedMemoryPrompt,
  providerSupportsKeylineMcp,
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "./unified-memory.ts";

function makeAgent(overrides = {}) {
  return {
    id: "agent:demo",
    slug: "demo",
    name: "测试伙伴",
    description: "测试用",
    avatar: { kind: "preset", value: "mofli" },
    runtimeProviderId: "rt:codex",
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: {
      team: true,
      artifacts: true,
      memoryRead: true,
      memoryWrite: true,
      extensions: false,
    },
    memoryMode: "read_global_write_private",
    maxConcurrency: 2,
    isBuiltin: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("buildUnifiedMemoryPrompt adapts to MCP vs non-MCP engines, memoryMode, and trustScope", () => {
  const now = Date.now();
  const memories = [
    { scope: "global", key: "reply_style", value: "先说结论再展开细节", source: "user", updatedAt: now },
    { scope: "agent:agent:demo", key: "repo_root", value: "/Users/me/superun", source: "agent:agent:demo", updatedAt: now - 10 },
    { scope: "agent:agent:other", key: "secret_other", value: "不应泄露给其他伙伴", source: "agent:agent:other", updatedAt: now },
    { scope: "channel:ch-1", key: "sprint", value: "本周目标 v2.4", source: "user", updatedAt: now - 20 },
  ];

  const codexProvider = { id: "rt:codex", preset: "codex", kind: "cli_process", name: "Codex CLI", command: "codex" };
  const agyProvider = { id: "rt:agy", preset: "agy", kind: "cli_process", name: "Antigravity CLI", command: "agy" };
  const geminiProvider = { id: "rt:gemini", preset: "gemini", kind: "cli_process", name: "Gemini CLI", command: "gemini" };
  const aiderProvider = { id: "rt:aider", preset: "aider", kind: "cli_process", name: "Aider CLI", command: "aider" };
  const acpProvider = { id: "rt:kimi", preset: "kimi", kind: "acp_local", name: "Kimi Code CLI", command: "kimi" };

  assert.equal(providerSupportsKeylineMcp(codexProvider), true);
  assert.equal(providerSupportsKeylineMcp(acpProvider), true);
  assert.equal(providerSupportsKeylineMcp(agyProvider), true);
  // The retired Gemini CLI entry is a search alias, not a registered MCP provider.
  assert.equal(providerSupportsKeylineMcp(geminiProvider), false);
  assert.equal(providerSupportsKeylineMcp(aiderProvider), false);

  // 1. MCP-capable engine in owner session reads global + agent + channel, gets MCP instructions
  const codexLines = buildUnifiedMemoryPrompt({
    agent: makeAgent({ memoryMode: "shared_global" }),
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "owner",
    memories,
    memoryUpdatesPath: "/tmp/run/memory-updates.json",
  }).join("\n");
  assert.match(codexLines, /\[全局共享\] reply_style: 先说结论再展开细节/);
  assert.match(codexLines, /\[伙伴私有\] repo_root: \/Users\/me\/superun/);
  assert.match(codexLines, /\[当前频道\] sprint: 本周目标 v2\.4/);
  assert.doesNotMatch(codexLines, /secret_other/);
  assert.match(codexLines, /memory_write/);
  assert.match(codexLines, /"forget"/);
  assert.doesNotMatch(codexLines, /memory-updates\.json/);

  // 2. Non-MCP CLI engine gets file sync path instructions
  const aiderLines = buildUnifiedMemoryPrompt({
    agent: makeAgent({ memoryMode: "read_global_write_private" }),
    provider: aiderProvider,
    channelId: "ch-1",
    trustScope: "owner",
    memories,
    memoryUpdatesPath: "/tmp/run/memory-updates.json",
  }).join("\n");
  assert.match(aiderLines, /memory-updates\.json/);
  assert.match(aiderLines, /\[全局共享\] reply_style/);

  // 3. private_only excludes global
  const privateLines = buildUnifiedMemoryPrompt({
    agent: makeAgent({ memoryMode: "private_only" }),
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "owner",
    memories,
    memoryUpdatesPath: "/tmp/run/memory-updates.json",
  }).join("\n");
  assert.doesNotMatch(privateLines, /reply_style/);
  assert.match(privateLines, /repo_root/);

  // 4. untrusted_external chat excludes global AND disables write instructions
  const untrustedLines = buildUnifiedMemoryPrompt({
    agent: makeAgent({ memoryMode: "shared_global" }),
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "untrusted_external",
    memories,
    memoryUpdatesPath: "/tmp/run/memory-updates.json",
  }).join("\n");
  assert.doesNotMatch(untrustedLines, /reply_style/);
  assert.match(untrustedLines, /repo_root/);
  assert.match(untrustedLines, /sprint/);
  assert.doesNotMatch(untrustedLines, /memory_write/);
  assert.match(untrustedLines, /禁止写入或修改记忆|写入\/修改记忆/);

  // 5. trusted_external chat (e.g. Feishu colleague group) ALSO excludes global personal memory
  // even when the partner uses shared_global or read_global_write_private, while preserving agent + channel memory
  const trustedExtLines = buildUnifiedMemoryPrompt({
    agent: makeAgent({ memoryMode: "shared_global" }),
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "trusted_external",
    memories,
    memoryUpdatesPath: "/tmp/run/memory-updates.json",
  }).join("\n");
  assert.doesNotMatch(trustedExtLines, /reply_style/);
  assert.match(trustedExtLines, /repo_root/);
  assert.match(trustedExtLines, /sprint/);
  assert.doesNotMatch(trustedExtLines, /memory_write/);
  assert.match(trustedExtLines, /已自动隔离主人的全局个人记忆/);
});

test("applyCliMemoryUpdatesFile syncs save/forget, enforces scopes, blocks secrets, and cleans up", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mem-sync-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const agentShared = makeAgent({ id: "agent:shared", memoryMode: "shared_global" });
  const agentPrivateWrite = makeAgent({ id: "agent:priv", memoryMode: "read_global_write_private" });
  const updatesFile = join(dir, MEMORY_UPDATES_FILENAME);

  // Owner + shared_global: saves global, saves agent, rejects credential
  writeFileSync(updatesFile, JSON.stringify([
    { op: "save", scope: "global", key: "lang", value: "使用简体中文回复" },
    { op: "save", scope: "agent", key: "style", value: "代码审查优先指出安全风险" },
    { op: "save", scope: "global", key: "api_key", value: "sk-proj-1234567890abcdef1234567890" },
  ]));
  const res1 = applyCliMemoryUpdatesFile({
    filePath: updatesFile,
    agent: agentShared,
    channelId: "ch-1",
    trustScope: "owner",
    store,
  });
  assert.deepEqual(res1, { applied: 2, forgotten: 0, rejected: 1 });
  assert.equal(existsSync(updatesFile), false);

  const list1 = store.listMemory();
  assert.equal(list1.find((m) => m.scope === "global" && m.key === "lang")?.value, "使用简体中文回复");
  assert.equal(list1.find((m) => m.scope === "agent:agent:shared" && m.key === "style")?.value, "代码审查优先指出安全风险");
  assert.equal(list1.some((m) => m.key === "api_key"), false);

  // read_global_write_private downgrades global save to agent scope and blocks deleting global
  writeFileSync(updatesFile, JSON.stringify([
    { op: "save", scope: "global", key: "habit", value: "喜欢先看 diff" },
    { op: "forget", scope: "global", key: "lang" },
  ]));
  const res2 = applyCliMemoryUpdatesFile({
    filePath: updatesFile,
    agent: agentPrivateWrite,
    channelId: "ch-1",
    trustScope: "owner",
    store,
  });
  assert.deepEqual(res2, { applied: 1, forgotten: 0, rejected: 1 });
  assert.equal(store.listMemory().find((m) => m.scope === "agent:agent:priv" && m.key === "habit")?.value, "喜欢先看 diff");
  assert.equal(store.listMemory().find((m) => m.scope === "global" && m.key === "lang")?.value, "使用简体中文回复");

  // External non-owner chat cannot write or delete
  writeFileSync(updatesFile, JSON.stringify([
    { op: "forget", scope: "global", key: "lang" },
  ]));
  const res3 = applyCliMemoryUpdatesFile({
    filePath: updatesFile,
    agent: agentShared,
    channelId: "ch-1",
    trustScope: "trusted_external",
    store,
  });
  assert.deepEqual(res3, { applied: 0, forgotten: 0, rejected: 1 });
  assert.equal(existsSync(updatesFile), false);
  assert.equal(store.listMemory().find((m) => m.scope === "global" && m.key === "lang")?.value, "使用简体中文回复");

  // Owner + shared_global can forget global entry cleanly
  writeFileSync(updatesFile, JSON.stringify([
    { op: "forget", scope: "global", key: "lang" },
  ]));
  const res4 = applyCliMemoryUpdatesFile({
    filePath: updatesFile,
    agent: agentShared,
    channelId: "ch-1",
    trustScope: "owner",
    store,
  });
  assert.deepEqual(res4, { applied: 0, forgotten: 1, rejected: 0 });
  assert.equal(store.listMemory().some((m) => m.scope === "global" && m.key === "lang"), false);
});

test("LocalMcpBridge exposes memory_propose and memory_forget and enforces scopes", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-mcp-mem-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const mcp = new LocalMcpBridge(store, {
    delegateTask: () => { throw new Error("unused"); },
    createMatter: () => { throw new Error("unused"); },
    handoffTask: () => { throw new Error("unused"); },
    requestApproval: async () => "approved",
    reviewSubtask: () => { throw new Error("unused"); },
  });
  onCleanup(() => mcp.close());

  const agent = makeAgent({ id: "agent:mcp-mem", memoryMode: "shared_global" });
  const ownerIssued = await mcp.issueToken({
    runId: "run-1",
    channelId: "ch-1",
    agentId: agent.id,
    role: "leader",
    agent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  const rpc = async (token, method, params = {}) => {
    const res = await fetch(ownerIssued.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return await res.json();
  };

  const listed = await rpc(ownerIssued.token, "tools/list");
  const toolNames = listed.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("memory_search"));
  assert.ok(toolNames.includes("memory_write"));

  // Save via canonical memory_write -> search -> forget via canonical memory_write (and legacy memory_propose/forget stay compatible)
  const saveRes = await rpc(ownerIssued.token, "tools/call", {
    name: "memory_write",
    arguments: { action: "save", scope: "global", key: "preferred_editor", value: "Cursor + Keyline" },
  });
  assert.equal(saveRes.result.isError, undefined);

  const searchRes = await rpc(ownerIssued.token, "tools/call", {
    name: "memory_search",
    arguments: { query: "Cursor" },
  });
  const searchData = JSON.parse(searchRes.result.content[0].text);
  assert.equal(searchData.items.length, 1);
  assert.equal(searchData.items[0].key, "preferred_editor");

  const forgetRes = await rpc(ownerIssued.token, "tools/call", {
    name: "memory_write",
    arguments: { action: "forget", scope: "global", key: "preferred_editor" },
  });
  const forgetData = JSON.parse(forgetRes.result.content[0].text);
  assert.equal(forgetData.forgotten, true);
  assert.equal(store.listMemory().some((m) => m.key === "preferred_editor"), false);

  // External non-owner session does NOT get memory_write (nor legacy aliases),
  // and memory_search excludes owner global memory while keeping agent-private + channel memory.
  store.memoryUpdate("global", "owner_private_salary", "年终奖与个人财务规划", "user");
  store.memoryUpdate(`agent:${agent.id}`, "work_faq", "发版窗口为每周三晚 8 点", `agent:${agent.id}`);
  store.memoryUpdate("channel:ch-ext", "group_topic", "本周冲刺聚焦飞书群助理", "user");

  const extIssued = await mcp.issueToken({
    runId: "run-2",
    channelId: "ch-ext",
    agentId: agent.id,
    role: "leader",
    agent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "trusted_external",
  });
  const extTools = (await rpc(extIssued.token, "tools/list")).result.tools.map((tool) => tool.name);
  assert.ok(extTools.includes("memory_search"));
  assert.equal(extTools.includes("memory_write"), false);
  assert.equal(extTools.includes("memory_propose"), false);
  assert.equal(extTools.includes("memory_forget"), false);

  const extGlobalSearch = await rpc(extIssued.token, "tools/call", {
    name: "memory_search",
    arguments: { query: "财务" },
  });
  const extGlobalData = JSON.parse(extGlobalSearch.result.content[0].text);
  assert.equal(extGlobalData.items.length, 0, "trusted_external must never read global owner memories");

  const extAllowedSearch = await rpc(extIssued.token, "tools/call", {
    name: "memory_search",
    arguments: { query: "" },
  });
  const extAllowedData = JSON.parse(extAllowedSearch.result.content[0].text);
  const extKeys = extAllowedData.items.map((item) => item.key);
  assert.equal(extKeys.includes("owner_private_salary"), false);
  assert.equal(extKeys.includes("work_faq"), true);
  assert.equal(extKeys.includes("group_topic"), true);
});

test("buildUnifiedMemoryPrompt stableOrder keeps prefix byte-identical across queries while buildTurnRelevantMemoryHint catches overflow matches", () => {
  const now = Date.now();
  const memories = [];
  for (let i = 0; i < 30; i += 1) {
    memories.push({
      scope: "global",
      key: `pref_item_${String(i).padStart(2, "0")}`,
      value: i === 28 ? "superun iOS 苹果拒审排查需要检查麦克风权限文案" : `常规工作偏好记录编号 ${i}`,
      source: "user",
      updatedAt: now - i * 1_000,
    });
  }
  const agent = makeAgent({ memoryMode: "shared_global" });
  const codexProvider = { id: "rt:codex", preset: "codex", kind: "cli_process", name: "Codex CLI", command: "codex" };

  const turn1Sys = buildUnifiedMemoryPrompt({
    agent,
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "owner",
    memories,
    memoryUpdatesPath: "/tmp/m.json",
    query: "排查 superun 分支清理问题",
    stableOrder: true,
  }).join("\n");
  const turn2Sys = buildUnifiedMemoryPrompt({
    agent,
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "owner",
    memories,
    memoryUpdatesPath: "/tmp/m.json",
    query: "superun iOS 苹果拒审 麦克风权限文案",
    stableOrder: true,
  }).join("\n");

  assert.equal(turn1Sys, turn2Sys, "stableOrder system memory block must not reorder on different per-turn queries");

  const overflowHint = buildTurnRelevantMemoryHint({
    agent,
    channelId: "ch-1",
    trustScope: "owner",
    memories,
    query: "superun iOS 苹果拒审 麦克风权限文案",
  });
  assert.ok(overflowHint, "expected overflow query-matched memory to surface in per-turn hint");
  assert.match(overflowHint, /pref_item_28/);

  // Non-owner trusted_external must never surface global overflow memories either
  const extOverflowHint = buildTurnRelevantMemoryHint({
    agent,
    channelId: "ch-1",
    trustScope: "trusted_external",
    memories,
    query: "superun iOS 苹果拒审 麦克风权限文案",
  });
  assert.equal(extOverflowHint, undefined);
});

test("WP2 device:<deviceId> memory scope supports self read/write/forget, blocks peer devices and non-owner sessions, and keeps stable prompt order", () => {
  assert.deepEqual(describeMemoryScope("device:dev-mac001"), { id: "device:dev-mac001", name: "dev-mac001", priority: 1 });
  assert.equal(isDeviceMemoryScope("device:dev-mac001"), true);
  assert.equal(isDeviceMemoryScope("global"), false);

  const agent = makeAgent({ id: "agent:dev-test", memoryMode: "shared_global" });
  const codexProvider = { id: "rt:codex", preset: "codex", kind: "cli_process", name: "Codex CLI", command: "codex" };

  // Owner readable scopes include self device, exclude peer devices
  const ownerScopes = resolveReadableMemoryScopes(agent, "ch-1", "owner", "dev-mac001");
  assert.equal(ownerScopes.has("global"), true);
  assert.equal(ownerScopes.has("device:dev-mac001"), true);
  assert.equal(ownerScopes.has("device:dev-win002"), false);

  // Non-owner sessions never read or write device:<self>
  const extScopes = resolveReadableMemoryScopes(agent, "ch-1", "trusted_external", "dev-mac001");
  assert.equal(extScopes.has("device:dev-mac001"), false);
  const extWrite = resolveWritableMemoryScope(agent, "ch-1", "device", "trusted_external", "dev-mac001");
  assert.equal(extWrite.allowed, false);

  // Self device write/forget succeeds; peer device write/forget blocked
  const writeSelf = resolveWritableMemoryScope(agent, "ch-1", "device", "owner", "dev-mac001");
  assert.deepEqual(writeSelf, { allowed: true, scope: "device:dev-mac001", downgradedFromGlobal: false });
  const writePeer = resolveWritableMemoryScope(agent, "ch-1", "device:dev-win002", "owner", "dev-mac001");
  assert.equal(writePeer.allowed, false);

  const forgetSelf = resolveForgettableMemoryScopes(agent, "ch-1", "device", "owner", "dev-mac001");
  assert.deepEqual(forgetSelf, { allowed: true, scopes: ["device:dev-mac001"] });
  const forgetPeer = resolveForgettableMemoryScopes(agent, "ch-1", "device:dev-win002", "owner", "dev-mac001");
  assert.equal(forgetPeer.allowed, false);

  // Prompt rendering orders global(0) -> device:<self>(1) -> agent(2) -> channel(3) deterministically and hides peer device
  const now = 1_700_000_000_000;
  const memories = [
    { scope: "channel:ch-1", key: "c_key", value: "频道临时规则", source: "user", updatedAt: now + 40 },
    { scope: "agent:agent:dev-test", key: "a_key", value: "伙伴私有习惯", source: "user", updatedAt: now + 30 },
    { scope: "device:dev-mac001", key: "local_notary", value: "本机钥匙串位置", source: "user", updatedAt: now + 20 },
    { scope: "device:dev-win002", key: "win_only", value: "Windows 专属构建路径不应出现", source: "user", updatedAt: now + 50 },
    { scope: "global", key: "g_key", value: "全局通用偏好", source: "user", updatedAt: now + 10 },
  ];
  const prompt = buildUnifiedMemoryPrompt({
    agent,
    provider: codexProvider,
    channelId: "ch-1",
    trustScope: "owner",
    deviceId: "dev-mac001",
    memories,
    memoryUpdatesPath: "/tmp/m.json",
    stableOrder: true,
  }).join("\n");

  const idxGlobal = prompt.indexOf("[全局共享] g_key");
  const idxDevice = prompt.indexOf("[本机环境] local_notary");
  const idxAgent = prompt.indexOf("[伙伴私有] a_key");
  const idxChannel = prompt.indexOf("[当前频道] c_key");
  assert.ok(idxGlobal > 0 && idxDevice > idxGlobal && idxAgent > idxDevice && idxChannel > idxAgent, "expected global -> device -> agent -> channel order");
  assert.doesNotMatch(prompt, /win_only/);
  assert.match(prompt, /scope: "device"/);
});
