import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { detectContextResources, matchContextAgents } from "../../src/shared/agent-context-routing.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("supports single-partner workbench tasks, capability grants, and activity feed", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-paperclip-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const agents = engine.handle("agents_list", {});
  const primary = agents.find((a) => a.id === "agent:general");
  assert.ok(primary);
  assert.equal("roleTitle" in primary, false);
  assert.equal("reportsToAgentId" in primary, false);
  assert.equal("contextRules" in primary, false);

  const task = store.createBackgroundTask({
    requestId: "workbench-task-1",
    title: "实现规则路由单测",
    text: "为随境菜单补充资源路由单测",
    assigneeAgentId: primary.id,
  });
  assert.equal(task.assigneeAgentId, primary.id);

  // Capability grants toggle
  const granted = engine.handle("agent_set_extensions", {
    agentId: primary.id,
    extensionIds: ["keyline.diff", "keyline.local-files", "keyline.json-viewer"],
  });
  assert.deepEqual(granted.extensionIds, ["keyline.diff", "keyline.local-files", "keyline.json-viewer"]);

  // Activity feed & bundle
  const feed = engine.handle("activity_feed", { limit: 20 });
  assert.ok(feed.some((item) => item.kind === "task" && item.taskId === task.id));

  const bundle = engine.handle("channel_workspace_bundle", {});
  assert.ok(Array.isArray(bundle.allTasks) && bundle.allTasks.some((x) => x.id === task.id));
  assert.ok(Array.isArray(bundle.activity));
});

test("detects right-click context resources and routes them to the primary partner in v32", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-paperclip-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const agents = store.workspace.listAgents();

  // 1) TypeScript error / stack trace -> detects code & routes to primary partner
  const codeMatch = matchContextAgents(
    { selectedText: "TypeError: Cannot read properties of undefined (reading 'id')\n  at engine.ts:42" },
    agents,
  );
  assert.ok(codeMatch.detected.resources.includes("code"));
  assert.equal(codeMatch.matches[0]?.agent?.id, "agent:general");

  // 2) Video file -> detects .mp4 extension & routes to primary partner
  const videoMatch = matchContextAgents(
    { selectedFiles: [{ id: "f1", name: "demo-cut.mp4", type: "video/mp4" }] },
    agents,
  );
  assert.deepEqual(videoMatch.detected.fileExtensions, [".mp4"]);
  assert.equal(videoMatch.matches[0]?.agent?.id, "agent:general");

  // 3) Image screenshot -> detects image & routes to primary partner
  const imageMatch = matchContextAgents(
    { selectedImage: { id: "img1", name: "slide.png", type: "image/png" } },
    agents,
  );
  assert.ok(imageMatch.detected.resources.includes("image"));
  assert.equal(imageMatch.matches[0]?.agent?.id, "agent:general");

  // 4) Archived agents are excluded and empty snapshot detects zero resources
  const archivedOnly = matchContextAgents(
    { selectedFiles: [{ id: "f2", name: "clip.mov" }] },
    agents.map((a) => ({ ...a, archived: true })),
  );
  assert.equal(archivedOnly.matches.length, 0);
  assert.equal(detectContextResources({}).resources.length, 0);
});
