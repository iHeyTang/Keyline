import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { requireDelivery as check, type DeliveryWorkspace } from "./delivery-workspace.ts";
import { buildMacOsSeatbeltProfile, isMacOsSandboxAvailable } from "./os-sandbox.ts";

const gitPaths = [
  "/Library/Developer/CommandLineTools/usr/bin/git",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
  "/usr/bin/git",
];
const testPaths = [
  "/bin/bash",
  "/bin/sh",
  "/bin/cat",
  "/bin/echo",
  "/bin/ls",
  "/usr/bin/awk",
  "/usr/bin/cmp",
  "/usr/bin/cut",
  "/usr/bin/diff",
  "/usr/bin/find",
  "/usr/bin/grep",
  "/usr/bin/head",
  "/usr/bin/sed",
  "/usr/bin/tail",
  "/usr/bin/tr",
  "/usr/bin/wc",
];
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const regressionFailed = "KEYLINE_REGRESSION_FAILED";
const sandboxReady = "KEYLINE_VERIFIER_STARTED";
const maxSnapshotBytes = 64 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

function safeTreePath(path: string): boolean {
  return !/[\\:\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

export function isIssueMaintenanceDocumentPath(path: string): boolean {
  return safeTreePath(path) &&
    (/^README(?:\.[a-z0-9-]+)?\.md$/i.test(path) ||
      /^docs\/(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*\.md$/i.test(path));
}

function commandEnv(home: string, temp: string): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    LC_ALL: "C",
    CI: "true",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function diffPaths(output: Buffer): string[] {
  const parts = decoder.decode(output).split("\0");
  check(parts.pop() === "", "Git 差异格式异常，需人工核对。");
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const header = parts[i].trimStart();
    const path = parts[i + 1];
    check(
      /^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(header) &&
        path && isIssueMaintenanceDocumentPath(path),
      "自动合并首期仅支持修改现有的普通 Markdown 文档，变更历史需人工核对。",
    );
    paths.push(path);
  }
  return paths;
}

function runSandbox(
  profile: string,
  source: string,
  env: NodeJS.ProcessEnv,
  command: string,
  signal: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  signal.throwIfAborted();
  return new Promise((accept, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", [
      "-p", profile, "/bin/sh", "-c",
      'printf "%s\\n" "$1"; exec /bin/sh -c "$2"',
      "keyline-verifier", sandboxReady, command,
    ], { cwd: source, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const kill = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* the process group has exited */ }
    };
    const stop = () => {
      kill();
      reject(new Error("定向回归已中止，需人工核对。"));
    };
    const timeout = setTimeout(() => {
      kill();
      reject(new Error("定向回归超时，需人工核对。"));
    }, 60_000);
    signal.addEventListener("abort", stop, { once: true });
    const checkOutput = () => {
      if (stdout.length + stderr.length <= 128 * 1024) return;
      kill();
      reject(new Error("定向回归输出超过限制，需人工核对。"));
    };
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      stdout += data;
      checkOutput();
    });
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      stderr += data;
      checkOutput();
    });
    child.once("error", () => reject(new Error("无法启动定向回归沙箱，需人工核对。")));
    child.once("close", (code) => {
      kill();
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      accept({ code, stdout, stderr });
    });
  });
}

type GitReader = (args: string[], input?: string, env?: NodeJS.ProcessEnv) => Promise<Buffer>;
const gitText = async (git: GitReader, ...args: string[]) => decoder.decode(await git(args)).trim();

function verifyInputs(testCommand: string, guard: () => void, signal: AbortSignal) {
  check(testCommand.trim() && testCommand.length <= 500 && !/[\r\n\0]/.test(testCommand), "未配置有效的固定定向回归命令。");
  check(isMacOsSandboxAvailable(), "当前系统缺少定向回归沙箱，需人工核对。");
  guard();
  signal.throwIfAborted();
}

async function withVerificationGit<T>(
  workspace: DeliveryWorkspace,
  checkedOutHead: string,
  signal: AbortSignal,
  use: (git: GitReader, repositoryGit: GitReader, scratch: string, assertCheckout: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const executable = gitPaths.find(existsSync);
  check(executable, "缺少受信 Git 执行文件，需人工核对。");
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "keyline-maintenance-")));
  try {
    const scratchGit = join(scratch, "git");
    const gitAt = async (cwd: string, args: string[], input?: string, extraEnv?: NodeJS.ProcessEnv) => {
      try {
        return await new Promise<Buffer>((accept, reject) => {
          const child = execFile(executable, [
            "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args,
          ], {
            cwd, env: { ...commandEnv(scratch, scratch), ...extraEnv }, encoding: "buffer",
            timeout: args.includes("fetch") ? 60_000 : 20_000, maxBuffer: maxSnapshotBytes, signal,
          }, (error, stdout) => error ? reject(error) : accept(stdout));
          child.stdin?.on("error", reject);
          child.stdin?.end(input);
        });
      } catch {
        signal.throwIfAborted();
        throw new Error("定向回归的 Git 核验失败（" + args[0] + "），需人工核对。");
      }
    };
    const repositoryGit: GitReader = (args, input) => gitAt(workspace.directory, args, input);
    const parsePath = (...args: string[]) => gitText(repositoryGit, "rev-parse", "--path-format=absolute", ...args);
    const [initialCommon, objectFormat] = await Promise.all([parsePath("--git-common-dir"), parsePath("--show-object-format")]);
    const common = await realpath(initialCommon);
    check(objectFormat === "sha1" || objectFormat === "sha256", "无法核对仓库的 Git 对象格式。");
    const objects = await realpath(join(common, "objects"));

    // Read and write immutable objects through a private Git directory with no
    // repository config, templates, attributes, transport rewrites or hooks.
    await gitAt(scratch, ["init", "--bare", "--template=", "--object-format=" + objectFormat, scratchGit]);
    await mkdir(join(scratchGit, "info"), { recursive: true, mode: 0o700 });
    await writeFile(join(scratchGit, "info", "attributes"), "* !merge !filter !diff\n", { flag: "wx", mode: 0o600 });
    const git: GitReader = (args, input, env) => gitAt(scratchGit, args, input, { ...env, GIT_OBJECT_DIRECTORY: objects });
    const branchRef = "refs/heads/" + workspace.branch;
    await git(["check-ref-format", branchRef]);
    await git(["update-ref", "--no-deref", "HEAD", checkedOutHead]);
    const assertCheckout = async () => {
      const [root, head, branch, candidateCommon, sourceCommon, index] = await Promise.all([
        parsePath("--show-toplevel"),
        gitText(repositoryGit, "rev-parse", "HEAD"),
        gitText(repositoryGit, "branch", "--show-current"),
        parsePath("--git-common-dir"),
        gitAt(workspace.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        parsePath("--git-path", "index"),
      ]);
      check(
        root === workspace.directory && root === resolve(root) && root === await realpath(root) &&
          head === checkedOutHead && branch === workspace.branch &&
          await realpath(candidateCommon) === common && await realpath(decoder.decode(sourceCommon).trim()) === common,
        "修复分支、候选提交或工作区发生变化，需人工核对。",
      );
      // Use the real index with private config. In particular, checking for
      // dirty files must not run clean filters from the worktree's config.
      const status = await gitAt(scratchGit, [
        "--work-tree=" + root, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all",
      ], undefined, { GIT_OBJECT_DIRECTORY: objects, GIT_INDEX_FILE: index });
      check(!decoder.decode(status).trim(), "修复分支、候选提交或工作区发生变化，需人工核对。");
    };
    await assertCheckout();
    return await use(git, repositoryGit, scratch, assertCheckout);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function exportTree(git: GitReader, sha: string, source: string) {
  const listing = decoder.decode(await git(["ls-tree", "-rz", "--full-tree", sha])).split("\0").filter(Boolean);
  const paths = new Map<string, string>();
  const entries = listing.map((line) => {
    const entry = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(line);
    check(entry && shaPattern.test(entry[2]) && safeTreePath(entry[3]), "定向回归仅支持由普通文件组成的提交快照。");
    const [, mode, blob, path] = entry;
    for (let prefix = path; prefix !== "."; prefix = dirname(prefix)) {
      const key = prefix.normalize("NFC").toLowerCase();
      check(!paths.has(key) || paths.get(key) === prefix, "提交快照含有重复路径，需人工核对。");
      paths.set(key, prefix);
    }
    return { mode, blob, path };
  });
  // A separate object request for each batch keeps Git attributes, checkout filters,
  // worktree configuration and repository metadata out of the test directories.
  let remaining = maxSnapshotBytes;
  for (let offset = 0; offset < entries.length; offset += 64) {
    const batch = entries.slice(offset, offset + 64);
    const data = await git(["cat-file", "--batch-command"],
      batch.map(({ blob }) => "contents " + blob + "\n").join(""));
    let position = 0;
    for (const { mode, blob, path } of batch) {
      const newline = data.indexOf(10, position);
      const header = newline < 0 ? [] : data.toString("ascii", position, newline).split(" ");
      const size = Number(header[2]);
      check(
        header[0] === blob && header[1] === "blob" && /^\d+$/.test(header[2] ?? "") &&
          Number.isSafeInteger(size) && size <= remaining && data[newline + 1 + size] === 10,
        "提交快照的文件内容无法核对或超过限制。",
      );
      remaining -= size;
      const file = join(source, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data.subarray(newline + 1, newline + 1 + size), {
        flag: "wx", mode: mode === "100755" ? 0o500 : 0o400,
      });
      position = newline + size + 2;
    }
    check(position === data.length, "提交快照的文件边界无法核对。");
  }
}

export async function verifyIssueMaintenance(
  workspace: DeliveryWorkspace,
  baseSha: string,
  headSha: string,
  testCommand: string,
  guard: () => void,
  signal: AbortSignal,
): Promise<string[]> {
  check(shaPattern.test(baseSha) && shaPattern.test(headSha) && baseSha !== headSha, "定向回归需要确切且不同的基线和候选提交。");
  verifyInputs(testCommand, guard, signal);
  return withVerificationGit(workspace, headSha, signal, async (git, _, scratch, assertCheckout) => {
    await verifyOriginalHistory(git, baseSha, headSha);
    const changed = await changedDocuments(git, baseSha, headSha);
    check(changed.length, "修复没有定向回归可验证的改动。");
    await runRegression(git, scratch, baseSha, headSha, testCommand, guard, signal);
    await assertCheckout();
    guard();
    signal.throwIfAborted();
    return changed;
  });
}

async function verifyOriginalHistory(git: GitReader, baseSha: string, headSha: string) {
  check(await gitText(git, "rev-parse", "--verify", baseSha + "^{commit}") === baseSha, "无法核对定向回归基线。");
  await git(["merge-base", "--is-ancestor", baseSha, headSha]);
  const range = baseSha + ".." + headSha;
  check(!(await gitText(git, "rev-list", "--merges", range)), "包含合并提交的修复需要人工核对。");
  diffPaths(await git(["log", "--raw", "--format=", "--no-renames", "-z", range]));
}

async function changedDocuments(git: GitReader, baseSha: string, headSha: string) {
  return diffPaths(await git(["diff", "--raw", "--no-renames", "-z", baseSha, headSha]));
}

async function runRegression(
  git: GitReader, scratch: string, baseSha: string, headSha: string,
  testCommand: string, guard: () => void, signal: AbortSignal,
) {
  for (const [kind, sha, expectedCode] of [["基线", baseSha, 1], ["候选", headSha, 0]] as const) {
    guard();
    signal.throwIfAborted();
    const run = await mkdtemp(join(scratch, "run-"));
    const source = join(run, "source");
    const home = join(run, "home");
    const temp = join(run, "tmp");
    await Promise.all([source, home, temp].map((dir) => mkdir(dir, { mode: 0o700 })));
    await exportTree(git, sha, source);
    guard();
    const profile = buildMacOsSeatbeltProfile({
      safetyMode: "readonly",
      allowedWriteDirs: [home, temp],
      allowedReadDataPaths: [
        source, home, temp, "/bin", "/usr/bin", "/usr/lib", "/usr/share", "/System/Library", "/dev/null", "/dev/urandom",
      ],
      allowedExecutables: testPaths,
      networkPolicy: "deny",
    }) + "(deny mach-lookup)\n(deny ipc-posix-shm*)\n(deny ipc-posix-sem*)\n(deny signal)\n";
    const { code, stdout, stderr } = await runSandbox(profile, source, commandEnv(home, temp), testCommand, signal);
    const [ready, ...output] = stdout.split("\n");
    check(ready === sandboxReady, "定向回归沙箱未成功启动，需人工核对。");
    const redMarkers = output.filter((line) => line === regressionFailed).length;
    check(
      code === expectedCode && !stderr.trim() && redMarkers === expectedCode,
      kind + "未得到预期定向回归结果（退出状态 " + (code ?? "中断") + "），需人工核对。",
    );
  }
}

export async function prepareIssueMaintenanceRebaseline(
  workspace: DeliveryWorkspace,
  publicRepository: string,
  oldBaseSha: string,
  oldHeadSha: string,
  newBaseSha: string,
  expectedFiles: string[],
  testCommand: string,
  guard: () => void,
  signal: AbortSignal,
  checkedOutHeadSha = oldHeadSha,
): Promise<string> {
  const baseRef = "refs/heads/" + workspace.baseBranch;
  check(
    [oldBaseSha, oldHeadSha, newBaseSha, checkedOutHeadSha].every((sha) => shaPattern.test(sha)) &&
      newBaseSha !== oldBaseSha && oldHeadSha !== oldBaseSha,
    "更新基线需要确切且不同的公开基线和已验证修复提交。",
  );
  const scope = new Set(expectedFiles);
  check(scope.size && scope.size === expectedFiles.length && expectedFiles.every(isIssueMaintenanceDocumentPath),
    "无法核对原修复的 Markdown 文件范围。");
  const assertScope = async (git: GitReader, base: string, head: string) => {
    const files = await changedDocuments(git, base, head);
    check(files.length === scope.size && files.every((file) => scope.has(file)),
      "候选提交的改动范围与原修复不一致，需人工核对。");
  };
  const retainedRef = (sha: string) => "refs/keyline/issue-maintenance/" + workspace.branch + "/" + sha;
  verifyInputs(testCommand, guard, signal);
  return withVerificationGit(workspace, checkedOutHeadSha, signal, async (git, repositoryGit, scratch, assertCheckout) => {
    await git(["check-ref-format", baseRef]);
    if (checkedOutHeadSha === oldHeadSha) {
      await verifyOriginalHistory(git, oldBaseSha, oldHeadSha);
    } else {
      check(await gitText(repositoryGit, "for-each-ref", "--format=%(objectname)", retainedRef(oldHeadSha)) === oldHeadSha,
        "找不到上一次通过验证的候选提交，需人工核对。");
      const [, firstParent, previousBase, ...otherParents] = (await gitText(git, "rev-list", "--parents", "-n", "1", oldHeadSha)).split(" ");
      check(firstParent && previousBase === oldBaseSha && !otherParents.length,
        "上一次候选提交与原基线不一致，需人工核对。");
      await git(["merge-base", "--is-ancestor", checkedOutHeadSha, firstParent]);
    }
    await assertScope(git, oldBaseSha, oldHeadSha);

    if (decoder.decode(await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], newBaseSha + "\n")).trim()
      !== newBaseSha + " commit") {
      guard();
      const fetchedBase = "refs/keyline/public-base";
      await git([
        "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
        "fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules",
        "--no-update-shallow", "--negotiation-tip=" + oldBaseSha, publicRepository, baseRef + ":" + fetchedBase,
      ]);
      check(await gitText(git, "rev-parse", "--verify", fetchedBase + "^{commit}") === newBaseSha,
        "公开目标分支在获取期间再次变化，需重新核对基线。");
    }
    await git(["merge-base", "--is-ancestor", oldBaseSha, newBaseSha]);
    guard();
    const tree = await gitText(git, "merge-tree", "--write-tree", "--no-messages", oldHeadSha, newBaseSha).catch(() => {
      signal.throwIfAborted();
      throw new Error("修复无法干净合并到最新公开基线，需人工核对。");
    });
    check(shaPattern.test(tree), "无法确认更新基线后的合并树。");
    await assertScope(git, newBaseSha, tree);
    const timestamp = await gitText(git, "show", "-s", "--format=%ct", newBaseSha);
    check(/^\d+$/.test(timestamp), "无法核对公开基线的提交时间。");
    const date = "@" + timestamp + " +0000";
    const head = decoder.decode(await git([
      "-c", "user.name=Keyline Issue Maintenance", "-c", "user.email=keyline-maintenance@users.noreply.github.com",
      "commit-tree", tree, "-p", oldHeadSha, "-p", newBaseSha,
      "-m", "Merge public " + workspace.baseBranch + " into the verified Issue fix",
    ], undefined, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })).trim();
    check(shaPattern.test(head), "无法确认更新基线后的候选提交。");
    await runRegression(git, scratch, newBaseSha, head, testCommand, guard, signal);
    await assertCheckout();
    guard();
    signal.throwIfAborted();
    // Keep the exact verified commit reachable after a restart or local GC.
    // The branch verification and private ref update are one ref transaction.
    await repositoryGit(["update-ref", "--stdin"],
      "verify refs/heads/" + workspace.branch + " " + checkedOutHeadSha + "\n" +
      "update " + retainedRef(head) + " " + head + "\n");
    return head;
  });
}
