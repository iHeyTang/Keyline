import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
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

export function inspectWorkspaceRpcContract() {
  const agentRs = readFileSync(join(REPO_ROOT, "src-tauri", "src", "agent.rs"), "utf8");
  const engineTs = readFileSync(join(REPO_ROOT, "packages", "agent", "engine.ts"), "utf8");
  const rustList = parseRustAllowlist(agentRs);
  return {
    engineTs,
    rustList,
    rustSet: new Set(rustList),
    engineSet: parseEngineCases(engineTs),
    frontendCalls: collectFrontendWorkspaceRpcCalls(join(REPO_ROOT, "src")),
  };
}
