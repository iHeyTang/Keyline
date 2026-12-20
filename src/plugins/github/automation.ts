import type { PlatformEndpoint, SignalSourceConfig } from "../../../packages/agent/protocol.ts";
import { tr } from "../../shared/i18n.ts";
import { watcherAccounts } from "./watcher.ts";

export function repositoryAccount(source: SignalSourceConfig | undefined, endpoints: readonly PlatformEndpoint[]) {
  const enabled = watcherAccounts(endpoints);
  const id = source?.kind === "github_repo" ? source.endpointId : "";
  return id ? enabled.find(ep => ep.id === id) : enabled.length === 1 ? enabled[0] : undefined;
}

export const repositoryActivity = {
  kind: "github_repo" as const,
  label: () => tr("GitHub 仓库动态", "GitHub Repository Activity"),
  inspiration: () => tr("GitHub 仓库有新 Issue 时自动分析根因并整理修复建议",
    "When a new GitHub Issue is opened, analyze the root cause and draft fix recommendations"),
  titleHint: (source: SignalSourceConfig) => source.kind === "github_repo" ? source.repo : "",
  hasAdvanced: (_source?: SignalSourceConfig) => false,
  validate(source?: SignalSourceConfig, endpoints: readonly PlatformEndpoint[] = []) {
    if (source?.kind !== "github_repo" || !/^[\w.-]+\/[\w.-]+$/.test(source.repo?.trim() || "")) {
      return tr("请填写 GitHub 仓库（如 owner/repo）。", "Enter the GitHub repository as owner/repo.");
    }
    return repositoryAccount(source, endpoints) ? null : tr("请选择已启用的 GitHub 账号。", "Select an enabled GitHub account.");
  },
  build(source: SignalSourceConfig | undefined, pollIntervalSec: number, seedExisting: boolean,
    endpoints: readonly PlatformEndpoint[] = []): SignalSourceConfig {
    const value = source?.kind === "github_repo" ? source : undefined;
    return {
      ...value, kind: "github_repo", repo: value?.repo?.trim() || "",
      endpointId: repositoryAccount(value, endpoints)?.id ?? "",
      events: value?.events ?? ["issues_opened", "pr_opened", "issue_comments", "pr_comments"],
      pollIntervalSec: Math.max(60, pollIntervalSec), seedExisting,
    };
  },
};
