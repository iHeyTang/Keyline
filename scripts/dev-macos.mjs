import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const targetDir = join(root, "src-tauri", "target");
const applications = join(homedir(), "Applications");
const bundleName = "Keyline Dev.app";
const stagedBundleName = ".Keyline Dev.staged.app";
const bundleId = "dev.keyline.launcher.dev";
const installed = join(applications, bundleName);
const stagedBundle = join(applications, stagedBundleName);
const lock = join(applications, ".keyline-dev-build.lock");
const log = join(targetDir, "keyline-dev.log");
const appDataAgentDir = join(homedir(), "Library", "Application Support", bundleId, "agent");
const cliBridgeFile = join(appDataAgentDir, "cli-bridge.json");
const daemonManifestFile = join(appDataAgentDir, "agent-daemon.json");
const stagedUpdateManifestFile = join(appDataAgentDir, "staged-update.json");
const appEntitlements = join(root, "src-tauri", "entitlements", "app.plist");
// Intel Node 22 uses mprotect for executable V8 pages. Apple Silicon uses MAP_JIT.
export function nodeEntitlements(target) {
  return join(root, "src-tauri", "entitlements", target === "x86_64-apple-darwin" ? "node-intel.plist" : "node.plist");
}
const previewRecord = join("Contents", "Resources", "keyline-dev-build.json");
const agentRuntime = join("Contents", "Resources", "raycast-runtime", "agent-runner.mjs");
const mcpBridgeRuntime = join("Contents", "Resources", "raycast-runtime", "mcp-stdio-bridge.mjs");
const managedNpmRuntime = join("Contents", "Resources", "raycast-runtime", "npm");

function capture(command, args) {
  return execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
}

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Must stay byte-for-byte consistent with `compute_runtime_hash_from_dir` in `src-tauri/src/updater.rs`.
 */
export function computeRuntimeHashForBundle(bundle) {
  const runnerPath = join(bundle, agentRuntime);
  const bridgePath = join(bundle, mcpBridgeRuntime);
  const hasher = createHash("sha256");
  hasher.update("agent-runner.mjs\0");
  hasher.update(readFileSync(runnerPath));
  hasher.update("\0mcp-stdio-bridge.mjs\0");
  hasher.update(existsSync(bridgePath) ? readFileSync(bridgePath) : Buffer.alloc(0));
  const npmDir = join(bundle, managedNpmRuntime);
  if (existsSync(npmDir)) {
    for (const name of [".keyline-node-release", "package.json"]) {
      hasher.update(`\0npm/${name}\0`);
      hasher.update(readFileSync(join(npmDir, name)));
    }
  }
  return hasher.digest("hex");
}

function checkoutState(directory) {
  const revision = capture("git", ["-C", directory, "rev-parse", "HEAD"]);
  const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: directory, encoding: "utf8" })
    .split("\0").filter(Boolean);
  const fingerprint = createHash("sha256");
  for (const path of [...new Set(paths)].sort()) {
    let hash;
    try {
      hash = fileHash(join(directory, path));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      hash = null;
    }
    fingerprint.update(JSON.stringify([path, hash]));
  }
  return { revision, fingerprint: fingerprint.digest("hex") };
}

function previewSource() {
  if (capture("git", ["branch", "--show-current"]) !== "dev") {
    throw new Error("共用 Keyline Dev 必须从 dev 分支构建。请在 dev 的 worktree 运行此命令。");
  }
  return { keyline: checkoutState(root) };
}

function sameSource(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function checkPreview(bundle, source) {
  const record = join(bundle, previewRecord);
  if (!existsSync(record)) throw new Error("已安装的开发版没有构建记录，请从 dev 重新构建。");
  const build = JSON.parse(readFileSync(record, "utf8"));
  if (!sameSource(build.source, source)) {
    throw new Error("已安装的开发版与当前 dev 源码不一致，请重新构建。");
  }
  if (build.agentSha256 !== fileHash(join(bundle, agentRuntime))) {
    throw new Error("开发版的 Agent 运行时与构建记录不一致。");
  }
  if (!existsSync(join(bundle, managedNpmRuntime, "bin", "npm-cli.js"))) {
    throw new Error("开发版缺少内置 npm，请从 dev 重新构建。");
  }
  if (build.runtimeHash && build.runtimeHash !== computeRuntimeHashForBundle(bundle)) {
    throw new Error("开发版的 Agent 运行时完整校验哈希与构建记录不一致。");
  }
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 执行失败${result.signal ? `（${result.signal}）` : ""}。`);
}

function inspectSignature(bundle, args) {
  const result = spawnSync("/usr/bin/codesign", ["--display", ...args, bundle], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`无法读取 ${bundle} 的代码签名。`);
  return `${result.stdout}\n${result.stderr}`;
}

function readBundleValue(bundle, key) {
  return capture("/usr/libexec/PlistBuddy", ["-c", `Print ${key}`, join(bundle, "Contents", "Info.plist")]);
}

function signingIdentity(previousAuthority) {
  const output = capture("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]);
  const development = [...output.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(Apple Development:[^"\r\n]+)"/gmi)]
    .map(([, hash, name]) => ({ hash: hash.toUpperCase(), name }))
    .sort((a, b) => a.hash.localeCompare(b.hash));
  const requested = process.env.KEYLINE_DEV_SIGNING_IDENTITY?.trim();
  const identity = requested
    ? development.find(({ hash, name }) => hash === requested.toUpperCase() || name === requested)
    : development.find(({ name }) => !previousAuthority || name === previousAuthority);
  if (!identity) {
    throw new Error(previousAuthority
      ? "钥匙串里找不到这份开发包的 Apple Development 签名身份。请检查证书，或通过 KEYLINE_DEV_SIGNING_IDENTITY 指定兼容的身份。"
      : "找不到可用的 Apple Development 签名身份。可在 Xcode → Settings → Accounts → Manage Certificates 中检查开发证书。");
  }
  return identity.hash;
}

function installedSignature() {
  let entry;
  try {
    entry = lstatSync(installed);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!entry.isDirectory() || readBundleValue(installed, "CFBundleIdentifier") !== bundleId) {
    throw new Error(`${installed} 已存在，且其包标识与Keyline Dev不符。`);
  }
  const signature = inspectSignature(installed, ["--verbose=4", "--requirements", "-"]);
  const authority = signature.match(/^Authority=(Apple Development:[^\r\n]+)$/m)?.[1];
  const requirement = signature.match(/^designated => (.+)$/m)?.[1];
  if (!authority || !requirement) throw new Error("现有开发包缺少可复用的 Apple Development 签名。");
  return { authority, requirement };
}

function installedProcesses() {
  if (!existsSync(installed)) return [];
  const executable = join(installed, "Contents", "MacOS", readBundleValue(installed, "CFBundleExecutable"));
  return capture("/bin/ps", ["-axww", "-o", "pid=,comm="])
    .split("\n")
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      return match?.[2] === executable ? [Number(match[1])] : [];
    });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readJsonIfExists(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function callCliBridge(bridge, endpoint, body, timeoutMs = 4_000) {
  const url = `http://${bridge.host || "127.0.0.1"}:${bridge.port}${endpoint}`;
  const resp = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
  if (!resp.ok || payload?.ok === false) {
    throw new Error(payload?.error || `CLI bridge HTTP ${resp.status}`);
  }
  return payload;
}

async function queryRunningInstance() {
  const daemonManifest = readJsonIfExists(daemonManifestFile);
  const daemonAlive = daemonManifest && isPidAlive(daemonManifest.pid) ? daemonManifest : null;
  const bridge = readJsonIfExists(cliBridgeFile);
  if (!bridge || typeof bridge.port !== "number" || typeof bridge.token !== "string" || !isPidAlive(bridge.pid)) {
    return { bridge: null, daemon: daemonAlive, workStatus: null, daemonRuntimeHash: daemonAlive?.runtimeHash ?? null };
  }
  try {
    const health = await callCliBridge(bridge, "/health", undefined, 2_500);
    const workStatus = health?.summary?.workStatus ?? null;
    const daemonRuntimeHash = daemonAlive?.runtimeHash
      ?? health?.summary?.runtimeHash
      ?? workStatus?.runtimeHash
      ?? null;
    return {
      bridge,
      daemon: daemonAlive,
      health,
      workStatus,
      daemonRuntimeHash,
    };
  } catch {
    return { bridge: null, daemon: daemonAlive, workStatus: null, daemonRuntimeHash: daemonAlive?.runtimeHash ?? null };
  }
}

export function decideInstallAction({
  runningPids,
  workStatus,
  runningRuntimeHash,
  incomingRuntimeHash,
  forceStage,
  forceRestart,
}) {
  if (!runningPids || runningPids.length === 0) {
    return { action: "direct_install", uiOnly: false };
  }
  const uiOnly = Boolean(runningRuntimeHash && incomingRuntimeHash && runningRuntimeHash === incomingRuntimeHash);
  if (forceStage) {
    return { action: "stage", uiOnly };
  }
  if (forceRestart) {
    return { action: uiOnly && !workStatus?.uiCoupledBusy ? "ui_only_swap" : "planned_restart_swap", uiOnly };
  }
  if (uiOnly) {
    if (workStatus?.uiCoupledBusy) {
      return { action: "stage", uiOnly: true };
    }
    return { action: "ui_only_swap", uiOnly: true };
  }
  if (workStatus?.busy) {
    return { action: "stage", uiOnly: false };
  }
  return { action: "graceful_restart_swap", uiOnly: false };
}

async function waitForProcessesExit(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (installedProcesses().length > 0) {
    if (Date.now() >= deadline) return false;
    await setTimeout(50);
  }
  return true;
}

async function waitForPidExit(pid, timeoutMs = 4_000) {
  if (!pid) return true;
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await setTimeout(50);
  }
  return true;
}

async function stopInstalledGracefully(running, mode) {
  if (!existsSync(installed) || installedProcesses().length === 0) return;

  // 1. Prefer authenticated host_prepare_exit RPC so Keyline saves planned restart checkpoints
  //    (or preserves the detached daemon for 0-interruption UI-only hot swaps).
  if (running?.bridge) {
    try {
      await callCliBridge(running.bridge, "/rpc", {
        method: "host_prepare_exit",
        args: { mode },
      }, 5_000);
      const exited = await waitForProcessesExit(6_000);
      if (exited) {
        if (mode !== "ui_only_swap" && running.daemon?.pid) {
          await waitForPidExit(running.daemon.pid, 4_000);
        }
        return;
      }
    } catch {
      // Fall through to AppleScript / SIGTERM fallback below.
    }
  }

  // 2. Fallback: ask macOS AppKit to quit cleanly so RunEvent::Exit & mark_clean_exit still fire.
  spawnSync("/usr/bin/osascript", ["-e", `tell application id "${bundleId}" to quit`], {
    stdio: "ignore",
    timeout: 2_000,
  });
  if (await waitForProcessesExit(3_000)) return;

  // 3. Final fallback: SIGTERM (only if graceful quit did not finish in time).
  for (const pid of installedProcesses()) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  if (!(await waitForProcessesExit(3_000))) {
    throw new Error("开发版尚未退出，请关闭 Keyline Dev 后重试。");
  }
}

// Let the signed sidecar start (including Rosetta translation) separately from
// the Agent's 15s startup budget. Universal builds can launch either verified slice.
export function verifyReleaseRuntimes(bundle, work, slices, { runNode = execFileSync, verifyAgent = verifyAgentRuntimes } = {}) {
  const node = join(bundle, "Contents", "MacOS", "keyline-node");
  const info = runNode(node, ["--permission", "-p", "process.platform + ' ' + process.arch + ' ' + process.versions.node"],
    { env: {}, timeout: 30_000, encoding: "utf8" }).trim();
  const arch = info.match(/^darwin (arm64|x64) 22\.\d+\.\d+$/)?.[1];
  if (!arch || !slices.includes(arch === "x64" ? "x86_64" : "arm64")) {
    throw new Error(`Expected macOS Node 22 (${slices.join(", ")}), got ${info}`);
  }
  verifyAgent(bundle, work);
}

export function verifyAgentRuntimes(bundle, work) {
  const node = join(bundle, "Contents", "MacOS", "keyline-node");
  const resources = realpathSync(join(bundle, "Contents", "Resources", "raycast-runtime"));
  const data = realpathSync(mkdtempSync(join(work, "agent-check-")));
  const agent = join(resources, "agent-runner.mjs");
  const check = (name, args, input) => {
    const result = spawnSync(node, ["--permission", ...args], {
      env: {}, input: input + "\n", encoding: "utf8", timeout: 15_000, maxBuffer: 256 * 1024,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`签名后的 ${name}运行时无法启动（${result.signal ?? result.error?.code ?? result.status}）。`);
    }
    return JSON.parse(result.stdout);
  };
  const snapshot = check("Agent", [
    "--max-old-space-size=256", `--allow-fs-read=${agent}`, `--allow-fs-read=${data}`,
    `--allow-fs-write=${data}`, agent, "--data-dir", data,
  ], JSON.stringify({ id: 1, method: "snapshot", args: {} }));
  if (snapshot.id !== 1 || !snapshot.ok || !Array.isArray(snapshot.result?.messages)) {
    throw new Error("Agent 运行时未返回对话。");
  }
  const npmVersion = execFileSync(node, [join(resources, "npm", "bin", "npm-cli.js"), "--version"], {
    env: {
      NPM_CONFIG_CACHE: join(data, "npm-cache"),
      NPM_CONFIG_USERCONFIG: join(data, ".npmrc"),
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    },
    encoding: "utf8",
    timeout: 15_000,
  }).trim();
  if (!/^\d+\.\d+\.\d+$/.test(npmVersion)) {
    throw new Error("签名后的内置 npm 未返回有效版本。");
  }
  console.log("签名后的 Agent 运行时已通过启动检查。");
  console.log(`签名后的内置 npm ${npmVersion} 已通过启动检查。`);
}

function clearStagedArtifacts() {
  try { rmSync(stagedBundle, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(stagedUpdateManifestFile, { force: true }); } catch { /* ignore */ }
}

async function stageIncomingBundle(incoming, { newRuntimeHash, uiOnly, source, running }) {
  const oldStaged = join(applications, `.Keyline Dev.staged-old-${process.pid}.app`);
  try { rmSync(oldStaged, { recursive: true, force: true }); } catch { /* ignore */ }
  if (existsSync(stagedBundle)) {
    renameSync(stagedBundle, oldStaged);
  }
  try {
    renameSync(incoming, stagedBundle);
  } catch (err) {
    if (existsSync(oldStaged)) {
      try { renameSync(oldStaged, stagedBundle); } catch { /* ignore */ }
    }
    throw err;
  }
  try { rmSync(oldStaged, { recursive: true, force: true }); } catch { /* ignore */ }

  const pkg = readJsonIfExists(join(root, "package.json"));
  const manifest = {
    updateId: randomUUID(),
    stagedBundlePath: stagedBundle,
    targetBundlePath: installed,
    bundleId,
    version: typeof pkg?.version === "string" ? pkg.version : "0.4.4",
    revision: source.keyline.revision,
    agentRuntimeHash: newRuntimeHash,
    uiOnly,
    stagedAt: Date.now(),
    source: "dev_build",
    logPath: log,
  };

  mkdirSync(appDataAgentDir, { recursive: true, mode: 0o700 });
  const tmpManifest = `${stagedUpdateManifestFile}.tmp.${process.pid}`;
  writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmpManifest, stagedUpdateManifestFile);

  if (running?.bridge) {
    try {
      await callCliBridge(running.bridge, "/rpc", {
        method: "staged_update_register",
        args: manifest,
      }, 3_000);
    } catch {
      // Manifest is already persisted on disk; UI will pick it up on next bundle refresh.
    }
  }
  return manifest;
}

async function installBundle(bundle, identity, previous, source, options) {
  const work = mkdtempSync(join(applications, ".keyline-dev-"));
  const incoming = join(work, bundleName);
  const backup = join(work, "Previous.app");
  const superseded = join(work, "Superseded.app");
  let previousManifest;
  let retainedBackup = false;
  try {
    run("/usr/bin/ditto", [bundle, incoming]);
    const newRuntimeHash = computeRuntimeHashForBundle(incoming);
    writeFileSync(join(incoming, previewRecord), JSON.stringify({
      source,
      agentSha256: fileHash(join(bundle, agentRuntime)),
      runtimeHash: newRuntimeHash,
    }, null, 2) + "\n");
    checkPreview(incoming, source);
    const sign = ["--force", "--sign", identity, "--timestamp=none", "--options", "runtime"];
    run("/usr/bin/codesign", [...sign, "--entitlements", nodeEntitlements(options.target), join(incoming, "Contents", "MacOS", "keyline-node")]);
    run("/usr/bin/codesign", [...sign, "--entitlements", appEntitlements, incoming]);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", incoming]);
    if (previous) {
      const match = spawnSync("/usr/bin/codesign", [
        "--verify", "--strict", `-R=${previous.requirement}`, incoming,
      ], { stdio: "ignore" });
      if (match.status !== 0) {
        throw new Error("新包与现有开发包的签名要求不匹配。当前版本和已有授权仍可继续用。");
      }
      console.log("新版通过旧包的签名要求校验。");
    }
    verifyAgentRuntimes(incoming, work);
    if (!sameSource(source, previewSource())) {
      throw new Error("构建期间 dev 源码发生变化，请重新构建。");
    }

    const runningPids = installedProcesses();
    const running = runningPids.length > 0 ? await queryRunningInstance() : null;
    const decision = decideInstallAction({
      runningPids,
      workStatus: running?.workStatus ?? null,
      runningRuntimeHash: running?.daemonRuntimeHash ?? null,
      incomingRuntimeHash: newRuntimeHash,
      forceStage: options.stageOnly,
      forceRestart: options.forceRestart,
    });

    if (decision.action === "stage") {
      const manifest = await stageIncomingBundle(incoming, {
        newRuntimeHash,
        uiOnly: decision.uiOnly,
        source,
        running,
      });
      return {
        outcome: "staged",
        uiOnly: decision.uiOnly,
        manifest,
        workStatus: running?.workStatus ?? null,
      };
    }

    // Older running helpers predate the shared lock. Retire the superseded
    // staging path before requesting exit so they cannot swap it on shutdown.
    if (existsSync(stagedBundle)) {
      if (existsSync(stagedUpdateManifestFile)) previousManifest = readFileSync(stagedUpdateManifestFile);
      renameSync(stagedBundle, superseded);
    }

    if (decision.action === "ui_only_swap") {
      await stopInstalledGracefully(running, "ui_only_swap");
    } else if (decision.action === "planned_restart_swap") {
      await stopInstalledGracefully(running, "full_update_planned");
    } else if (decision.action === "graceful_restart_swap") {
      await stopInstalledGracefully(running, "full_update_idle");
    }

    if (previous) renameSync(installed, backup);
    try {
      renameSync(incoming, installed);
    } catch (error) {
      if (previous) {
        try {
          renameSync(backup, installed);
        } catch {
          retainedBackup = true;
          throw new Error(`更新未完成，原开发包已保留在 ${backup}。`);
        }
      }
      throw error;
    }
    clearStagedArtifacts();
    return {
      outcome: decision.action,
      uiOnly: decision.uiOnly,
      workStatus: running?.workStatus ?? null,
    };
  } catch (failure) {
    if (existsSync(superseded) && !existsSync(stagedBundle)) {
      try {
        renameSync(superseded, stagedBundle);
        if (previousManifest && !existsSync(stagedUpdateManifestFile)) {
          writeFileSync(stagedUpdateManifestFile, previousManifest, { mode: 0o600, flag: "wx" });
        }
      } catch { retainedBackup = true; }
    }
    throw failure;
  } finally {
    if (!retainedBackup) rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const lockHeld = args[0] === "--lock-held";
  if (lockHeld) args.shift();
  if (args.includes("--help")) {
    console.log("npm run dev:mac                     构建、签名并智能更新 Keyline Dev（忙碌自动暂存，纯 UI 变更 0 中断热切）");
    console.log("npm run dev:mac -- --stage          仅构建签名并暂存更新包，绝不打断运行中的 Keyline Dev");
    console.log("npm run dev:mac -- --force-restart  强制执行计划内平滑重启并立即应用更新（自动保存断点并续跑）");
    console.log("npm run dev:mac -- --no-open        更新已安装的开发包（不自动拉起窗口）");
    console.log("npm run dev:mac -- --check          核对已安装或已暂存的开发包与当前 dev 源码");
    return;
  }
  const allowedFlags = new Set(["--no-open", "--check", "--stage", "--force-restart"]);
  if (args.some((arg) => !allowedFlags.has(arg))) {
    throw new Error("支持的选项为 --no-open、--check、--stage、--force-restart 和 --help。");
  }
  if (args.includes("--stage") && args.includes("--force-restart")) {
    throw new Error("--stage 与 --force-restart 不能同时使用。");
  }
  if (process.platform !== "darwin") throw new Error("dev:mac 需要在 macOS 上运行。");

  if (!lockHeld) {
    mkdirSync(applications, { recursive: true });
    const result = spawnSync("/usr/bin/lockf", [
      "-k", "-t", "0", lock, process.execPath, fileURLToPath(import.meta.url), "--lock-held", ...args,
    ], { stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }

  const source = previewSource();
  if (args.includes("--check")) {
    let checkedPath = installed;
    try {
      checkPreview(installed, source);
    } catch (installedError) {
      if (existsSync(stagedBundle)) {
        checkPreview(stagedBundle, source);
        checkedPath = stagedBundle;
      } else {
        throw installedError;
      }
    }
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", checkedPath]);
    const label = checkedPath === stagedBundle ? "已暂存的 Keyline Dev 更新包" : "已安装的 Keyline Dev";
    console.log(`已核对${label}与当前 dev 源码（${source.keyline.revision.slice(0, 12)}）。`);
    return;
  }

  const previous = installedSignature();
  const identity = signingIdentity(previous?.authority);
  const target = capture("rustc", ["--print", "host-tuple"]);
  run("npm", [
    "run", "tauri", "--", "build", "--debug", "--no-sign", "--target", target,
    "--bundles", "app", "--config", "src-tauri/tauri.dev-macos.conf.json",
  ], { ...process.env, CARGO_TARGET_DIR: targetDir, KEYLINE_HOSTS_DEV: "1" });
  const bundle = join(targetDir, target, "debug", "bundle", "macos", bundleName);
  const result = await installBundle(bundle, identity, previous, source, {
    target,
    stageOnly: args.includes("--stage"),
    forceRestart: args.includes("--force-restart"),
  });
  rmSync(bundle, { recursive: true, force: true });

  if (result.outcome === "staged") {
    checkPreview(stagedBundle, previewSource());
    const activeItems = result.workStatus?.activeItems ?? [];
    const activeSummary = activeItems.length > 0
      ? `（当前有 ${activeItems.length} 项工作运行中：${activeItems.slice(0, 3).map((i) => i.title).join("、")}）`
      : "";
    console.log(`新版本（dev ${source.keyline.revision.slice(0, 12)}）已签名校验并暂存到 ${stagedBundle}${activeSummary}，未打断正在运行的 Keyline Dev。`);
    console.log("请在 Keyline 顶部更新栏选择「空闲时自动更新」或「立即平滑重启」，或运行 npm run dev:mac -- --force-restart 立即平滑更新。");
    return;
  }

  checkPreview(installed, previewSource());
  if (result.outcome === "ui_only_swap") {
    console.log(`开发包已更新到 ${installed}（dev ${source.keyline.revision.slice(0, 12)}），已执行 0 中断 UI 热切换（后台 Agent Daemon 保持运行）。`);
  } else {
    console.log(`开发包已更新到 ${installed} 并核对 dev ${source.keyline.revision.slice(0, 12)}。`);
  }
  if (!args.includes("--no-open")) {
    run("/usr/bin/open", ["-a", installed, "--stdout", log, "--stderr", log, "--args", "--show"]);
    console.log(`运行日志在 ${log}`);
  }
}

const isDirectEntry = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
