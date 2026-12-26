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
  assert.doesNotMatch(
    agentRs,
    /const WORKSPACE_RPC_METHODS\b/,
    "src-tauri/src/agent.rs must stay decoupled from static business RPC allowlists; declare ACL rules in packages/agent/rpc-acl.ts instead.",
  );
  assert.match(agentRs, /fn normalize_caller_role\(/, "agent.rs must inject normalized callerRole metadata");
  assert.match(agentRs, /fn is_valid_workspace_rpc_method\(/, "agent.rs must validate workspace RPC syntax");
  return {
    agentRs,
    engineTs,
    engineSet: parseEngineCases(engineTs),
    frontendCalls: collectFrontendWorkspaceRpcCalls(join(REPO_ROOT, "src")),
  };
}
