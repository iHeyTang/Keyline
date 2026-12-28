import test from "node:test";
import assert from "node:assert/strict";
import { canTransferPanel } from "../a2ui/workbench-transfer.ts";

const task = {
  placement: "task", toolId: "daily", version: "1", returnOrgId: "team",
  returnScope: "task:analysis", uiKind: "webview", pluginSlug: "ga", pluginToolSlug: "report",
};
const main = { ...task, placement: "tool", transferId: 1 };

test("either workbench can be the original view, but the destination needs a handoff", () => {
  assert.equal(canTransferPanel(task, main, 1), true);
  assert.equal(canTransferPanel(task, main, null), false);
  assert.equal(canTransferPanel(task, main, 2), false);
  assert.equal(canTransferPanel({ ...task, form: {} }, { ...main, form: {} }, 1), true);
  assert.equal(canTransferPanel(task, { ...main, form: {} }, 1), false);
  assert.equal(canTransferPanel({ ...main, transferId: undefined }, { ...task, transferId: 2 }, 2), true);
  assert.equal(canTransferPanel(main, task, 1), false);
  assert.equal(canTransferPanel(main, { ...main, transferId: 3 }, 3), false);
  assert.equal(canTransferPanel(task, { ...task, transferId: 4 }, 4), false);
});

test("never transfer a mounted tool across workspaces, tools, versions or input changes", () => {
  for (const change of [
    { returnOrgId: "other" }, { toolId: "weekly" }, { version: "2" }, { uiKind: "a2ui" },
    { pluginSlug: "other" }, { pluginToolSlug: "chart" }, { initialInput: { date: "today" } },
  ]) assert.equal(canTransferPanel(task, { ...main, ...change }, 1), false);
  assert.equal(canTransferPanel({ ...task, returnOrgId: undefined }, { ...main, returnOrgId: undefined }), false);
  assert.equal(canTransferPanel(
    { ...task, uiKind: "a2ui", initialInput: { date: "today" } },
    { ...main, uiKind: "a2ui", initialInput: { date: "today" } }, 1,
  ), true);
});
