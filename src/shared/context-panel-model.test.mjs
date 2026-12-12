import assert from "node:assert/strict";
import test from "node:test";
import { partitionContextPartners } from "./context-panel-model.ts";

test("partitionContextPartners honors resolvedDefaultAgentId, falls back to secretary/first, and excludes archived agents", () => {
  const agents = [
    { id: "a1", name: "幕僚长", isSecretary: true, archived: false },
    { id: "a2", name: "动效导演", isSecretary: false, archived: false },
    { id: "a3", name: "开发工程师", isSecretary: false, archived: false },
    { id: "a4", name: "已归档", isSecretary: false, archived: true },
  ];

  // Explicit default from Settings wins.
  const explicit = partitionContextPartners(agents, "a2");
  assert.equal(explicit.defaultAgent?.id, "a2");
  assert.deepEqual(explicit.otherAgents.map((a) => a.id), ["a1", "a3"]);

  // Falls back to secretary when no explicit default is provided.
  const fallbackSec = partitionContextPartners(agents, null);
  assert.equal(fallbackSec.defaultAgent?.id, "a1");
  assert.deepEqual(fallbackSec.otherAgents.map((a) => a.id), ["a2", "a3"]);

  // Falls back to first active agent if secretary is archived or absent.
  const noSec = partitionContextPartners(
    [
      { id: "a2", name: "动效导演", isSecretary: false, archived: false },
      { id: "a3", name: "开发工程师", isSecretary: false, archived: false },
    ],
    "missing-id",
  );
  assert.equal(noSec.defaultAgent?.id, "a2");
  assert.deepEqual(noSec.otherAgents.map((a) => a.id), ["a3"]);

  // Empty when no active agents exist.
  const empty = partitionContextPartners([{ id: "a4", name: "已归档", archived: true }], "a4");
  assert.equal(empty.defaultAgent, null);
  assert.deepEqual(empty.otherAgents, []);
});
