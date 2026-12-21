import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { bundledConnectorRpc } from "./connectors/plugins/bundled-legacy.ts";
import { providers } from "./connectors/provider-runtime.ts";
import { inspectWorkspaceRpcContract } from "./workspace-rpc-contract-fixture.mjs";

test("Rust workspace RPC allowlist stays in sync with verified provider and host handlers", () => {
  const { rustList, rustSet, engineSet, frontendCalls } = inspectWorkspaceRpcContract();
  for (const { runtime, runtimeMethods } of providers) {
    for (const name of runtimeMethods ?? []) {
      assert.equal(typeof runtime?.prototype.handle, "function", "Missing runtime handler for " + name);
      assert.ok(rustSet.has(name), "Unexpected runtime method " + name);
      assert.equal(engineSet.has(name), false, "Duplicate workspace RPC handler for " + name);
      engineSet.add(name);
    }
  }
  for (const name of rustList) {
    const handler = bundledConnectorRpc(name);
    if (handler) {
      assert.equal(typeof handler.call, "function");
      assert.equal(engineSet.has(name), false, "Duplicate workspace RPC handler for " + name);
      engineSet.add(name);
    }
  }

  const staleInRust = [...rustSet].filter((name) => !engineSet.has(name)).sort();
  assert.deepEqual(staleInRust, [], `Methods in WORKSPACE_RPC_METHODS missing from engine.ts: ${staleInRust.join(", ")}`);

  const missingFromEngine = [...frontendCalls.keys()]
    .filter((method) => !engineSet.has(method))
    .sort();
  assert.deepEqual(
    missingFromEngine,
    [],
    `Frontend calls agent_workspace_rpc methods missing from packages/agent/engine.ts: ${missingFromEngine.join(", ")}`,
  );
});
