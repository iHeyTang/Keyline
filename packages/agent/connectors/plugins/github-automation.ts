import type { ConnectorManager } from "../connector-manager.ts";
import type { AutomationDraftContext } from "../../automation-draft.ts";
import type { SignalFlowRuleInput } from "../../protocol.ts";

export interface RepositoryHints {
  repositoryAccounts?: {id:string; origin:string}[];
}

function repositoryIntent(text: string) {
  return /github/i.test(text) && /(?:issues?|pull requests?|\bpr\b|仓库动态)/i.test(text) &&
    /(?:监听|盯住|监测|新|收到|创建时|打开时|when|monitor|watch)/i.test(text);
}

export async function inspectRepositoryDraft(connectors: ConnectorManager, prompt: string): Promise<RepositoryHints> {
  if (!repositoryIntent(prompt)) return {};
  const accounts = await connectors.listEndpointSummaries("github");
  return {repositoryAccounts: accounts.flatMap(({endpoint: ep}) => {
    if (!ep.enabled) return [];
    try { return [{id:ep.id, origin:new URL(ep.config.githubWebBaseUrl || "https://github.com").origin}]; }
    catch { return []; }
  })};
}

export function draftRepositorySource(prompt: string, ctx: AutomationDraftContext) {
  if (!repositoryIntent(prompt)) return;
  const accounts = ctx.repositoryAccounts ?? [];
  const matches = [...prompt.matchAll(/(?:https?:\/\/([a-z0-9.:-]+)\/|(?:^|[\s仓库「]))([a-z0-9_.-]+\/[a-z0-9_.-]+)/ig)];
  const repo = matches.length === 1 ? matches[0]![2]!.replace(/\.git$/i, "") : "";
  const host = matches[0]?.[1];
  const matched = host ? accounts.filter(ep => {
    try { return ep.origin === new URL(matches[0]![0]).origin; }
    catch { return false; }
  }) : accounts;
  const endpointId = matched.length === 1 ? matched[0]!.id : "";
  const warnings: string[] = [];
  if (!repo) warnings.push("请在微调详情中填写要监听的 GitHub 仓库。");
  if (!endpointId) warnings.push("请在微调详情中选择匹配仓库的 GitHub 账号。");
  const source: SignalFlowRuleInput["source"] = {
    kind:"github_repo", repo, endpointId, pollIntervalSec:180, seedExisting:true,
    events:/issues?/i.test(prompt) ? ["issues_opened"] : /pull requests?|\bpr\b/i.test(prompt)
      ? ["pr_opened"] : ["issues_opened","pr_opened","issue_comments","pr_comments"],
  };
  return { source, triggerLabel:"GitHub 仓库动态", warnings, schemaFieldNames:[] as string[],
    hasUrl:Boolean(repo && endpointId), title:repo, taskText:prompt };
}
