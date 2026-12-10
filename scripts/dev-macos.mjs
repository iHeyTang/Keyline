import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const targetDir = join(root, "src-tauri", "target");
const applications = join(homedir(), "Applications");
const bundleName = "Keyline Dev.app";
const bundleId = "dev.keyline.launcher.dev";
const installed = join(applications, bundleName);
const lock = join(applications, ".keyline-dev-build.lock");
const log = join(targetDir, "keyline-dev.log");
const appEntitlements = join(root, "src-tauri", "entitlements", "app.plist");
const nodeEntitlements = join(root, "src-tauri", "entitlements", "node.plist");
const previewRecord = join("Contents", "Resources", "keyline-dev-build.json");
const agentRuntime = join("Contents", "Resources", "raycast-runtime", "agent-runner.mjs");

function capture(command, args) {
  return execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
}

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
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
  const executable = join(installed, "Contents", "MacOS", readBundleValue(installed, "CFBundleExecutable"));
  return capture("/bin/ps", ["-axww", "-o", "pid=,comm="])
    .split("\n")
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      return match?.[2] === executable ? [Number(match[1])] : [];
    });
}

async function stopInstalled() {
  if (!existsSync(installed)) return;
  for (const pid of installedProcesses()) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  const deadline = Date.now() + 3_000;
  while (installedProcesses().length) {
    if (Date.now() >= deadline) throw new Error("开发版尚未退出，请关闭 Keyline Dev 后重试。");
    await setTimeout(50);
  }
}

function verifyAgentRuntimes(bundle, work) {
  const node = join(bundle, "Contents", "MacOS", "keyline-node");
  const resources = realpathSync(join(bundle, "Contents", "Resources", "raycast-runtime"));
  const data = realpathSync(mkdtempSync(join(work, "agent-check-")));
  const agent = join(resources, "agent-runner.mjs");
  const commands = join(resources, "extension-command-runner.mjs");
  const check = (name, args, input) => {
    const result = spawnSync(node, ["--permission", ...args], {
      env: {}, input: input + "\n", encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024,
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
  for (const [legacyAgentEntry, entry] of [[false, "keylineCommand"], [true, "keylineAgentTool"]]) {
    const result = check("扩展命令", ["--max-old-space-size=64", `--allow-fs-read=${commands}`, commands],
      JSON.stringify({ source: `globalThis.${entry} = () => ({ output: "ready" });`, arguments: {}, legacyAgentEntry }));
    if (result.result?.output !== "ready") throw new Error("扩展命令运行时未返回预期结果。");
  }
  console.log("签名后的 Agent 和扩展工具运行时均已通过启动检查。");
}

async function installBundle(bundle, identity, previous, source) {
  const work = mkdtempSync(join(applications, ".keyline-dev-"));
  const incoming = join(work, bundleName);
  const backup = join(work, "Previous.app");
  let retainedBackup = false;
  try {
    run("/usr/bin/ditto", [bundle, incoming]);
    writeFileSync(join(incoming, previewRecord), JSON.stringify({
      source,
      agentSha256: fileHash(join(bundle, agentRuntime)),
    }, null, 2) + "\n");
    checkPreview(incoming, source);
    const sign = ["--force", "--sign", identity, "--timestamp=none", "--options", "runtime"];
    run("/usr/bin/codesign", [...sign, "--entitlements", nodeEntitlements, join(incoming, "Contents", "MacOS", "keyline-node")]);
    run("/usr/bin/codesign", [...sign, "--identifier", "keyline-hosts-writer", join(incoming, "Contents", "MacOS", "keyline-hosts-writer")]);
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
    await stopInstalled();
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
  } finally {
    if (!retainedBackup) rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const lockHeld = args[0] === "--lock-held";
  if (lockHeld) args.shift();
  if (args.includes("--help")) {
    console.log("npm run dev:mac            构建、签名并重启Keyline Dev");
    console.log("npm run dev:mac -- --no-open  更新已安装的开发包");
    console.log("npm run dev:mac -- --check    核对开发包与当前 dev 源码");
    return;
  }
  if (args.length > 1 || args.some((arg) => arg !== "--no-open" && arg !== "--check")) {
    throw new Error("支持的选项为 --no-open、--check 和 --help。");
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
    checkPreview(installed, source);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", installed]);
    console.log(`已核对 Keyline Dev 与当前 dev 源码（${source.keyline.revision.slice(0, 12)}）。`);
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
  await installBundle(bundle, identity, previous, source);
  checkPreview(installed, previewSource());
  rmSync(bundle, { recursive: true, force: true });
  console.log(`开发包已更新到 ${installed} 并核对 dev ${source.keyline.revision.slice(0, 12)}。`);
  if (!args.includes("--no-open")) {
    run("/usr/bin/open", ["-n", "-a", installed, "--stdout", log, "--stderr", log, "--args", "--show"]);
    console.log(`运行日志在 ${log}`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
