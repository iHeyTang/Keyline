import assert from "node:assert/strict";
import test from "node:test";
import { applyPlaybookVariables } from "../../packages/agent/composer-commands.ts";
import { matchProjectFromDesktopContext } from "./capability-scope.ts";
import { backgroundTaskMaterials, buildBackgroundTaskPayload } from "./context-panel-model.ts";
import { completedQuickPeek, launcherShortcutMode, resolveTaskDestination, taskDispatchRequest, unfilledShortcutFields } from "./task-dispatch.ts";

const orgId = "org";
const projects = [
  { orgId, id: "store", name: "甲店", defaultCwd: "/synthetic/甲店", defaultAgentId: "sales" },
  { orgId, id: "office", name: "总部", defaultAgentId: "buyer" },
  { orgId, id: "old", name: "旧项目", archived: true },
  { orgId: "other", id: "foreign", name: "异地" },
];
const agents = ["sales", "buyer", "editor"].map(id => ({ orgId, id, name: id }));
const defaults = { orgId, projects, agents, selection: {}, matchedProjectId: "store" };
const input = { orgId, title: "核对", text: "只看数量", attachments: [{ id: "a" }] };

test("Only a real quick answer or its streamed text can be handed off", () => {
  const empty = completedQuickPeek("  ", { status: "running", output: "" });
  assert.equal(empty.status, "error");
  assert.equal(completedQuickPeek(undefined, empty).status, "error");
  assert.deepEqual(completedQuickPeek("", { status: "streaming", output: "两张发票" }), { status: "done", output: "两张发票" });
  assert.deepEqual(completedQuickPeek("最终结果", empty), { status: "done", output: "最终结果" });
});

test("A saved mode is a default, and a tab the user selected always controls execution", () => {
  const chat = { defaultMode: "chat" };
  const task = { defaultMode: "task" };
  assert.equal(launcherShortcutMode("task", chat, {}, false), "chat");
  assert.equal(launcherShortcutMode("task", chat, { taskId: "one" }, false), "task");
  assert.equal(launcherShortcutMode("task", chat, {}, true), "task");
  assert.equal(launcherShortcutMode("chat", task, { taskId: "one" }, true), "chat");
  assert.equal(launcherShortcutMode("peek", task, {}, true), "peek");
});

test("The launcher cannot dispatch a shortcut with a missing, blank or inherited value", () => {
  const fields = ["货品", "单据"];
  assert.deepEqual(unfilledShortcutFields(fields, { 货品: "毛巾" }), ["单据"]);
  assert.deepEqual(unfilledShortcutFields(fields, { 货品: " ", 单据: "清单" }), ["货品"]);
  assert.deepEqual(unfilledShortcutFields(["constructor"], {}), ["constructor"]);
  assert.deepEqual(unfilledShortcutFields(fields, { 货品: "毛巾", 单据: "清单" }), []);
});

test("Restoring automatic routing returns the recipient to the existing owner or the project default", () => {
  const matter = { task: { orgId, id: "first", projectId: "store" }, ownerAgentId: "buyer", disposition: "needs_action" };
  const selected = { ...defaults, matters: [matter], selection: { taskId: "first" } };
  const custom = resolveTaskDestination({ ...selected, selectedAgentId: "editor" });
  const restored = resolveTaskDestination(selected);
  assert.equal(custom.agent.id, "editor");
  assert.equal(restored.agent.id, "buyer");
  assert.equal(taskDispatchRequest(custom, input).args.assigneeAgentId, "editor");
  assert.equal(taskDispatchRequest(restored, input).args.assigneeAgentId, undefined);
  assert.equal(resolveTaskDestination(defaults).agent.id, "sales");
});

test("A Finder dispatch carries its matched project, owner and exactly the checked materials", () => {
  const snapshot = {
    contextId: "context", appId: "com.apple.finder", selectedImage: { id: "icon" },
    selectedFolders: [{ name: "投标", path: "/synthetic/甲店/投标", id: "folder" }],
    selectedFiles: [{ id: "a", name: "清单.xlsx" }, { id: "b", name: "预算.xlsx" }],
    selectedText: "内部标注",
  };
  assert.deepEqual(backgroundTaskMaterials(snapshot).map(m => m.key), ["file:a", "file:b", "folder:folder", "text"]);
  const match = matchProjectFromDesktopContext({ selectedFolderPaths: [snapshot.selectedFolders[0].path] }, projects);
  const route = resolveTaskDestination({ ...defaults, matchedProjectId: match.project.id });
  const payload = buildBackgroundTaskPayload({
    snapshot, instruction: "核对清单", projectId: route.projectId, ownerAgentId: route.agent.id,
    excluded: ["file:b", "text"],
  });
  assert.equal(payload.projectId, "store");
  assert.equal(payload.ownerAgentId, "sales");
  assert.match(payload.text, /甲店\/投标/);
  assert.doesNotMatch(payload.text, /内部标注/);
  assert.deepEqual(payload.attachments, [{ id: "a", contextId: "context" }]);
  const textOnly = buildBackgroundTaskPayload({
    snapshot, instruction: "只看文字", projectId: "", excluded: ["file:a", "file:b", "folder:folder"],
  });
  assert.equal(textOnly.projectId, undefined);
  assert.deepEqual(textOnly.attachments, []);
  assert.doesNotMatch(textOnly.text, /甲店/);
  assert.match(textOnly.text, /内部标注/);
});

test("Oversized selections must be narrowed instead of silently losing an attachment", () => {
  const snapshot = {
    contextId: "ctx", selectedImage: { id: "img" },
    selectedFiles: Array.from({ length: 6 }, (_, i) => ({ id: "f" + i, name: i + ".pdf" })),
  };
  assert.equal(buildBackgroundTaskPayload({ snapshot, instruction: "核对" }), null);
  const payload = buildBackgroundTaskPayload({ snapshot, instruction: "核对", excluded: ["image"] });
  assert.deepEqual(payload.attachments.map(a => a.id), snapshot.selectedFiles.map(f => f.id));
});

test("Direct and variable-filled task shortcuts share project, assigned partner and attachment rules", () => {
  const shortcut = { projectId: "office", promptTemplate: "核对{{文件}}" };
  const route = resolveTaskDestination({ ...defaults, shortcut });
  for (const text of [
    applyPlaybookVariables(shortcut.promptTemplate, {}, "目录"),
    applyPlaybookVariables(shortcut.promptTemplate, { 文件: "目录" }),
  ]) {
    const rpc = taskDispatchRequest(route, { ...input, text });
    assert.equal(rpc.method, "matter_create");
    assert.equal(rpc.args.text, "核对目录");
    assert.equal(rpc.args.projectId, "office");
    assert.equal(rpc.args.ownerAgentId, "buyer");
    assert.deepEqual(rpc.args.attachments, input.attachments);
  }
  assert.equal(resolveTaskDestination({ ...defaults, shortcut: { ...shortcut, agentId: "editor" } }).agent.id, "editor");
  assert.equal(resolveTaskDestination({ ...defaults, shortcut: { ...shortcut, agentId: "editor" }, selectedAgentId: "sales" }).agent.id, "sales");
  const unassigned = resolveTaskDestination({ ...defaults, selection: { projectId: "" } });
  assert.equal(taskDispatchRequest(unassigned, input).args.projectId, undefined);
  assert.equal(taskDispatchRequest(unassigned, input).args.ownerAgentId, undefined);
});

test("Continue only an explicitly selected live task in this project. Never convert a stale target to a new task", () => {
  const matter = { task: { orgId, id: "one", projectId: "store" }, ownerAgentId: "sales", disposition: "needs_action" };
  const matters = [
    matter,
    { ...matter, task: { ...matter.task, id: "two", projectId: "office" } },
    { ...matter, task: { ...matter.task, id: "foreign", orgId: "other" } },
    { ...matter, task: { ...matter.task, id: "closed" }, disposition: "closed" },
  ];
  const route = resolveTaskDestination({ ...defaults, matters });
  assert.deepEqual(route.matters.map(m => m.task.id), ["one"]);
  assert.deepEqual(route.projects.map(p => p.id), ["store", "office"]);
  assert.equal(taskDispatchRequest(route, input).method, "matter_create");
  const next = resolveTaskDestination({
    ...defaults, matters, selection: { projectId: "store", taskId: "one" }, selectedAgentId: "editor",
  });
  assert.deepEqual(taskDispatchRequest(next, input), {
    method: "matter_instruct",
    args: { taskId: "one", instruction: input.text, attachments: input.attachments, deliveryMode: "queue", assigneeAgentId: "editor" },
  });
  for (const overrides of [
    { selection: { taskId: "two" } }, { selection: { taskId: "foreign" } }, { selection: { taskId: "closed" } },
    { selection: { projectId: "old" } }, { selection: { projectId: "foreign" } }, { selectedAgentId: "missing" },
    { selection: { projectId: "office" }, shortcut: { projectId: "store" } },
  ]) {
    const stale = resolveTaskDestination({ ...defaults, matters, ...overrides });
    assert.throws(() => taskDispatchRequest(stale, input));
  }
});
