import assert from "node:assert/strict";
import test from "node:test";
import { bundledConnectorRpc } from "./connectors/plugins/bundled-legacy.ts";
import { replaceProvider } from "./connectors/provider-runtime.ts";
import { inspectWorkspaceRpcContract } from "./workspace-rpc-contract-fixture.mjs";

test("Rust workspace RPC allowlist covers frontend calls and critical host methods", () => {
  const { engineTs, rustList, rustSet, engineSet, frontendCalls } = inspectWorkspaceRpcContract();

  assert.match(engineTs, /const extension = bundledConnectorRpc\(method\)/);
  assert.match(engineTs, /return extension\.call\(this\.connectors,\s*method,/);
  assert.match(engineTs, /runtimeMethods\?\.includes\(method\)/);
  assert.match(engineTs, /providerRuntimes\.get\(serviceProvider\.meta\.platform\)\?\.handle\(method,\s*args\)/);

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

test("compatibility RPC resolution follows the registered provider declarations", (t) => {
  const platform = "test-rpc-provider";
  const method = "test_provider_read";
  const rpc = { slug: platform, methods: [method], setupMethods: [], call: () => ({ ok: true }) };

  assert.equal(bundledConnectorRpc(method), undefined);
  t.after(() => replaceProvider(platform));
  replaceProvider(platform, { meta: { platform }, rpc, exports: {} });

  assert.equal(bundledConnectorRpc(method), rpc);
  assert.equal(bundledConnectorRpc("test_provider_write"), undefined);
  replaceProvider(platform);
  assert.equal(bundledConnectorRpc(method), undefined);
});
