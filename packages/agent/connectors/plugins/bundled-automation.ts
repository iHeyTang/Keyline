import { draftFeishuSource, draftFeishuWriteBack, inspectFeishuDraft, type FeishuDraftHints } from "./feishu-automation.ts";
import type { AutomationDraftContext } from "../../automation-draft.ts";
import type { ConnectorManager } from "../connector-manager.ts";
import type { SignalFlowRuleInput } from "../../protocol.ts";

import { inspectRepositoryDraft, draftRepositorySource, type RepositoryHints } from "./github-automation.ts";
export type BundledDraftHints = FeishuDraftHints & RepositoryHints;
const providers = [{ inspect:inspectFeishuDraft, source:draftFeishuSource, writeBack:draftFeishuWriteBack },
  {inspect:inspectRepositoryDraft, source:draftRepositorySource, writeBack:() => []}];

export async function inspectBundledDrafts(connectors:ConnectorManager, prompt:string):Promise<BundledDraftHints> {
  const result:BundledDraftHints = {};
  for (const provider of providers) Object.assign(result, await provider.inspect(connectors,prompt));
  return result;
}

export function draftBundledSource(prompt:string, ctx:AutomationDraftContext) {
  for (const provider of providers) {
    const draft = provider.source(prompt,ctx);
    if (draft) return draft;
  }
}

export function draftBundledWriteBack(source:SignalFlowRuleInput["source"], prompt:string, fields:string[]) {
  return providers.flatMap(p => p.writeBack(source,prompt,fields));
}
