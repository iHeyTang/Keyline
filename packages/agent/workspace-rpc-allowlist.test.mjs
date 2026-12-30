import assert from "node:assert/strict";
import test from "node:test";
import { bundledConnectorRpc } from "./connectors/plugins/bundled-legacy.ts";
import { replacePluginExtension } from "./plugins/plugin-extensions.ts";
import { remoteWorkspaceArgs, remoteWorkspaceUpdate } from "./remote-workspace.ts";
import { isCallerRoleAllowedForWorkspaceRpc, isValidWorkspaceRpcMethodName } from "./rpc-acl.ts";
import { inspectWorkspaceRpcContract } from "./workspace-rpc-contract-fixture.mjs";

test("Decoupled Rust workspace RPC transport and L2 ACL cover all frontend calls and critical methods", () => {
  const { engineTs, engineSet, frontendCalls } = inspectWorkspaceRpcContract();

  assert.match(engineTs, /const extension = bundledConnectorRpc\(method\)/);
  assert.match(engineTs, /return extension\.call\(args\)/);
  assert.match(engineTs, /listBackgroundRuntimeExtensions/);
  assert.match(engineTs, /assertCallerRoleAllowedForWorkspaceRpc\(/);

  const invalidForWorkspace = [...frontendCalls.entries()]
    .filter(([method]) => !isValidWorkspaceRpcMethodName(method) || !isCallerRoleAllowedForWorkspaceRpc("workspace", method))
    .map(([method, files]) => `${method} (${[...files].sort().join(", ")})`)
    .sort();
  assert.deepEqual(
    invalidForWorkspace,
    [],
    `Frontend calls agent_workspace_rpc methods rejected by L2 workspace ACL:\n  ${invalidForWorkspace.join("\n  ")}`,
  );

  for (const required of [
    "matter_navigation",
    "project_bootstrap_task",
    "projects_reorder",
    "project_wiki_tree",
    "project_wiki_read",
    "project_wiki_write",
    "project_wiki_save_file",
    "project_wiki_mkdir",
    "project_wiki_rename",
    "project_wiki_delete",
    "project_wiki_promote_doc",
    "project_wiki_set_protection",
    "matter_independent_verify",
    "matter_review_action",
    "workspace_review_settings_get",
    "workspace_review_settings_set",
    "workspace_migrate_legacy_chats",
    "memory_undo_learning_receipt",
  ]) {
    assert.ok(isCallerRoleAllowedForWorkspaceRpc("workspace", required), `Expected ${required} allowed for workspace`);
    assert.ok(engineSet.has(required), `Expected ${required} in engine.ts`);
  }
});

test("remote-workspace allowlist covers v2 review/migration/undo RPCs and forwards learning-receipt events", () => {
  for (const [method, sampleArgs, expectedKeys] of [
    ["matter_independent_verify", { taskId: "t1", reviewerProviderId: "codex", reasoningEffort: "high", secret: "drop" }, ["taskId", "reviewerProviderId", "reasoningEffort"]],
    ["matter_review_action", { taskId: "t1", reviewId: "r1", action: "accept", evil: 1 }, ["taskId", "reviewId", "action"]],
    ["workspace_review_settings_get", { extra: "drop" }, []],
    ["workspace_review_settings_set", { reviewerAgentId: "agent:qa", reviewerProviderId: "claude", reasoningEffort: "medium", extra: "drop" }, ["reviewerAgentId", "reviewerProviderId", "reasoningEffort"]],
    ["workspace_migrate_legacy_chats", { extra: "drop" }, []],
    ["marketplace_installed_list", { extra: "drop" }, []],
    ["marketplace_check_updates", { spaceId: "sp-1", extra: "drop" }, ["spaceId"]],
    ["memory_undo_learning_receipt", { scope: "global", key: "style", receiptId: "rc1", previousValue: "old", extra: "drop" }, ["scope", "key", "receiptId", "previousValue"]],
  ]) {
    const filtered = remoteWorkspaceArgs(method, sampleArgs);
    assert.deepEqual(Object.keys(filtered).sort(), [...expectedKeys].sort(), `remoteWorkspaceArgs(${method}) should preserve only allowlisted keys`);
  }

  const forwarded = remoteWorkspaceUpdate({
    type: "rpc:event",
    event: "learning-receipt",
    payload: {
      id: "rc-1",
      scope: "agent:dev",
      scopeLabel: "研发 跨项目经验",
      key: "测试规范",
      summary: "测试规范：优先测真实路径",
      rootTaskId: "m-1",
      previousValue: "旧值",
      undone: false,
      secretToken: "must-not-forward",
    },
  });
  assert.deepEqual(forwarded, {
    event: "learning-receipt",
    payload: {
      id: "rc-1",
      scope: "agent:dev",
      scopeLabel: "研发 跨项目经验",
      key: "测试规范",
      summary: "测试规范：优先测真实路径",
      rootTaskId: "m-1",
      previousValue: "旧值",
      undone: false,
    },
  });
});

test("compatibility RPC resolution follows registered out-of-process v4 plugin declarations", async (t) => {
  const slug = "test-rpc-plugin";
  const method = "test_plugin_read";

  assert.equal(bundledConnectorRpc(method), undefined);
  t.after(() => replacePluginExtension(slug));
  replacePluginExtension(slug, {
    slug,
    capabilitySlug: slug,
    manifest: {
      schemaVersion: 4,
      kind: "plugin",
      slug,
      name: "Test RPC",
      shortName: "Test",
      version: "1.0.0",
      category: "test",
      tagline: "test",
      riskLevel: "standard",
      runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: [] },
      contributes: {
        workspaceRpc: { methods: [method], setupMethods: [] },
      },
    },
    platforms: [],
    host: {
      request: async (rpcName, params) => ({ rpcName, params }),
    },
  });

  const resolved = bundledConnectorRpc(method);
  assert.ok(resolved);
  assert.equal(resolved.slug, slug);
  assert.deepEqual(await resolved.call({ id: 1 }), {
    rpcName: "rpc.call",
    params: { method, args: { id: 1 } },
  });
  assert.equal(bundledConnectorRpc("test_plugin_write"), undefined);
  replacePluginExtension(slug);
  assert.equal(bundledConnectorRpc(method), undefined);
});
