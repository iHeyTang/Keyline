import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findRepositoryDeliveryExtension } from "../../plugins/plugin-extensions.ts";
import type { WorkspaceGitDeliveryInfo } from "../../workspace-delivery.ts";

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

const runGit = promisify(execFile);
async function gitValue(cwd: string, args: string[]) {
  try {
    const result = await runGit("git", args, { cwd, timeout: 4000, windowsHide: true });
    return result.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function detectGitRemoteProvider(remoteUrl?: string): WorkspaceGitDeliveryInfo["remoteProvider"] {
  const raw = remoteUrl?.trim().toLowerCase() ?? "";
  if (!raw) return undefined;
  if (raw.includes("github.com") || raw.includes("github.")) return "github";
  if (raw.includes("gitlab.com") || raw.includes("gitlab.")) return "gitlab";
  return "other";
}

export function normalizeCiCheckState(bucket?: string, state?: string): WorkspaceCiCheckItem["state"] {
  const b = (bucket ?? "").trim().toLowerCase();
  const s = (state ?? "").trim().toLowerCase();
  if (b === "pass" || s === "success" || s === "passed") return "pass";
  if (b === "fail" || b === "cancel" || s === "failure" || s === "failed" || s === "error" || s === "cancelled" || s === "timed_out") return "fail";
  if (b === "pending" || s === "pending" || s === "queued" || s === "in_progress" || s === "waiting") return "pending";
  return "neutral";
}

export async function inspectRepositoryDelivery(
  dir: string,
  cwd: string,
): Promise<{ git: WorkspaceGitDeliveryInfo; canCreatePr: boolean; canCheckCi: boolean }> {
  const ext = findRepositoryDeliveryExtension();
  if (ext?.host) {
    return ext.host.request("repository.inspectDelivery", { dir, cwd }, 20_000);
  }
  const [currentBranch, remoteUrl] = await Promise.all([
    gitValue(dir, ["symbolic-ref", "--short", "HEAD"]),
    gitValue(cwd, ["remote", "get-url", "origin"]),
  ]);
  return {
    git: { currentBranch, remoteUrl, remoteProvider: detectGitRemoteProvider(remoteUrl), ghAvailable: false },
    canCreatePr: false,
    canCheckCi: false,
  };
}

export async function createWorkspacePullRequest(params: object): Promise<WorkspaceCreatePrResult> {
  const ext = findRepositoryDeliveryExtension();
  if (!ext?.host) throw new Error("请先安装并启用支持此操作的仓库连接器插件。");
  return ext.host.request("repository.createPullRequest", { params }, 60_000);
}

export async function inspectWorkspaceCiChecks(params: object): Promise<WorkspaceCiChecksResult> {
  const ext = findRepositoryDeliveryExtension();
  if (!ext?.host) throw new Error("请先安装并启用支持此操作的仓库连接器插件。");
  return ext.host.request("repository.inspectCiChecks", { params }, 45_000);
}
