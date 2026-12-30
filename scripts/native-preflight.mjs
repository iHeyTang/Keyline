#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync as fsExistsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, delimiter, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertNode22Baseline, sanitizeHostEnv } from "./release-preflight.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WINDOWS_TARGET = "x86_64-pc-windows-msvc";

export const HEADLESS_REGRESSION_FILES = [
  "packages/agent/headless.test.mjs",
  "packages/agent/runtime-lifecycle.test.mjs",
  "packages/agent/e2e-workbench-regression.test.mjs",
  "scripts/check-layer-boundaries.test.mjs",
  "scripts/release-preflight.test.mjs",
  "scripts/ci-shards.test.mjs",
];

const HOMEBREW_LLVM_BIN_DIRS = [
  "/opt/homebrew/opt/llvm/bin",
  "/usr/local/opt/llvm/bin",
];

function execute(command, args, env) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: "inherit" });
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`${command} ${args.join(" ")} failed (${signal ?? code})`));
    });
  });
}

function readGitDefault(args, env) {
  return execFileSync("git", args, { cwd: REPO_ROOT, env, encoding: "utf8" }).trim();
}

function listInstalledTargetsDefault(env) {
  const out = execFileSync("rustup", ["target", "list", "--installed"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  return out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

export function hasNativeChanges(changedFiles) {
  return changedFiles.some(file => {
    const norm = String(file || "").replace(/\\/g, "/").replace(/^\.\//, "");
    return norm.startsWith("src-tauri/") || norm.startsWith("installer/");
  });
}

export function resolveLlvmRcBinDir(envPath = "", {
  existsSync = fsExistsSync,
  platform = process.platform,
} = {}) {
  if (platform !== "darwin") return null;
  const dirs = String(envPath || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (existsSync(join(dir, "llvm-rc")) || existsSync(posix.join(dir, "llvm-rc"))) return dir;
  }
  for (const candidate of HOMEBREW_LLVM_BIN_DIRS) {
    if (existsSync(posix.join(candidate, "llvm-rc")) || existsSync(join(candidate, "llvm-rc"))) return candidate;
  }
  return null;
}

export function resolveCargoXwinBinDir(envPath = "", {
  existsSync = fsExistsSync,
  homeDir = homedir(),
} = {}) {
  const dirs = String(envPath || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (existsSync(join(dir, "cargo-xwin")) || existsSync(posix.join(dir, "cargo-xwin"))) return dir;
  }
  const cargoBin = join(homeDir, ".cargo", "bin");
  if (existsSync(join(cargoBin, "cargo-xwin")) || existsSync(posix.join(homeDir.replace(/\\/g, "/"), ".cargo", "bin", "cargo-xwin"))) {
    return cargoBin;
  }
  return null;
}

export function resolveWindowsCrossCheckInvocation(env = {}, {
  existsSync = fsExistsSync,
  homeDir = homedir(),
} = {}) {
  const xwinDir = resolveCargoXwinBinDir(env.PATH, { existsSync, homeDir });
  if (xwinDir) {
    return {
      command: "cargo",
      args: ["xwin", "check", "--target", WINDOWS_TARGET, "--locked", "--all-targets", "--manifest-path", "src-tauri/Cargo.toml"],
      extraPathDirs: [xwinDir],
    };
  }
  if (env.CC_x86_64_pc_windows_msvc || env.XWIN_ARCH || env.VCToolsInstallDir || env.INCLUDE) {
    return {
      command: "cargo",
      args: ["check", "--target", WINDOWS_TARGET, "--locked", "--all-targets", "--manifest-path", "src-tauri/Cargo.toml"],
      extraPathDirs: [],
    };
  }
  throw new Error(
    `Missing cargo-xwin (or Windows C SDK headers) for macOS -> ${WINDOWS_TARGET} cross-check (required by ring C build). Install with: cargo install cargo-xwin`,
  );
}

export function buildCrossCheckTauriConfig({
  repoRoot = REPO_ROOT,
  target = WINDOWS_TARGET,
  existsSync = fsExistsSync,
} = {}) {
  const isWindows = target.includes("windows");
  const hasAsset = (...segments) =>
    existsSync(join(repoRoot, ...segments)) || existsSync(posix.join(repoRoot.replace(/\\/g, "/"), ...segments));

  const config = {};
  if (!hasAsset("dist", "index.html")) {
    config.build = { frontendDist: "." };
  }
  const bundle = {};
  if (!hasAsset("src-tauri", "binaries", `keyline-node-${target}${isWindows ? ".exe" : ""}`)) {
    bundle.externalBin = [];
  }
  if (!hasAsset("src-tauri", "runtime-dist")) {
    bundle.resources = {};
  }
  if (Object.keys(bundle).length > 0) {
    config.bundle = bundle;
  }
  return Object.keys(config).length > 0 ? JSON.stringify(config) : null;
}

function collectChangedFiles(baseRef, readGit, env) {
  const files = new Set();
  if (baseRef) {
    const diffOut = readGit(["diff", "--name-only", `${baseRef}...HEAD`], env);
    for (const line of diffOut.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  const statusOut = readGit(["status", "--porcelain", "--untracked-files=normal"], env);
  for (const line of statusOut.split(/\r?\n/)) {
    const trimmed = line.slice(3).trim();
    if (!trimmed) continue;
    const arrow = trimmed.indexOf(" -> ");
    files.add(arrow >= 0 ? trimmed.slice(arrow + 4) : trimmed);
  }
  return [...files];
}

function withRustWarnings(baseEnv, tauriConfig) {
  const next = { ...baseEnv, RUSTFLAGS: "-D warnings" };
  if (tauriConfig) {
    next.TAURI_CONFIG = tauriConfig;
  } else {
    delete next.TAURI_CONFIG;
  }
  return next;
}

export async function runNativePreflight(args = [], {
  env = process.env,
  nodeVersion = process.versions.node,
  platform = process.platform,
  repoRoot = REPO_ROOT,
  run = execute,
  readGit = readGitDefault,
  listTargets = listInstalledTargetsDefault,
  existsSync = fsExistsSync,
  log = console.log,
} = {}) {
  assertNode22Baseline(nodeVersion);
  const { values } = parseArgs({
    args,
    options: {
      base: { type: "string" },
      "changed-only": { type: "boolean" },
      "windows-only": { type: "boolean" },
      "headless-only": { type: "boolean" },
      "full-tests": { type: "boolean" },
      "skip-host-native": { type: "boolean" },
    },
  });

  const cleanEnv = sanitizeHostEnv(env);
  if (values["changed-only"]) {
    const baseRef = values.base || "origin/main";
    const changed = collectChangedFiles(baseRef, readGit, cleanEnv);
    if (!hasNativeChanges(changed)) {
      log(`[native-preflight] No src-tauri/ or installer/ changes relative to ${baseRef}; skipping native preflight.`);
      return { skipped: true, changed };
    }
  }

  const runWindowsCrossCheck = !values["headless-only"] && platform === "darwin";
  const runHostNative = !values["windows-only"] && !values["headless-only"] && !values["skip-host-native"];
  const runHeadless = !values["windows-only"];

  if (!values["windows-only"]) {
    await run(process.execPath, ["scripts/check-layer-boundaries.mjs"], cleanEnv);
  }

  if (runHostNative) {
    const hostTarget = platform === "win32"
      ? WINDOWS_TARGET
      : process.arch === "arm64"
        ? "aarch64-apple-darwin"
        : "x86_64-apple-darwin";
    const hostTauriConfig = buildCrossCheckTauriConfig({ repoRoot, target: hostTarget, existsSync });
    const hostRustEnv = withRustWarnings(cleanEnv, hostTauriConfig);
    await run("cargo", ["check", "--locked", "--all-targets", "--manifest-path", "src-tauri/Cargo.toml"], hostRustEnv);
    await run("cargo", ["test", "--locked", "--manifest-path", "src-tauri/Cargo.toml"], hostRustEnv);
  }

  if (runWindowsCrossCheck) {
    const targets = listTargets(cleanEnv);
    if (!targets.includes(WINDOWS_TARGET)) {
      throw new Error(
        `Missing Rust target "${WINDOWS_TARGET}" for macOS -> Windows cross-check. Install it with: rustup target add ${WINDOWS_TARGET}`,
      );
    }
    const llvmBinDir = resolveLlvmRcBinDir(cleanEnv.PATH, { existsSync, platform });
    if (!llvmBinDir) {
      throw new Error(
        "Missing llvm-rc for macOS -> Windows cross-check (required by tauri-build). Install LLVM with: brew install llvm",
      );
    }
    const invocation = resolveWindowsCrossCheckInvocation(cleanEnv, { existsSync });
    const currentPath = cleanEnv.PATH || "";
    const pathEntries = currentPath.split(delimiter).filter(Boolean);
    const prepend = [llvmBinDir, ...invocation.extraPathDirs].filter(dir => dir && !pathEntries.includes(dir));
    const crossPath = [...prepend, currentPath].filter(Boolean).join(delimiter);
    const winTauriConfig = buildCrossCheckTauriConfig({ repoRoot, target: WINDOWS_TARGET, existsSync });
    const winRustEnv = withRustWarnings({ ...cleanEnv, PATH: crossPath }, winTauriConfig);
    await run(invocation.command, invocation.args, winRustEnv);
  }

  if (runHeadless) {
    await run(process.execPath, ["scripts/prepare-runtime.mjs", "--runner-only"], cleanEnv);
    const testArgs = values["full-tests"]
      ? ["scripts/run-tests.mjs", "all"]
      : ["scripts/run-tests.mjs", ...HEADLESS_REGRESSION_FILES];
    await run(process.execPath, testArgs, {
      ...cleanEnv,
      KEYLINE_DISABLE_CLI_BRIDGE: "1",
      KEYLINE_TEST_FILE_TIMEOUT_MS: env.KEYLINE_TEST_FILE_TIMEOUT_MS || "180000",
      KEYLINE_TEST_CASE_TIMEOUT_MS: env.KEYLINE_TEST_CASE_TIMEOUT_MS || "60000",
    });
  }

  return { skipped: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runNativePreflight(process.argv.slice(2));
}
