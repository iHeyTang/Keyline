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

export function evaluateReleaseTier(changedFiles, { embeddedNodeChanged = false } = {}) {
  const byLayer = { L1_NATIVE: [], L2_RUNTIME: [], L3_UI: [], OTHER: [] };
  for (const file of changedFiles) {
    const norm = file.replace(/\\/g, "/").replace(/^\.\//, "");
    const layer = norm === "scripts/prepare-runtime.mjs" && embeddedNodeChanged
      ? "L1_NATIVE"
      : classifyFileLayer(norm);
    byLayer[layer].push(norm);
  }
  const counts = {
    L1_NATIVE: byLayer.L1_NATIVE.length,
    L2_RUNTIME: byLayer.L2_RUNTIME.length,
    L3_UI: byLayer.L3_UI.length,
    OTHER: byLayer.OTHER.length,
  };
  let tier = "none";
  if (counts.L1_NATIVE > 0) tier = "native-release-required";
  else if (counts.L2_RUNTIME > 0) tier = "ota-runtime-paired";
  else if (counts.L3_UI > 0) tier = "ota-ui-only";
  return { tier, counts, byLayer };
}

function suggestNextOtaVersion(baseRef) {
  const m = String(baseRef || "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/i);
  return m ? `${Number.parseInt(m[1], 10)}.${Number.parseInt(m[2], 10)}.${Number.parseInt(m[3], 10) + 1}` : "<next-semver>";
}

export function evaluateReleasePlan(changedFiles, options = {}) {
  const { tier, counts, byLayer } = evaluateReleaseTier(changedFiles, options);
  const versionFlag = ` --version ${suggestNextOtaVersion(options.baseRef)}`;
  if (tier === "native-release-required") {
    return {
      tier,
      counts,
      byLayer,
      verdict: "必须走桌面端原生发版（改动涉及 L1 底层原生壳/安装器/内置 Node）",
      commands: [
        "1. 升级 package.json / src-tauri/Cargo.toml / src-tauri/tauri.conf.json 版本号并合入 main",
        "2. 本地 Mac 打包签名：npm run release:mac -- --commit=<main_sha>",
        "3. 等待 GitHub Actions main CI 产出 Windows 安装包后，在 Keyline-Cloud 执行 npm run release:desktop 同步官网/OSS",
      ],
    };
  }
  if (tier === "ota-runtime-paired") {
    return {
      tier,
      counts,
      byLayer,
      verdict: "可直接热更新（UI + 后台 Runtime 协同包，无需重打桌面安装包）",
      commands: [
        `先演练：KEYLINE_RELEASE_HOST=<ssh-host> npm run release:ota -- --rehearse${versionFlag}`,
        `正式推：KEYLINE_RELEASE_HOST=<ssh-host> npm run release:ota -- --publish${versionFlag}`,
      ],
    };
  }
  if (tier === "ota-ui-only") {
    return {
      tier,
      counts,
      byLayer,
      verdict: "可直接热更新（纯界面 UI-only，后台 Agent 守护进程不停机）",
      commands: [
        `先演练：KEYLINE_RELEASE_HOST=<ssh-host> npm run release:ota -- --ui-only --rehearse${versionFlag}`,
        `正式推：KEYLINE_RELEASE_HOST=<ssh-host> npm run release:ota -- --ui-only --publish${versionFlag}`,
      ],
    };
  }
  return {
    tier,
    counts,
    byLayer,
    verdict: "无需发版（距基准版本没有 L1/L2/L3 业务代码改动）",
    commands: [],
  };
}

export function resolveLatestReleaseTag(repoRoot = REPO_ROOT) {
  try {
    const described = execFileSync("git", ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (described) return described;
  } catch {
    // Fallback to highest semver tag in repo
  }
  try {
    const listed = execFileSync("git", ["tag", "--list", "v[0-9]*", "--sort=-v:refname"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const first = listed.split("\n").map((s) => s.trim()).find(Boolean);
    if (first) return first;
  } catch {
    // Ignore
  }
  return "";
}

export function detectEmbeddedNodeChange(baseRef, repoRoot = REPO_ROOT) {
  if (!baseRef) return false;
  try {
    const patch = execFileSync("git", ["diff", `${baseRef}...HEAD`, "--", "scripts/prepare-runtime.mjs"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!patch) return false;
    return /^[+-]\s*(?:const version\s*=|"(?:aarch64|x86_64)-|function prepareNode\b)/m.test(patch);
  } catch {
    return false;
  }
}

export function formatReleasePlan(plan, { baseRef }) {
  const icon = plan.tier === "native-release-required"
    ? "🔴"
    : plan.tier === "ota-runtime-paired"
      ? "🟡"
      : plan.tier === "ota-ui-only"
        ? "🟢"
        : "⚪";
  const lines = [
    `Keyline 发版判定（基准：${baseRef || "未指定"} -> HEAD）`,
    `${icon} 结论：${plan.verdict}`,
    `统计：L1原生=${plan.counts.L1_NATIVE} | L2后台=${plan.counts.L2_RUNTIME} | L3界面=${plan.counts.L3_UI} | 其他=${plan.counts.OTHER}`,
  ];
  if (plan.byLayer.L1_NATIVE.length > 0) {
    lines.push("触发原生发版的 L1 文件：");
    for (const f of plan.byLayer.L1_NATIVE.slice(0, 15)) {
      lines.push(`  - ${f}`);
    }
    if (plan.byLayer.L1_NATIVE.length > 15) {
      lines.push(`  ... 及另外 ${plan.byLayer.L1_NATIVE.length - 15} 个 L1 文件`);
    }
  } else if (plan.byLayer.L2_RUNTIME.length > 0) {
    lines.push("涉及的 L2 后台文件（示例）：");
    for (const f of plan.byLayer.L2_RUNTIME.slice(0, 8)) {
      lines.push(`  - ${f}`);
    }
    if (plan.byLayer.L2_RUNTIME.length > 8) {
      lines.push(`  ... 共 ${plan.byLayer.L2_RUNTIME.length} 个 L2 文件`);
    }
  } else if (plan.byLayer.L3_UI.length > 0) {
    lines.push("涉及的 L3 界面文件（示例）：");
    for (const f of plan.byLayer.L3_UI.slice(0, 8)) {
      lines.push(`  - ${f}`);
    }
    if (plan.byLayer.L3_UI.length > 8) {
      lines.push(`  ... 共 ${plan.byLayer.L3_UI.length} 个 L3 文件`);
    }
  }
  if (plan.commands.length > 0) {
    lines.push("建议执行：");
    for (const cmd of plan.commands) {
      lines.push(`  ${cmd}`);
    }
  }
  return lines.join("\n");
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
  let planMode = false;
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === "--plan") {
      planMode = true;
    } else if (arg === "--base" && process.argv[i + 1]) {
      baseRef = process.argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--base=")) {
      baseRef = arg.slice("--base=".length);
    } else if (!arg.startsWith("-") && !baseRef) {
      baseRef = arg;
    }
  }
  if (planMode && !baseRef) {
    baseRef = resolveLatestReleaseTag(REPO_ROOT);
    if (!baseRef) {
      console.error("[release-plan] Could not detect a v* release tag. Pass --base <ref> explicitly.");
      process.exit(1);
    }
  }

  let files = [];
  let embeddedNodeChanged = false;
  if (baseRef) {
    try {
      const out = execFileSync("git", ["diff", "--name-only", `${baseRef}...HEAD`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim();
      files = out ? out.split("\n").filter(Boolean) : [];
      embeddedNodeChanged = detectEmbeddedNodeChange(baseRef, REPO_ROOT);
    } catch {
      files = [];
    }
  }

  if (planMode) {
    const plan = evaluateReleasePlan(files, { embeddedNodeChanged, baseRef });
    console.log(formatReleasePlan(plan, { baseRef }));
    return;
  }

  const summary = evaluateReleaseTier(files, { embeddedNodeChanged });
  console.log(
    `[boundary-check] OK (tier=${summary.tier}, L1=${summary.counts.L1_NATIVE}, L2=${summary.counts.L2_RUNTIME}, L3=${summary.counts.L3_UI}, other=${summary.counts.OTHER})`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
