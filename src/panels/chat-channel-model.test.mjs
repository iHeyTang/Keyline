import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readDeskCss } from "./read-desk-css.mjs";
import test from "node:test";
import {
  findCanonicalDirectChannel,
  isExpertDirectSelected,
  isExternalChannel,
  isExternalChannelSelected,
  isPartnerExternalListExpanded,
  isPrimaryDirectChannel,
  isTopicChannel,
  isTopicSelected,
  resolveActiveDirectChannel,
  selectExternalChannels,
  selectTopicChannels,
} from "./chat-channel-model.ts";

function makeAgent(id, name, slug) {
  return {
    id,
    name,
    slug,
    description: `${name}简介`,
    systemPrompt: "",
    runtimeProviderId: "rt:codex",
    workspacePolicy: "isolated_dir",
    memoryMode: "read_global_write_private",
    skillIds: [],
    extensionIds: ["*"],
    mcpPolicy: { mode: "none", allowedServerIds: [] },
    isBuiltin: true,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeChannel(overrides) {
  return {
    id: "channel:test",
    kind: "direct",
    title: "测试频道",
    description: "",
    guardrails: { maxReviewRounds: 2 },
    pinned: false,
    archived: false,
    lastActivityAt: 100,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

const agents = [
  makeAgent("agent:general", "通用助手", "general"),
  makeAgent("agent:coordinator", "项目总控", "coordinator"),
  makeAgent("agent:coder", "研发工程师", "coder"),
];
const agentsById = new Map(agents.map((a) => [a.id, a]));

const sampleChannels = [
  makeChannel({ id: "channel:secretary", kind: "direct", title: "日常交代", primaryAgentId: "agent:coordinator", pinned: true, lastActivityAt: 200 }),
  makeChannel({ id: "channel:general", kind: "direct", title: "通用助手", primaryAgentId: "agent:general", lastActivityAt: 150 }),
  makeChannel({ id: "channel:team-1", kind: "team", title: "新品发布冲刺", primaryAgentId: "agent:coordinator", lastActivityAt: 400 }),
  makeChannel({ id: "channel:sec:1442", kind: "direct", title: "新对话 · 14:42", primaryAgentId: "agent:coordinator", lastActivityAt: 300 }),
  makeChannel({ id: "channel:topic:coder1", kind: "direct", title: "新对话 · 14:50", primaryAgentId: "agent:coder", lastActivityAt: 320 }),
  makeChannel({ id: "channel:direct-coder", kind: "direct", title: "研发工程师", primaryAgentId: "agent:coder", lastActivityAt: 120 }),
];

test("topic list strictly excludes legacy group chats and all 1:1 primary direct channels", () => {
  const topics = selectTopicChannels(sampleChannels, agentsById, "");
  assert.deepEqual(
    topics.map((c) => c.id),
    ["channel:topic:coder1", "channel:sec:1442"],
  );
  assert.equal(topics.some((c) => c.kind === "team"), false);
  assert.equal(topics.some((c) => c.id === "channel:secretary"), false);
  assert.equal(topics.some((c) => c.id === "channel:general"), false);
  assert.equal(topics.some((c) => c.id === "channel:direct-coder"), false);
});

test("legacy team channel automatically falls back to a clean 1:1 direct channel", () => {
  const resolved = resolveActiveDirectChannel(sampleChannels, "channel:team-1", agents);
  assert.equal(resolved?.kind, "direct");
  assert.equal(resolved?.id, "channel:general");
});

test("selecting a topic never highlights the underlying agent in experts list", () => {
  const topic = sampleChannels.find((c) => c.id === "channel:sec:1442");
  assert.equal(isTopicChannel(topic), true);
  assert.equal(isPrimaryDirectChannel(topic), false);
  assert.equal(isTopicSelected(topic, "channel:sec:1442"), true);
  assert.equal(isExpertDirectSelected(topic, "agent:coordinator"), false);
  assert.equal(isExpertDirectSelected(topic, "agent:general"), false);
});

test("clicking 通用助手 or 项目总控 highlights only that expert and never jumps to topics", () => {
  const general = findCanonicalDirectChannel(sampleChannels, "agent:general");
  assert.equal(general?.id, "channel:general");
  assert.equal(isExpertDirectSelected(general, "agent:general"), true);
  assert.equal(isExpertDirectSelected(general, "agent:coordinator"), false);

  const topics = selectTopicChannels(sampleChannels, agentsById, "");
  assert.equal(topics.some((c) => c.id === general.id), false);

  const coord = findCanonicalDirectChannel(sampleChannels, "agent:coordinator");
  assert.equal(coord?.id, "channel:secretary");
  assert.equal(isExpertDirectSelected(coord, "agent:coordinator"), true);
  assert.equal(isTopicSelected(coord, "channel:sec:1442"), false);
});

test("findCanonicalDirectChannel never hijacks a newer topic thread", () => {
  const coderDirect = findCanonicalDirectChannel(sampleChannels, "agent:coder");
  assert.equal(coderDirect?.id, "channel:direct-coder");
  assert.equal(isTopicChannel(coderDirect), false);
});

test("strict global single-selection invariant holds for every 1:1 direct and topic channel", () => {
  const topics = selectTopicChannels(sampleChannels, agentsById, "");
  const directChannels = sampleChannels.filter((c) => c.kind === "direct");
  for (const ch of directChannels) {
    const selectedTopics = topics.filter((item) => isTopicSelected(ch, item.id)).length;
    const selectedExperts = agents.filter((ag) => isExpertDirectSelected(ch, ag.id)).length;
    assert.equal(selectedTopics + selectedExperts, 1, `Expected exactly 1 selection for ${ch.id}, got topics=${selectedTopics}, experts=${selectedExperts}`);
  }
});

test("external Feishu DM and group channels appear in selectExternalChannels and NEVER hijack partner's local direct chat", () => {
  const feishuDm = makeChannel({
    id: "ext:feishu:dm1234567890ab",
    kind: "direct",
    title: "[飞书] 我的单聊",
    primaryAgentId: "agent:coder",
    lastActivityAt: 9999,
  });
  const feishuGroup = makeChannel({
    id: "ext:feishu:grp1234567890a",
    kind: "direct",
    title: "[飞书] 研发核心群",
    primaryAgentId: "agent:coder",
    lastActivityAt: 10000,
  });
  const all = [...sampleChannels, feishuDm, feishuGroup];

  assert.equal(isExternalChannel(feishuDm), true);
  assert.equal(isExternalChannel(feishuGroup), true);
  assert.equal(isPrimaryDirectChannel(feishuDm), false);
  assert.equal(isPrimaryDirectChannel(feishuGroup), false);

  // Even though Feishu chats have much newer lastActivityAt, partner's canonical local direct chat is preserved!
  const canonical = findCanonicalDirectChannel(all, "agent:coder");
  assert.equal(canonical?.id, "channel:direct-coder");

  // External chats are cleanly surfaced by selectExternalChannels (newest first), not mixed into local topic channels.
  const exts = selectExternalChannels(all, agentsById, "");
  assert.deepEqual(exts.map((c) => c.id), [feishuGroup.id, feishuDm.id]);
  assert.equal(selectTopicChannels(all, agentsById, "").some((c) => c.id.startsWith("ext:")), false);

  // Selecting an external group does not highlight the local partner row as active.
  assert.equal(isExternalChannelSelected(feishuGroup, feishuGroup.id), true);
  assert.equal(isExpertDirectSelected(feishuGroup, "agent:coder"), false);
});

test("partner external group/DM lists default to collapsed and respond cleanly to toggle, selection, and search", () => {
  // Collapsed by default regardless of small count (1, 3, 5)
  for (const extCount of [1, 3, 5, 8]) {
    assert.equal(
      isPartnerExternalListExpanded({
        extCount,
        hasSelectedExt: false,
        hasSearchQuery: false,
        userExpanded: undefined,
      }),
      false,
    );
  }

  // Never expands when there are zero external chats
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 0,
      hasSelectedExt: true,
      hasSearchQuery: true,
      userExpanded: true,
    }),
    false,
  );

  // Explicit user toggle opens and closes
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 3,
      hasSelectedExt: false,
      hasSearchQuery: false,
      userExpanded: true,
    }),
    true,
  );
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 3,
      hasSelectedExt: true,
      hasSearchQuery: false,
      userExpanded: false,
    }),
    false,
  );

  // Active external chat expands unless user explicitly collapsed it
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 3,
      hasSelectedExt: true,
      hasSearchQuery: false,
      userExpanded: undefined,
    }),
    true,
  );

  // Active search query expands matching external chats
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 2,
      hasSelectedExt: false,
      hasSearchQuery: true,
      userExpanded: false,
    }),
    true,
  );
});

test("partner sidebar external toggle renders as a consistent capsule with count and chevron", () => {
  const workspaceSource = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(
    workspaceSource,
    /className="pp-partner-ext-toggle"[\s\S]*?<span className="pp-partner-ext-count">\{agentExts\.length\}<\/span>/,
  );
  assert.doesNotMatch(
    workspaceSource,
    /\{!isExtExpanded && \(\s*<span className="pp-partner-ext-count">/,
  );

  const deskCss = readDeskCss(join(import.meta.dirname, "paperclip-desk.css"));
  assert.match(
    deskCss,
    /\.pp-partner-ext-toggle\s*\{[^}]*border:\s*1px solid var\(--pp-ext-toggle-border\);[^}]*border-radius:\s*999px;/,
  );
  // Top header capsule lives inside .pp-shell-title-group (which sets pointer-events: none for window dragging)
  // so interactive controls and .pp-ext-switcher MUST re-enable pointer-events: auto to be clickable.
  assert.match(
    deskCss,
    /\.pp-shell-title-group\s+:is\([^)]*\.pp-ext-switcher[^)]*\)\s*\{[^}]*pointer-events:\s*auto;/,
  );
  assert.match(
    deskCss,
    /\.pp-ext-switcher\s*\{[^}]*pointer-events:\s*auto;/,
  );
  assert.match(
    deskCss,
    /\.pp-ext-switcher-menu\s*\{[^}]*pointer-events:\s*auto;/,
  );
});
