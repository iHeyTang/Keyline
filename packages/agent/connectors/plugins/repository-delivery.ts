import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {providers} from "../provider-runtime.ts";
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


function handler(name:string) {
  return providers.find(p=>typeof p.exports[name]==="function")?.exports[name];
}
function requireHandler(name:string) {
  const fn=handler(name);
  if(!fn) throw new Error("请先安装并启用支持此操作的仓库连接器插件。");
  return fn;
}
const runGit = promisify(execFile);
async function gitValue(cwd: string, args: string[]) {
  try {
    const result = await runGit("git", args, {cwd, timeout: 4000, windowsHide: true});
    return result.stdout.trim() || undefined;
  } catch { return undefined; }
}
export async function inspectRepositoryDelivery(dir:string,cwd:string): Promise<{git:WorkspaceGitDeliveryInfo; canCreatePr:boolean;canCheckCi:boolean}> {
  const inspect = handler("inspectRepositoryDelivery");
  if (inspect) return inspect(dir,cwd);
  const [currentBranch, remoteUrl] = await Promise.all([
    gitValue(dir, ["symbolic-ref", "--short", "HEAD"]),
    gitValue(cwd, ["remote", "get-url", "origin"]),
  ]);
  return {git:{currentBranch,remoteUrl,ghAvailable:false},canCreatePr:false,canCheckCi:false};
}
export function createWorkspacePullRequest(params:object):Promise<WorkspaceCreatePrResult>{
  return requireHandler("createWorkspacePullRequest")(params);
}
export function inspectWorkspaceCiChecks(params:object):Promise<WorkspaceCiChecksResult>{
  return requireHandler("inspectWorkspaceCiChecks")(params);
}
export function normalizeCiCheckState(bucket?:string,state?:string):WorkspaceCiCheckItem["state"]{
  return requireHandler("normalizeCiCheckState")(bucket,state);
}
export function detectGitRemoteProvider(remoteUrl?:string):WorkspaceGitDeliveryInfo["remoteProvider"]{
  return handler("detectGitRemoteProvider")?.(remoteUrl);
}
