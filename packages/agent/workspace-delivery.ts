import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isGitWorkingDir } from "./workspace-diff.ts";

import { inspectRepositoryDelivery } from "./connectors/plugins/repository-delivery.ts";
export {
  createWorkspacePullRequest, detectGitRemoteProvider, normalizeCiCheckState, inspectWorkspaceCiChecks,
  type WorkspaceCiCheckItem, type WorkspaceCiChecksResult, type WorkspaceCreatePrResult,
} from "./connectors/plugins/repository-delivery.ts";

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

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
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
  const { git, canCreatePr, canCheckCi } = await inspectRepositoryDelivery(effectiveDir, gitCwd);
  return {
    profileKind: "code_repo",
    panelTitle: "草稿改动与交付",
    applyButtonLabel: "应用到原目录",
    workspacePath: ws && existsSync(ws) ? realpathSafe(ws) : undefined,
    targetDir: target && existsSync(target) ? realpathSafe(target) : undefined,
    git,
    capabilities: {
      canOpenFolder: true,
      canOpenTerminal: true,
      canCreateBranch: true,
      canCreatePr,
      canCheckCi,
    },
  };
}
