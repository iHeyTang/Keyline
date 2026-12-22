import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchNavigation, defaultTaskSidebar, navigateWorkbench } from "./workbench-navigation.ts";

const view = { toolId: "ga", toolTitle: "GA", viewKey: "ga:1", initialInput: { period: "week" } };
const handoff = { toolId: view.toolId, returnOrgId: "org", returnScope: "task:a", initialInput: view.initialInput };
const show = (state, next = view) => navigateWorkbench(state, { type: "view", view: next });
const select = (state, matterId, expected = state.view) =>
  navigateWorkbench(state, { type: "task", view: expected, matterId });

test("visiting a task makes it recent but opening Tools independently does not choose a conversation", () => {
  const state = show(navigateWorkbench(createWorkbenchNavigation("org"), { type: "visit", matterId: "a" }));
  assert.equal(state.recentMatterId, "a");
  assert.equal(state.toolMatterIds.size, 0);
  const linked = select(state, "b");
  assert.equal(linked.toolMatterIds.get("ga"), "b");
  assert.equal(linked.recentMatterId, "a");
  const other = show(linked, { toolId: "shop", viewKey: "shop:0", toolTitle: "Shop" });
  assert.equal(other.toolMatterIds.get("shop"), undefined);
  const returned = show(select(other, "c"));
  assert.equal(returned.toolMatterIds.get("ga"), "b");
  assert.equal(select(returned, null).toolMatterIds.has("ga"), false);
  assert.equal(returned.toolMatterIds.get("shop"), "c");
});

test("explicit promotion overrides the previous conversation and preserves the task's own panel", () => {
  const linked = select(show(createWorkbenchNavigation("org")), "b");
  const state = navigateWorkbench(linked, {
    type: "sidebar", matterId: "a", patch: { open: true, extensionId: "tools", tool: handoff },
  });
  const promoted = navigateWorkbench(state, { type: "promoteTool", toolId: "ga", matterId: "a" });
  assert.equal(promoted.toolMatterIds.get("ga"), "a");
  const switched = navigateWorkbench(promoted, { type: "sidebar", matterId: "b", patch: { open: true } });
  assert.deepEqual(switched.taskSidebars.get("b"), { ...defaultTaskSidebar, open: true });
  assert.deepEqual(switched.taskSidebars.get("a"), { open: true, extensionId: "tools", tool: handoff });
  assert.equal(navigateWorkbench(switched, { type: "sidebar", matterId: "b", patch: { tool: handoff } }), switched);
  assert.equal(navigateWorkbench(switched, {
    type: "sidebar", matterId: "a", patch: { tool: { ...handoff, returnOrgId: "other" } },
  }), switched);
  const reset = navigateWorkbench(switched, { type: "workspace", orgId: "other" });
  assert.deepEqual(reset, createWorkbenchNavigation("other"));
});

test("a late creation cannot replace a newer choice, a partner, a new draft or the same view reopened later", () => {
  const current = show(createWorkbenchNavigation("org"));
  assert.equal(show(current, { ...view }), current);
  for (const next of [
    select(current, "b"),
    navigateWorkbench(current, { type: "partner", view: current.view, agentId: "abc" }),
    select(current, null),
    show(current, { ...view, viewKey: "ga:2" }),
    show(show(current, null), { ...view }),
    show(navigateWorkbench(current, { type: "workspace", orgId: "other" }), { ...view }),
  ]) {
    assert.equal(select(next, "late", current.view), next);
  }
  assert.equal(select(current, "created").toolMatterIds.get("ga"), "created");
});

test("tasks and direct partners have independent back navigation per tool and workspace", () => {
  const task = select(show(createWorkbenchNavigation("org")), "a");
  const partner = navigateWorkbench(task, { type: "partner", view: task.view, agentId: "mobile" });
  assert.equal(partner.toolMatterIds.get("ga"), "a");
  const back = select(partner, null);
  assert.equal(back.toolPartnerIds.get("ga"), "mobile");
  const second = show(back, { toolId: "issues", viewKey: "issues:2", toolTitle: "Issues" });
  assert.equal(second.toolPartnerIds.get("issues"), undefined);
  assert.equal(navigateWorkbench(second, { type: "partner", view: partner.view, agentId: "stale" }), second);
  const again = show(second);
  const list = navigateWorkbench(again, { type: "partner", view: again.view, agentId: null });
  assert.equal(list.toolPartnerIds.has("ga"), false);
  assert.equal(navigateWorkbench(again, { type: "workspace", orgId: "other" }).toolPartnerIds.size, 0);
});
