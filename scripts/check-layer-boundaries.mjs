#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function classifyFileLayer(filePath) {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.startsWith("src-tauri/") || norm.startsWith("installer/")) {
    return "L1_NATIVE";
  }
  if (
    norm.startsWith("packages/agent/")
    || norm.startsWith("packages/sdk/")
    || norm.startsWith("runtime/")
  ) {
    return "L2_RUNTIME";
  }
  if (
    norm.startsWith("src/")
    || norm.startsWith("packages/ui/")
    || norm === "index.html"
    || norm === "remote.html"
    || norm === "web.html"
    || norm === "share.html"
    || norm === "vite.config.ts"
    || norm === "vite.web.config.ts"
  ) {
    return "L3_UI";
  }
  return "OTHER";
}

export function evaluateReleaseTier(changedFiles) {
  const counts = { L1_NATIVE: 0, L2_RUNTIME: 0, L3_UI: 0, OTHER: 0 };
  for (const file of changedFiles) {
    counts[classifyFileLayer(file)] += 1;
  }
  let tier = "none";
  if (counts.L1_NATIVE > 0) tier = "native-release-required";
  else if (counts.L2_RUNTIME > 0) tier = "ota-runtime-paired";
  else if (counts.L3_UI > 0) tier = "ota-ui-only";
  return { tier, counts };
}

export function checkArchitectureInvariants(repoRoot = REPO_ROOT) {
  const errors = [];
  const agentRs = readFileSync(join(repoRoot, "src-tauri", "src", "agent.rs"), "utf8");
  const launcherRs = readFileSync(join(repoRoot, "src-tauri", "src", "launcher.rs"), "utf8");
  const otaRs = readFileSync(join(repoRoot, "src-tauri", "src", "ota.rs"), "utf8");
  const rpcAclTs = readFileSync(join(repoRoot, "packages", "agent", "rpc-acl.ts"), "utf8");

  if (/\bconst\s+WORKSPACE_RPC_METHODS\b/.test(agentRs)) {
    errors.push("src-tauri/src/agent.rs must not reintroduce static WORKSPACE_RPC_METHODS business allowlist; keep ACL in packages/agent/rpc-acl.ts.");
  }
  if (!/fn\s+normalize_caller_role\s*\(/.test(agentRs)) {
    errors.push("src-tauri/src/agent.rs must inject normalized callerRole metadata into daemon RPC frames.");
  }
  if (!/context\.set_assets\(/.test(launcherRs)) {
    errors.push("src-tauri/src/launcher.rs must install HotSwapAssets via Context::set_assets.");
  }
  if (!/pub\(crate\)\s+const\s+HOST_API_VERSION\s*:\s*u32\s*=/.test(otaRs)) {
    errors.push("src-tauri/src/ota.rs must declare HOST_API_VERSION.");
  }
  if (!/export function assertCallerRoleAllowedForWorkspaceRpc/.test(rpcAclTs)) {
    errors.push("packages/agent/rpc-acl.ts must export assertCallerRoleAllowedForWorkspaceRpc.");
  }
  return errors;
}

function main() {
  const errors = checkArchitectureInvariants(REPO_ROOT);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`[boundary-check] FAIL: ${err}`);
    }
    process.exit(1);
  }

  let baseRef = "";
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === "--base" && process.argv[i + 1]) {
      baseRef = process.argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--base=")) {
      baseRef = arg.slice("--base=".length);
    } else if (!arg.startsWith("-") && !baseRef) {
      baseRef = arg;
    }
  }
  let files = [];
  if (baseRef) {
    try {
      const out = execFileSync("git", ["diff", "--name-only", `${baseRef}...HEAD`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim();
      files = out ? out.split("\n").filter(Boolean) : [];
    } catch {
      files = [];
    }
  }
  const summary = evaluateReleaseTier(files);
  console.log(
    `[boundary-check] OK (tier=${summary.tier}, L1=${summary.counts.L1_NATIVE}, L2=${summary.counts.L2_RUNTIME}, L3=${summary.counts.L3_UI}, other=${summary.counts.OTHER})`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
