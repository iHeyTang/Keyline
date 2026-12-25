import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { buildEnhancedShellEnv } from "./runtime-adapter.ts";
import { localProcessEnv } from "./pi-process.ts";

const execute = promisify(execFile);
type Guard = () => void;

function normalizeLocalPathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameLocalPath(a: string, b: string): boolean {
  return normalizeLocalPathForCompare(a) === normalizeLocalPathForCompare(b);
}

function isPathInsideDir(child: string, dir: string): boolean {
  const normDir = normalizeLocalPathForCompare(dir);
  const normChild = normalizeLocalPathForCompare(child);
  const suffix = process.platform === "win32" ? "\\" : "/";
  const prefix = normDir.endsWith(suffix) ? normDir : normDir + suffix;
  return normChild.startsWith(prefix);
}

function minimalLocalEnv(homeDir: string): NodeJS.ProcessEnv {
  if (process.platform === "win32") {
    return {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
      TEMP: process.env.TEMP ?? homeDir,
      TMP: process.env.TMP ?? homeDir,
    };
  }
  return { PATH: "/usr/bin:/bin", HOME: homeDir };
}

export function requireDelivery(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function runGit(w: DeliveryWorkspace, cwd: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = w.localOnly ? {
    ...minimalLocalEnv(w.cwd),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  } : buildEnhancedShellEnv({ GIT_TERMINAL_PROMPT: "0" });
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  const result = await execute(
    "git",
    ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
    {
      cwd,
      env,
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 2_000_000,
    },
  ).catch(() => {
    throw new Error("Git " + args[0] + " 失败，请检查本地仓库、提交身份和分支状态。");
  });
  return result.stdout.trimEnd();
}

export interface DeliveryWorkspace {
  cwd: string;
  directory: string;
  branch: string;
  baseBranch: string;
  startSha?: string;
  localOnly?: boolean;
}

async function verifyDirectory(w: DeliveryWorkspace) {
  const {cwd, directory, branch} = w;
  const git = runGit.bind(null, w);
  requireDelivery(
    existsSync(directory) && sameLocalPath(realpathSync(directory), directory),
    "独立工作区已移动或不可用。",
  );
  const common = (dir: string) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  requireDelivery(
    sameLocalPath(realpathSync(await common(cwd)), realpathSync(await common(directory))) &&
      sameLocalPath(realpathSync(await git(directory, "rev-parse", "--show-toplevel")), directory) &&
      (await git(directory, "branch", "--show-current")) === branch,
    "工作区、仓库或专用分支已切换。",
  );
}

// The target is always the origin branch pinned by the local owner, never the
// currently checked out branch or a branch mentioned in an external message.
export async function prepareDeliveryWorkspace(w: DeliveryWorkspace, guard: Guard) {
  const { cwd, directory, branch, baseBranch } = w;
  const git = runGit.bind(null, w);
  guard();
  let expected = w.startSha;
  if (!expected) {
    await git(cwd, "check-ref-format", "--branch", baseBranch);
    guard();
    await git(cwd, "fetch", "--no-tags", "origin", "refs/heads/" + baseBranch);
    // Verify the exact remote ref even when FETCH_HEAD is shared by simultaneous worktrees.
    const sha = (await git(cwd, "ls-remote", "--exit-code", "origin", "refs/heads/" + baseBranch)).split(/\s/)[0];
    requireDelivery(/^[a-f0-9]{40,64}$/.test(sha), "无法确认目标分支。");
    expected = sha;
  }
  if (!existsSync(directory)) {
    requireDelivery(!w.startSha, "原修复工作区已移除，请人工核对。");
    guard();
    mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
    requireDelivery(sameLocalPath(realpathSync(dirname(directory)), dirname(directory)), "工作区目录已重定向。");
    await git(cwd, "worktree", "add", "-b", branch, directory, expected);
  }
  await verifyDirectory(w);
  guard();
  const head = await git(directory, "rev-parse", "HEAD");
  requireDelivery(head === expected, "修复分支已被其他操作修改，请核对。");
  requireDelivery(!(await git(directory, "status", "--porcelain")), "修复工作区中已有其他改动。");
  return head;
}

export async function deliveryCandidate(w: DeliveryWorkspace) {
  await verifyDirectory(w);
  return runGit(w, w.directory, "rev-parse", "HEAD");
}

export async function verifyDeliveryCommit(
  w: DeliveryWorkspace,
  previous: string,
  candidate: string,
  testCommand: string,
  guard: Guard,
  signal: AbortSignal,
) {
  const { directory } = w;
  const git = runGit.bind(null, w);
  await verifyDirectory(w);
  const clean = async () =>
    requireDelivery(!(await git(directory, "status", "--porcelain")), "存在未提交的改动，请提交到本次任务分支后重试。");
  await clean();
  const head = await git(directory, "rev-parse", "HEAD");
  requireDelivery(head === candidate, "待交付提交已变更，请人工核对。");
  requireDelivery(previous !== head && /^[a-f0-9]{40,64}$/.test(previous), "没有新提交，已暂停推送。");
  await git(directory, "merge-base", "--is-ancestor", previous, head);
  requireDelivery(
    !(await git(directory, "rev-list", "--merges", previous + ".." + head)),
    "自动交付分支不能包含合并提交。",
  );
  const changed = (await git(directory, "diff", "--no-renames", "--name-only", "-z", previous, head))
    .split("\0")
    .filter(Boolean);
  // Inspect every commit that would become reachable, including files added
  // and subsequently removed before the final tree.
  const history = (
    await git(directory, "log", "--format=", "--no-renames", "--name-only", "-z", previous + ".." + head)
  )
    .split("\0")
    .filter(Boolean);
  requireDelivery(
    changed.length &&
      !history.some((path) => /(^|\/)(\.env(\.|$)|\.github\/workflows\/|\.ssh\/)|\.(key|pem)$/i.test(path)),
    "没有可交付改动，或涉及需人工审查的工作流和密钥文件。",
  );
  guard();
  // Only the literal test command from the local confirmation is executed. Do not
  // render templates, inherit the model's environment, or put test output in notices.
  const env = w.localOnly ? minimalLocalEnv(directory) : localProcessEnv(buildEnhancedShellEnv());
  const windows = process.platform === "win32";
  const options = windows ? ["/d", "/s", "/c", testCommand] : ["-c", testCommand];
  await execute(windows ? "cmd.exe" : "/bin/sh", options, {
    cwd: directory,
    env: { ...env, CI: "true", GIT_TERMINAL_PROMPT: "0" },
    windowsHide: true,
    timeout: 600_000,
    signal,
    maxBuffer: 8_388_608,
  }).catch((error: { code?: unknown }) => {
    throw new Error(
      "项目测试未通过或超时（" + String(error.code ?? "中断") + "），未推送。请核对测试命令、依赖和修复内容。",
    );
  });
  guard();
  await verifyDirectory(w);
  requireDelivery((await git(directory, "rev-parse", "HEAD")) === head, "测试后提交已变更，请重新验证。");
  await clean();
  return head;
}

// A workspace-only engine can supply the paths it edited. Only literal paths
// inside the pinned checkout are staged. Never sweep an agent's whole workspace.
export async function commitDeliveryFiles(w: DeliveryWorkspace, files: unknown, number: number, guard: Guard) {
  checkPaths(files);
  const dir = w.directory;
  const git = runGit.bind(null, w);
  await verifyDirectory(w);
  requireDelivery((await git(dir, "rev-parse", "HEAD")) === w.startSha, "文件提交前分支已变化。");
  requireDelivery(!(await git(dir, "diff", "--cached", "--name-only")), "工作区已有暂存内容，请人工核对。");
  for (const path of files) {
    const full = resolve(dir, path);
    requireDelivery(
      sameLocalPath(realpathSync(full), full) &&
        statSync(full).isFile() &&
        isPathInsideDir(full, dir),
      "只允许本任务工作区内的普通文件。",
    );
  }
  guard();
  await git(dir, "--literal-pathspecs", "add", "--", ...files);
  const staged = (await git(dir, "diff", "--cached", "--no-renames", "--name-only", "-z")).split("\0").filter(Boolean);
  requireDelivery(staged.length > 0 && staged.every((path) => files.includes(path)), "暂存文件与任务结果不符。");
  guard();
  await git(dir, "--literal-pathspecs", "commit", "-m", "Fix issue #" + number, "--", ...files);
}

function checkPaths(files: unknown): asserts files is string[] {
  requireDelivery(
    Array.isArray(files) &&
      files.length > 0 &&
      files.length <= 100 &&
      files.every(
        (file) =>
          typeof file === "string" &&
          file.length <= 500 &&
          !/(^|\/)\.|[\\:\x00-\x1f]|\.(key|pem)$|^\//i.test(file) &&
          file.split("/").every(Boolean),
      ),
    "请提供本次修改的相对文件路径，不能包含隐藏文件或私密文件。",
  );
}
