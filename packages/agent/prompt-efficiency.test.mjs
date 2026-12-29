import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildAutonomyProtocolLines, buildReplyPresentationTurnCue } from "./autonomy-protocol.ts";
import { AgentEngine } from "./engine.ts";
import { composeSystemInstructions, composeTurnPrompt } from "./runtime-adapter.ts";
import { AgentStore } from "./store.ts";
import { buildUnifiedMemoryPrompt } from "./unified-memory.ts";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "kl-prompt-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, engine, dir };
}

test("changing the skill mount or memory update file only changes the turn, never the session instructions", async t => {
  const { store, engine, dir } = setup(t);
  const agent = store.workspace.getSecretaryAgent();
  const build = async (run, id = "plugin:example:format") => {
    const taskDir = join(dir, run);
    const skillsDir = join(taskDir, "skills");
    const skills = [{ id, name: "Format", description: "Format text", instructions: "body",
      path: join(skillsDir, ".plugins", "plugin-folder", "format", "SKILL.md") }];
    const capabilities = await engine.buildBoundCapabilitiesPrompt(agent, skills, [
      { transport: "http", id: "remote", name: "Example", url: "https://example.invalid/?private-config" },
      { transport: "stdio", id: "local", command: "sample", args: ["private-config"] },
    ], skillsDir, "owner", { guides: [] });
    const turn = [];
    const memory = buildUnifiedMemoryPrompt({
      agent: { ...agent, mcpPolicy: { memoryWrite: true } }, channelId: "test",
      memories: [], trustScope: "owner", provider: { id: "rt:aider", kind: "cli_process", preset: "aider" },
      memoryUpdatesPath: join(taskDir, "memory-updates.json"), onTurnFile: hint => turn.push(hint),
    });
    const req = { taskDir, skillsDir, cwd: dir, prompt: "test",
      systemContext: [...capabilities, ...memory].join("\n"), turnContext: turn.join("\n") };
    return { system: composeSystemInstructions(req), turn: composeTurnPrompt(req), skillsDir };
  };
  const a = await build("first-mount"), b = await build("next-mount");
  assert.equal(a.system, b.system);
  assert.doesNotMatch(a.system, /first-mount|private-config/);
  assert.match(a.system, /plugin:example:format/);
  assert.ok(a.system.includes(join(".plugins", "plugin-folder", "format", "SKILL.md")));
  assert.match(a.system, /Example \(remote\)/);
  assert.match(a.system, /agent\.sqlite/);
  assert.ok(b.turn.includes(b.skillsDir));
  assert.ok(b.turn.includes(join(dir, "next-mount", "memory-updates.json")));
  assert.doesNotMatch(b.turn, /first-mount/);
  assert.notEqual(a.system, (await build("next-mount", "plugin:other:format")).system);
});

test("compact instructions retain approval, independent verification and audience boundaries", () => {
  const protocol = (mode, overrides) => buildAutonomyProtocolLines({
    mode, trustScope: "owner", canWriteMemory: true, canAskDirectDecision: true, ...overrides,
  }).join("\n\n");
  const owner = protocol("matter_owner");
  assert.ok(Buffer.byteLength(owner) < 6000);
  for (const marker of ["boss_ask_decision", "boss_request_secret", "ephemeral_secret", "boss_request_capability",
    "run_engine_subagent", "wakeup_watch_create", "memory_write", "splitMatter", "closeMatter", "waitMatter",
    "Markdown 表格", "Table", "vega-lite", "mermaid", "Timeline", "Callout", "DiffView", "triage",
    "KeyValue 仅用于少量状态", "仅折叠次要明细", "Collapsible", "prefill", "不发推进卡"]) assert.ok(owner.includes(marker), marker);
  assert.doesNotMatch(owner, /\{"type":"KeyValue"|超过 4 行的细节用 Collapsible/);
  const resumedCue = buildReplyPresentationTurnCue({ isResumedDesktopTurn: true }) ?? "";
  assert.match(resumedCue, /按内容选表格\/图表\/组件.*仅折叠次要明细/);
  assert.doesNotMatch(resumedCue, /状态用 KeyValue 列表/);
  const followupCue = buildReplyPresentationTurnCue({ isMatterFollowup: true }) ?? "";
  assert.match(followupCue, /按内容选表格\/图表\/组件.*仅折叠次要明细/);
  const skillPath = join(dirname(fileURLToPath(import.meta.url)), "skills", "keyline-ui-cards", "SKILL.md");
  const uiCardsSkill = readFileSync(skillPath, "utf8");
  for (const marker of ["原生 Markdown 表格", '"type": "Table"', '"type": "Timeline"', '"type": "Callout"', '"type": "DiffView"', '"emphasis": "metric"', '"type":"triage"', "splitMatter"]) {
    assert.ok(uiCardsSkill.includes(marker), `keyline-ui-cards missing ${marker}`);
  }
  assert.doesNotMatch(uiCardsSkill, /状态用全宽列表，按模块分段分别展示/);
  const chat = protocol("foreground_chat", { privateChatTaskRouting: true });
  assert.doesNotMatch(chat, /wakeup_watch_create|team_handoff|memory_write/);
  assert.match(chat, /只读/);
  const group = protocol("foreground_chat", { isExternalChannel: true, trustScope: "trusted_external" });
  assert.doesNotMatch(group, /boss_request|memory_write|KeyValue|Table|Timeline|splitMatter/);
  assert.match(group, /不得泄露/);
});

test("real engine routes only fresh greetings to the small catalog and keeps referenced messages and attachments", async t => {
  const { store, engine } = setup(t);
  const provider = store.workspace.upsertProvider({
    id: "rt:test", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const org = store.workspace.upsertOrganization({ name: "示例空间" });
  const agent = store.workspace.upsertAgent({ name: "伙伴", orgId: org.id, runtimeProviderId: provider.id });
  const direct = store.workspace.ensureAgentDirectChannel(agent);
  const group = engine.handle("channel_create", { kind: "team", title: "讨论", primaryAgentId: agent.id });
  const grants = [];
  const calls = [];
  engine.mcp.issueToken = async grant => { grants.push(grant); };
  engine.adapterFor = () => ({
    async run(launch, emit) {
      calls.push(launch);
      emit({ type: "session_bound", externalSessionId: "mock-" + calls.length });
      emit({ type: "completed", finalText: "收到" });
    },
  });
  const send = async (channel, extra = {}) => {
    const { runId } = engine.handle("send", { requestId: "test-" + calls.length, channelId: channel.id, text: "你好", ...extra });
    for (let i = 0; i < 300 && engine.foregroundRuns.size; i++) await delay(20);
    const run = engine.handle("snapshot", { channelId: channel.id }).runs.find(entry => entry.id === runId);
    assert.equal(run?.status, "completed", run?.error);
    return grants.find(g => g.runId === runId).hotContext;
  };
  assert.equal((await send(direct)).standaloneGreeting, true);
  assert.match(calls[0].systemContext, /伙伴私聊/);
  assert.match(calls[0].systemContext, /matter_create/);
  assert.doesNotMatch(calls[0].systemContext, /memory_write\(\{|wakeup_watch_create/);
  assert.ok(!(await send(direct)).standaloneGreeting);
  assert.equal(calls[1].resumeSessionId, "mock-1");
  engine.pendingExternalMeta.set(group.id, {
    trustScope: "trusted_external", inboundMessageId: "in-1", supportsThreads: true, inboundInThread: true,
    externalLink: { platform: "feishu", sourceKind: "group", externalTitle: "讨论", channelId: group.id },
    referencedContextMessages: [{ role: "parent", externalMessageId: "ref", text: "核对明细", downloadedAttachmentNames: ["表格.csv"] }],
  });
  assert.ok(!(await send(group)).standaloneGreeting);
  const turn = calls.at(-1).turnContext;
  for (const marker of ["核对明细", "表格.csv", "reply_in_thread", "external_group_set_reply_mode", "安全边界"]) {
    assert.ok(turn.includes(marker), marker);
  }
});
