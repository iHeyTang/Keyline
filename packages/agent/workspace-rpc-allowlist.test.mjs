import assert from "node:assert/strict";
import test from "node:test";
import { bundledConnectorRpc } from "./connectors/plugins/bundled-legacy.ts";
import { replacePluginExtension } from "./plugins/plugin-extensions.ts";
import { inspectWorkspaceRpcContract } from "./workspace-rpc-contract-fixture.mjs";

test("Rust workspace RPC allowlist covers frontend calls and critical host methods", () => {
  const { engineTs, rustList, rustSet, engineSet, frontendCalls } = inspectWorkspaceRpcContract();

  assert.match(engineTs, /const extension = bundledConnectorRpc\(method\)/);
  assert.match(engineTs, /return extension\.call\(args\)/);
  assert.match(engineTs, /listBackgroundRuntimeExtensions/);

  const duplicates = rustList.filter((name, idx) => rustList.indexOf(name) !== idx);
  assert.deepEqual(duplicates, [], `Duplicate methods in WORKSPACE_RPC_METHODS: ${duplicates.join(", ")}`);

  const missingFromRust = [...frontendCalls.entries()]
    .filter(([method]) => !rustSet.has(method))
    .map(([method, files]) => `${method} (${[...files].sort().join(", ")})`)
    .sort();
  assert.deepEqual(
    missingFromRust,
    [],
    `Frontend calls agent_workspace_rpc methods missing from src-tauri/src/agent.rs WORKSPACE_RPC_METHODS:\n  ${missingFromRust.join("\n  ")}`,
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
  ]) {
    assert.ok(rustSet.has(required), `Expected ${required} in WORKSPACE_RPC_METHODS`);
    assert.ok(engineSet.has(required), `Expected ${required} in engine.ts`);
  }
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
