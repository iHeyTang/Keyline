import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { isGitWorkingDir } from "./workspace-diff.ts";

const execFileAsync = promisify(execFile);

export type WorkspaceDeliveryProfileKind = "code_repo" | "document_folder";

export interface WorkspaceGitDeliveryInfo {
  currentBranch?: string;
  remoteUrl?: string;
  remoteProvider?: "github" | "gitlab" | "other";
  ghAvailable: boolean;
  prUrl?: string;
  prNumber?: number;
  prTitle?: string;
}

export interface WorkspaceDeliveryProfile {
  profileKind: WorkspaceDeliveryProfileKind;
  panelTitle: string;
  applyButtonLabel: string;
  workspacePath?: string;
  targetDir?: string;
  git?: WorkspaceGitDeliveryInfo;
  capabilities: {
    canOpenFolder: boolean;
    canOpenTerminal: boolean;
    canCreateBranch: boolean;
    canCreatePr: boolean;
    canCheckCi: boolean;
  };
}

export interface WorkspaceCreatePrResult {
  branchName: string;
  prUrl: string;
  prNumber?: number;
  alreadyExisted?: boolean;
}

export interface WorkspaceCiCheckItem {
  name: string;
  state: "pass" | "fail" | "pending" | "neutral";
  rawState: string;
  link?: string;
  workflow?: string;
}

export interface WorkspaceCiChecksResult {
  ok: boolean;
  branchOrPr: string;
  prUrl?: string;
  checks: WorkspaceCiCheckItem[];
  passedCount: number;
  failedCount: number;
  pendingCount: number;
  failureLogExcerpt?: string;
  message?: string;
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

async function runCmd(
  bin: string,
  args: string[],
  cwd: string,
  timeout = 10_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trim() : "",
      stderr: typeof e.stderr === "string" ? e.stderr.trim() : (e.message ?? ""),
    };
  }
}

export function detectGitRemoteProvider(remoteUrl?: string): "github" | "gitlab" | "other" | undefined {
  if (!remoteUrl?.trim()) return undefined;
  const lower = remoteUrl.toLowerCase();
  if (lower.includes("github.com")) return "github";
  if (lower.includes("gitlab.com") || lower.includes("gitlab.")) return "gitlab";
  return "other";
}

/**
 * Detect whether a task workspace is a programmer's Git repository or a general
 * document/business folder, adapting delivery and takeover actions progressively
 * without exposing Git/PR/Terminal jargon to non-technical users.
 */
export async function inspectWorkspaceDeliveryProfile(params: {
  workspaceDir?: string;
  targetDir?: string;
}): Promise<WorkspaceDeliveryProfile> {
  const ws = params.workspaceDir?.trim() || undefined;
  const target = params.targetDir?.trim() || undefined;
  const effectiveDir = (ws && existsSync(ws))
    ? realpathSafe(ws)
    : (target && existsSync(target))
      ? realpathSafe(target)
      : undefined;

  if (!effectiveDir) {
    return {
      profileKind: "document_folder",
      panelTitle: "草稿变动与交付",
      applyButtonLabel: "应用到原文件夹",
      workspacePath: ws,
      targetDir: target,
      capabilities: {
        canOpenFolder: false,
        canOpenTerminal: false,
        canCreateBranch: false,
        canCreatePr: false,
        canCheckCi: false,
      },
    };
  }

  const isGit = await isGitWorkingDir(effectiveDir);
  if (!isGit) {
    return {
      profileKind: "document_folder",
      panelTitle: "草稿变动与交付",
      applyButtonLabel: "应用到原文件夹",
      workspacePath: ws && existsSync(ws) ? realpathSafe(ws) : undefined,
      targetDir: target && existsSync(target) ? realpathSafe(target) : undefined,
      capabilities: {
        canOpenFolder: true,
        canOpenTerminal: false,
        canCreateBranch: false,
        canCreatePr: false,
        canCheckCi: false,
      },
    };
  }

  const gitCwd = target && existsSync(target) ? realpathSafe(target) : effectiveDir;
  const [branchRes, remoteRes, ghRes] = await Promise.all([
    runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], effectiveDir, 4_000),
    runCmd("git", ["remote", "get-url", "origin"], gitCwd, 4_000),
    runCmd("gh", ["--version"], gitCwd, 3_000),
  ]);

  const currentBranch = branchRes.ok && branchRes.stdout && branchRes.stdout !== "HEAD"
    ? branchRes.stdout
    : undefined;
  const remoteUrl = remoteRes.ok ? remoteRes.stdout : undefined;
  const remoteProvider = detectGitRemoteProvider(remoteUrl);
  const ghAvailable = ghRes.ok;

  let prUrl: string | undefined;
  let prNumber: number | undefined;
  let prTitle: string | undefined;
  if (ghAvailable && remoteProvider === "github" && currentBranch) {
    const prView = await runCmd("gh", ["pr", "view", currentBranch, "--json", "url,number,title"], gitCwd, 5_000);
    if (prView.ok && prView.stdout) {
      try {
        const parsed = JSON.parse(prView.stdout) as { url?: string; number?: number; title?: string };
        if (parsed.url) prUrl = parsed.url;
        if (typeof parsed.number === "number") prNumber = parsed.number;
        if (parsed.title) prTitle = parsed.title;
      } catch { /* ignore */ }
    }
  }

  return {
    profileKind: "code_repo",
    panelTitle: "草稿改动与交付",
    applyButtonLabel: "应用到原目录",
    workspacePath: ws && existsSync(ws) ? realpathSafe(ws) : undefined,
    targetDir: target && existsSync(target) ? realpathSafe(target) : undefined,
    git: {
      currentBranch,
      remoteUrl,
      remoteProvider,
      ghAvailable,
      prUrl,
      prNumber,
      prTitle,
    },
    capabilities: {
      canOpenFolder: true,
      canOpenTerminal: true,
      canCreateBranch: true,
      canCreatePr: ghAvailable && remoteProvider === "github",
      canCheckCi: ghAvailable && remoteProvider === "github",
    },
  };
}

export async function createWorkspacePullRequest(params: {
  repoDir: string;
  branchName: string;
  title: string;
  body?: string;
  baseBranch?: string;
}): Promise<WorkspaceCreatePrResult> {
  const { repoDir, branchName, title, body, baseBranch } = params;
  if (!repoDir || !existsSync(repoDir)) {
    throw new Error("仓库目录不存在，无法创建 PR。");
  }
  const cleanBranch = branchName.trim();
  if (!/^[a-zA-Z0-9._/-]{2,80}$/.test(cleanBranch) || cleanBranch.includes("..") || cleanBranch.startsWith("-")) {
    throw new Error("分支名格式不合法。");
  }

  const pushRes = await runCmd("git", ["push", "-u", "origin", cleanBranch], repoDir, 30_000);
  if (!pushRes.ok) {
    throw new Error(`推送分支到远端失败：${pushRes.stderr || pushRes.stdout || "请检查 Git 远端权限。"}`);
  }

  const existing = await runCmd("gh", ["pr", "view", cleanBranch, "--json", "url,number"], repoDir, 8_000);
  if (existing.ok && existing.stdout) {
    try {
      const parsed = JSON.parse(existing.stdout) as { url?: string; number?: number };
      if (parsed.url) {
        return {
          branchName: cleanBranch,
          prUrl: parsed.url,
          ...(typeof parsed.number === "number" ? { prNumber: parsed.number } : {}),
          alreadyExisted: true,
        };
      }
    } catch { /* continue to create */ }
  }

  const args = [
    "pr", "create",
    "--head", cleanBranch,
    "--title", title.trim() || `feat: ${cleanBranch}`,
    "--body", body?.trim() || "Created from Keyline workspace delivery.",
  ];
  if (baseBranch?.trim()) {
    args.push("--base", baseBranch.trim());
  }
  const createRes = await runCmd("gh", args, repoDir, 25_000);
  if (!createRes.ok) {
    throw new Error(`创建 Pull Request 失败：${createRes.stderr || createRes.stdout || "请先确认已通过 gh auth login 登录 GitHub。"}`);
  }
  const urlMatch = (createRes.stdout + "\n" + createRes.stderr).match(/https?:\/\/\S+\/pull\/(\d+)/);
  const prUrl = urlMatch?.[0] ?? createRes.stdout.split(/\r?\n/).find((l) => /^https?:\/\//.test(l.trim())) ?? "";
  const prNumber = urlMatch?.[1] ? Number(urlMatch[1]) : undefined;
  if (!prUrl) {
    throw new Error("PR 已创建但未能解析链接，请前往 GitHub 查看。");
  }
  return {
    branchName: cleanBranch,
    prUrl,
    ...(prNumber ? { prNumber } : {}),
  };
}

export function normalizeCiCheckState(bucket?: string, state?: string): WorkspaceCiCheckItem["state"] {
  const b = (bucket || state || "").toLowerCase();
  if (b === "pass" || b === "success" || b === "completed") return "pass";
  if (b === "fail" || b === "failure" || b === "error" || b === "timed_out" || b === "cancelled") return "fail";
  if (b === "pending" || b === "in_progress" || b === "queued" || b === "expected") return "pending";
  return "neutral";
}

export async function inspectWorkspaceCiChecks(params: {
  repoDir: string;
  branchOrPr: string;
}): Promise<WorkspaceCiChecksResult> {
  const { repoDir, branchOrPr } = params;
  const cleanRef = branchOrPr.trim();
  if (!repoDir || !existsSync(repoDir) || !cleanRef) {
    return {
      ok: false,
      branchOrPr: cleanRef,
      checks: [],
      passedCount: 0,
      failedCount: 0,
      pendingCount: 0,
      message: "缺少有效的仓库目录或分支/PR 标识。",
    };
  }

  const [viewRes, checksRes] = await Promise.all([
    runCmd("gh", ["pr", "view", cleanRef, "--json", "url"], repoDir, 8_000),
    runCmd("gh", ["pr", "checks", cleanRef, "--json", "name,state,bucket,link,workflow"], repoDir, 12_000),
  ]);

  let prUrl: string | undefined;
  if (viewRes.ok && viewRes.stdout) {
    try {
      prUrl = (JSON.parse(viewRes.stdout) as { url?: string }).url;
    } catch { /* ignore */ }
  }

  const rawJson = checksRes.stdout || "";
  if (!rawJson.startsWith("[")) {
    return {
      ok: false,
      branchOrPr: cleanRef,
      prUrl,
      checks: [],
      passedCount: 0,
      failedCount: 0,
      pendingCount: 0,
      message: checksRes.stderr || "未检测到关联 PR 的 CI 检查记录。",
    };
  }

  let parsed: Array<{ name?: string; state?: string; bucket?: string; link?: string; workflow?: string }> = [];
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = [];
  }

  const checks: WorkspaceCiCheckItem[] = parsed.map((row) => ({
    name: row.name || row.workflow || "Check",
    state: normalizeCiCheckState(row.bucket, row.state),
    rawState: row.bucket || row.state || "unknown",
    ...(row.link ? { link: row.link } : {}),
    ...(row.workflow ? { workflow: row.workflow } : {}),
  }));

  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  for (const c of checks) {
    if (c.state === "pass") passedCount += 1;
    else if (c.state === "fail") failedCount += 1;
    else if (c.state === "pending") pendingCount += 1;
  }

  let failureLogExcerpt: string | undefined;
  if (failedCount > 0) {
    const failed = checks.find((c) => c.state === "fail");
    const runIdMatch = failed?.link?.match(/\/actions\/runs\/(\d+)/);
    if (runIdMatch?.[1]) {
      const logRes = await runCmd("gh", ["run", "view", runIdMatch[1], "--log-failed"], repoDir, 12_000);
      const text = (logRes.stdout || logRes.stderr || "").trim();
      if (text) {
        failureLogExcerpt = text.length > 3_200 ? `…\n${text.slice(-3_200)}` : text;
      }
    }
  }

  return {
    ok: true,
    branchOrPr: cleanRef,
    prUrl,
    checks,
    passedCount,
    failedCount,
    pendingCount,
    ...(failureLogExcerpt ? { failureLogExcerpt } : {}),
  };
}
