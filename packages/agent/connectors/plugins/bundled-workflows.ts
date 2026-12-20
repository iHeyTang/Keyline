import type { SignalFlowRule } from "../../protocol.ts";
import { feishuPollInterval, pollFeishuSource, type FeishuSignalDeps } from "./feishu-workflow.ts";
import { pollGitHubSource, type GitHubSignalDeps } from "./github-workflow.ts";

import { dispatchGitHubAction, type GitHubStagedDeps } from "./github-workflow.ts";
import { dispatchFeishuAction, type FeishuStagedDeps } from "./feishu-workflow.ts";
export type BundledSignalDeps = FeishuSignalDeps & GitHubSignalDeps;

export function bundledPollInterval(source: SignalFlowRule["source"]) {
  return source.kind === "github_repo" ? source.pollIntervalSec ?? 120 : feishuPollInterval(source);
}

export function bundledSeedExisting(source: SignalFlowRule["source"]) {
  return source.kind === "github_repo" && source.seedExisting !== false;
}

export function pollBundledSource(flow: SignalFlowRule, deps: BundledSignalDeps,
  helpers: Parameters<typeof pollFeishuSource>[2] & Parameters<typeof pollGitHubSource>[2]) {
  return pollFeishuSource(flow,deps,helpers) ?? pollGitHubSource(flow,deps,helpers);
}

export type BundledStagedDeps = FeishuStagedDeps & GitHubStagedDeps;
export function dispatchBundledAction(...params:Parameters<typeof dispatchFeishuAction>) {
  return dispatchFeishuAction(...params) ?? dispatchGitHubAction(...params);
}
