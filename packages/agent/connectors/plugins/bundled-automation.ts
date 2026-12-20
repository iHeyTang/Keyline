import { providers } from "../provider-runtime.ts";
import type { AutomationDraftContext } from "../../automation-draft.ts";
import type { ConnectorManager } from "../connector-manager.ts";
import type { SignalFlowRuleInput } from "../../protocol.ts";
export interface BundledDraftHints { [key:string]:any }
const drafts = () => providers.flatMap(p=>p.draft?[p.draft]:[]);
export async function inspectBundledDrafts(connectors:ConnectorManager, prompt:string):Promise<BundledDraftHints> {
  const result:BundledDraftHints = {};
  for (const provider of drafts()) Object.assign(result, await provider.inspect(connectors,prompt));
  return result;
}

export function draftBundledSource(prompt:string, ctx:AutomationDraftContext) {
  for (const provider of drafts()) {
    const draft = provider.source(prompt,ctx);
    if (draft) return draft;
  }
}

export function draftBundledWriteBack(source:SignalFlowRuleInput["source"], prompt:string, fields:string[]) {
  return drafts().flatMap(p => p.writeBack?.(source,prompt,fields)??[]);
}
