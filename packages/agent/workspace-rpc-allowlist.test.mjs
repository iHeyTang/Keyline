import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import test from "node:test";
import { bundledConnectorRpc } from "./connectors/plugins/bundled-legacy.ts";
import { providers } from "./connectors/provider-runtime.ts";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if ([".ts", ".tsx", ".js", ".jsx"].includes(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function parseRustAllowlist(agentRsText) {
  const match = agentRsText.match(/const WORKSPACE_RPC_METHODS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  assert.ok(match, "WORKSPACE_RPC_METHODS constant not found in src-tauri/src/agent.rs");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function parseEngineCases(engineTsText) {
  const methods = new Set();
  for (const match of engineTsText.matchAll(/^\s{6}case "([^"]+)":/gm)) {
    methods.add(match[1]);
  }
  return methods;
}

function collectFrontendWorkspaceRpcCalls(srcDir) {
  const calls = new Map();
  const record = (method, file) => {
    if (!method || method === "agent_workspace_rpc") return;
    if (!calls.has(method)) calls.set(method, new Set());
    calls.get(method).add(file);
  };

  for (const filePath of walkSourceFiles(srcDir)) {
    const text = readFileSync(filePath, "utf8");
    const rel = relative(REPO_ROOT, filePath);

    // Match workspaceRpc("method", ...) and workspaceRpc<...>("method", ...)
    for (const match of text.matchAll(/\bworkspaceRpc(?:<[\s\S]{0,400}?>)?\(\s*["']([a-z][a-z0-9_]+)["']/g)) {
      record(match[1], rel);
    }

    // Match invoke("agent_workspace_rpc", { method: "...", ... }) including ternary expressions
    for (const match of text.matchAll(/["']agent_workspace_rpc["']\s*,\s*\{[\s\S]{0,160}?method:\s*([^,\n}]+)/g)) {
      const expr = match[1];
      for (const lit of expr.matchAll(/["']([a-z][a-z0-9_]+)["']/g)) {
        record(lit[1], rel);
      }
    }
  }
  return calls;
}

test("Rust WORKSPACE_RPC_METHODS allowlist stays in sync with frontend calls and AgentEngine handlers", () => {
  const agentRs = readFileSync(join(REPO_ROOT, "src-tauri", "src", "agent.rs"), "utf8");
  const engineTs = readFileSync(join(REPO_ROOT, "packages", "agent", "engine.ts"), "utf8");
  const rustList = parseRustAllowlist(agentRs);
  const rustSet = new Set(rustList);
  const engineSet = parseEngineCases(engineTs);
  // Compatibility methods are now owned by registered first-party plugins.
  // Check the live resolver and the dispatch site instead of excluding names.
  assert.match(engineTs, /const extension = bundledConnectorRpc\(method\)/);
  assert.match(engineTs, /return extension\.call\(this\.connectors,\s*method,/);
  assert.match(engineTs, /runtimeMethods\?\.includes\(method\)/);
  assert.match(engineTs, /providerRuntimes\.get\(serviceProvider\.meta\.platform\)\?\.handle\(method,\s*args\)/);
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
  const frontendCalls = collectFrontendWorkspaceRpcCalls(join(REPO_ROOT, "src"));

  // 1. No duplicates in Rust allowlist
  const duplicates = rustList.filter((name, idx) => rustList.indexOf(name) !== idx);
  assert.deepEqual(duplicates, [], `Duplicate methods in WORKSPACE_RPC_METHODS: ${duplicates.join(", ")}`);

  // 2. Every Rust allowlisted method must be handled by AgentEngine
  const staleInRust = [...rustSet].filter((name) => !engineSet.has(name)).sort();
  assert.deepEqual(staleInRust, [], `Methods in WORKSPACE_RPC_METHODS missing from engine.ts: ${staleInRust.join(", ")}`);

  // 3. Every frontend-invoked RPC method must be in WORKSPACE_RPC_METHODS and engine.ts
  const missingFromRust = [...frontendCalls.entries()]
    .filter(([method]) => !rustSet.has(method))
    .map(([method, files]) => `${method} (${[...files].sort().join(", ")})`)
    .sort();
  assert.deepEqual(
    missingFromRust,
    [],
    `Frontend calls agent_workspace_rpc methods missing from src-tauri/src/agent.rs WORKSPACE_RPC_METHODS:\n  ${missingFromRust.join("\n  ")}`,
  );

  const missingFromEngine = [...frontendCalls.keys()]
    .filter((method) => !engineSet.has(method))
    .sort();
  assert.deepEqual(
    missingFromEngine,
    [],
    `Frontend calls agent_workspace_rpc methods missing from packages/agent/engine.ts: ${missingFromEngine.join(", ")}`,
  );

  // 4. Spot-check critical project wiki & bootstrap RPCs explicitly
  for (const required of [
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
