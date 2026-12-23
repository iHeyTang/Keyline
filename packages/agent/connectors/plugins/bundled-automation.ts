import type { AutomationDraftContext } from "../../automation-draft.ts";
import type { SignalFlowRuleInput, StagedActionTemplate } from "../../protocol.ts";
import {
  draftPluginSource,
  draftPluginWriteBack,
  inspectPluginDrafts,
} from "../../plugins/plugin-extensions.ts";

export interface BundledDraftHints { [key: string]: any }

export async function inspectBundledDrafts(_connectors: unknown, prompt: string): Promise<BundledDraftHints> {
  return inspectPluginDrafts(prompt);
}

export async function draftBundledSource(prompt: string, ctx: AutomationDraftContext): Promise<any> {
  const serializableCtx: Record<string, unknown> = {
    connectors: (ctx.connectors ?? []).map((c) => ({
      endpoint: {
        id: c.endpoint.id,
        platform: c.endpoint.platform,
        enabled: c.endpoint.enabled,
        label: c.endpoint.label,
        config: c.endpoint.config,
      },
      binding: {
        id: c.binding.id,
        agentId: c.binding.agentId,
        enabled: c.binding.enabled,
      },
    })),
    ...(ctx.feishuBitableSchema ? { feishuBitableSchema: ctx.feishuBitableSchema } : {}),
    ...(ctx.repositoryAccounts ? { repositoryAccounts: ctx.repositoryAccounts } : {}),
  };
  return draftPluginSource(prompt, serializableCtx);
}

export async function draftBundledWriteBack(
  source: SignalFlowRuleInput["source"],
  prompt: string,
  fields: string[],
): Promise<StagedActionTemplate[]> {
  return draftPluginWriteBack(source, prompt, fields);
}
