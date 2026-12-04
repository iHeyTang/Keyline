import assert from "node:assert/strict";
import test from "node:test";
import {
  findCanonicalDirectChannel,
  isExpertDirectSelected,
  isPrimaryDirectChannel,
  isTopicChannel,
  isTopicOrTeamSelected,
  selectTopicAndTeamChannels,
} from "./chat-channel-model.ts";

function makeAgent(id, name, slug) {
  return {
    id,
    name,
    slug,
    description: `${name}简介`,
    systemPrompt: "",
    runtimeProviderId: "builtin-api",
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
  makeChannel({ id: "channel:team-1", kind: "team", title: "新品发布冲刺", primaryAgentId: "agent:coordinator", lastActivityAt: 180 }),
  makeChannel({ id: "channel:sec:1442", kind: "direct", title: "新对话 · 14:42", primaryAgentId: "agent:coordinator", lastActivityAt: 300 }),
  makeChannel({ id: "channel:topic:coder1", kind: "direct", title: "新对话 · 14:50", primaryAgentId: "agent:coder", lastActivityAt: 320 }),
  makeChannel({ id: "channel:direct-coder", kind: "direct", title: "研发工程师", primaryAgentId: "agent:coder", lastActivityAt: 120 }),
];

test("topic and team section strictly excludes all 1:1 primary direct channels", () => {
  const topList = selectTopicAndTeamChannels(sampleChannels, agentsById, "");
  assert.deepEqual(
    topList.map((c) => c.id),
    ["channel:team-1", "channel:topic:coder1", "channel:sec:1442"],
  );
  assert.equal(topList.some((c) => c.id === "channel:secretary"), false);
  assert.equal(topList.some((c) => c.id === "channel:general"), false);
  assert.equal(topList.some((c) => c.id === "channel:direct-coder"), false);
});

test("selecting a topic never highlights the underlying agent in experts list", () => {
  const topic = sampleChannels.find((c) => c.id === "channel:sec:1442");
  assert.equal(isTopicChannel(topic), true);
  assert.equal(isPrimaryDirectChannel(topic), false);
  assert.equal(isTopicOrTeamSelected(topic, "channel:sec:1442"), true);
  assert.equal(isExpertDirectSelected(topic, "agent:coordinator"), false);
  assert.equal(isExpertDirectSelected(topic, "agent:general"), false);
});

test("clicking 通用助手 or 项目总控 highlights only that expert and never jumps to topics", () => {
  const general = findCanonicalDirectChannel(sampleChannels, "agent:general");
  assert.equal(general?.id, "channel:general");
  assert.equal(isExpertDirectSelected(general, "agent:general"), true);
  assert.equal(isExpertDirectSelected(general, "agent:coordinator"), false);

  const topList = selectTopicAndTeamChannels(sampleChannels, agentsById, "");
  assert.equal(topList.some((c) => c.id === general.id), false);

  const coord = findCanonicalDirectChannel(sampleChannels, "agent:coordinator");
  assert.equal(coord?.id, "channel:secretary");
  assert.equal(isExpertDirectSelected(coord, "agent:coordinator"), true);
  assert.equal(isTopicOrTeamSelected(coord, "channel:sec:1442"), false);
});

test("findCanonicalDirectChannel never hijacks a newer topic thread", () => {
  const coderDirect = findCanonicalDirectChannel(sampleChannels, "agent:coder");
  assert.equal(coderDirect?.id, "channel:direct-coder");
  assert.equal(isTopicChannel(coderDirect), false);
});

test("strict global single-selection invariant holds for every channel", () => {
  const topList = selectTopicAndTeamChannels(sampleChannels, agentsById, "");
  for (const ch of sampleChannels) {
    const selectedTop = topList.filter((item) => isTopicOrTeamSelected(ch, item.id)).length;
    const selectedExperts = agents.filter((ag) => isExpertDirectSelected(ch, ag.id)).length;
    assert.equal(selectedTop + selectedExperts, 1, `Expected exactly 1 selection for ${ch.id}, got top=${selectedTop}, experts=${selectedExperts}`);
  }
});
