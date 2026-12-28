import {
  getSignalFlowTriggers,
  type SignalFlowRule,
  type SignalFlowRuleInput,
  type SignalSourceConfig,
  type SignalTargetConfig,
  type SignalTriggerBindingInput,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

type EditorOptions = {
  // Preserve "not configured" when the form only displayed a default.
  pollIntervalSec: number;
  seedExisting: boolean;
  providerSource?: SignalSourceConfig;
  providerFields?: string[];
};

const sameText = (a?: string, b?: string) => (a?.trim() ?? "") === (b?.trim() ?? "");
const editedText = (a?: string, b?: string) => sameText(a, b) ? a : b;
const isMatter = (t: SignalTargetConfig) => t.kind === "create_matter" || t.kind === "wake_or_create_matter";
const isKnowledge = (t: SignalTargetConfig) => t.kind === "write_knowledge";

export function triggerProject(flow: SignalFlowRuleInput) {
  return flow.projectId ?? ("projectId" in flow.target ? flow.target.projectId : undefined) ?? "";
}

function mergeSource(base: SignalFlowRule, draft: SignalSourceConfig, controls: EditorOptions): SignalSourceConfig {
  const old = base.source;
  if (old.kind !== draft.kind) return draft;
  if (old.kind === "connector_event" && draft.kind === old.kind) {
    const sameAccount = (old.endpointId ?? "") === (draft.endpointId ?? "");
    return {
      ...old,
      ...(sameAccount ? {} : {endpointId:draft.endpointId, platform:draft.platform}),
      externalChatId: editedText(old.externalChatId, draft.externalChatId),
      includeNonMention: (old.includeNonMention !== false) === draft.includeNonMention ? old.includeNonMention : draft.includeNonMention,
    };
  }
  if (old.kind === "webhook" && draft.kind === old.kind) return draft;
  const seed = controls.seedExisting === (!("seedExisting" in old) || old.seedExisting !== false)
    ? {} : {seedExisting:controls.seedExisting};
  const previousPoll = ("pollIntervalSec" in old && old.pollIntervalSec) || (old.kind === "web_url" ? 300 : 180);
  const poll = previousPoll === controls.pollIntervalSec || !("pollIntervalSec" in draft)
    ? {} : {pollIntervalSec:draft.pollIntervalSec};
  if (old.kind === "folder" && draft.kind === old.kind) {
    return {...old, ...seed, folderPath:sameText(old.folderPath,draft.folderPath) ? old.folderPath : draft.folderPath};
  }
  if (old.kind === "web_url" && draft.kind === old.kind) {
    return {...old, ...seed, ...poll, url:sameText(old.url,draft.url) ? old.url : draft.url};
  }
  if (old.kind === "micro_tool" && draft.kind === old.kind) {
    if (old.toolId !== draft.toolId) return draft;
    return {...old,...seed,...poll,...(base.filter.packBinding ? {toolInput:draft.toolInput} : {})};
  }

  // Provider editors also generate defaults and may infer a single available
  // account. Only copy fields the user edited, not the provider's whole output.
  const source = {...old, ...seed, ...poll};
  const original = old as Record<string,unknown>;
  const edits = controls.providerSource as Record<string,unknown> | undefined;
  for (const key of ["endpointId", ...(controls.providerFields ?? [])]) {
    if (edits && original[key] !== edits[key]) {
      (source as Record<string,unknown>)[key] = (draft as Record<string,unknown>)[key];
    }
  }
  return source;
}

function mergeTarget(base: SignalFlowRule, draft: SignalFlowRuleInput, projectChanged: boolean): SignalTargetConfig {
  const old = base.target, target = draft.target;
  if (isMatter(old) && isMatter(target)) {
    const common = {...old, ownerAgentId:target.ownerAgentId,
      projectId:projectChanged ? target.projectId : old.projectId,
      promptTemplate:editedText(old.promptTemplate,target.promptTemplate)};
    if (target.kind === "create_matter" && common.kind === "wake_or_create_matter") {
      const {wakeInstructionTemplate,...rest} = common;
      return {...rest, kind:target.kind};
    }
    return {...common,kind:target.kind};
  }
  if (isKnowledge(old) && isKnowledge(target)) {
    const sameWiki = old.destination === target.destination
      && (target.destination === "memory" || (old.wikiPath || "notes/signal-digest.md") === target.wikiPath);
    return {...old, destination:target.destination,
      wikiPath:sameWiki ? old.wikiPath : target.wikiPath,
      projectId:projectChanged ? target.projectId : old.projectId,
      promptTemplate:editedText(old.promptTemplate,target.promptTemplate),
      stageForReview:base.effectPolicy.defaultWriteMode === draft.effectPolicy?.defaultWriteMode ? old.stageForReview : target.stageForReview};
  }
  if (old.kind === "run_micro_tool" && target.kind === old.kind && old.toolId === target.toolId) return old;
  return target;
}

function sourceIdentity(src: SignalSourceConfig) {
  switch (src.kind) {
    case "folder": return [src.kind,src.folderPath];
    case "web_url": return [src.kind,src.url];
    case "webhook": return [src.kind,src.pathSlug];
    case "connector_event": return [src.kind,src.endpointId,src.externalChatId];
    case "micro_tool": return [src.kind,src.toolId,src.toolInput];
    case "github_repo": return [src.kind,src.endpointId,src.repo];
    case "feishu_bitable": return [src.kind,src.endpointId,src.urlOrToken,src.tableId];
  }
}

function mergeSecondarySource(old: SignalSourceConfig, draft: SignalSourceConfig): SignalSourceConfig {
  if (old.kind !== draft.kind) return draft;
  if (old.kind === "connector_event" && draft.kind === old.kind) {
    const sameAccount = (old.endpointId ?? "") === (draft.endpointId ?? "");
    return {
      ...old,
      ...(sameAccount ? {} : { endpointId: draft.endpointId, platform: draft.platform }),
      externalChatId: editedText(old.externalChatId, draft.externalChatId),
      includeNonMention: (old.includeNonMention !== false) === draft.includeNonMention ? old.includeNonMention : draft.includeNonMention,
    };
  }
  if (old.kind === "folder" && draft.kind === old.kind) {
    return {
      ...old,
      folderPath: sameText(old.folderPath, draft.folderPath) ? old.folderPath : draft.folderPath,
      ...(draft.seedExisting !== undefined ? { seedExisting: draft.seedExisting } : {}),
    };
  }
  if (old.kind === "web_url" && draft.kind === old.kind) {
    return {
      ...old,
      url: sameText(old.url, draft.url) ? old.url : draft.url,
      ...(draft.pollIntervalSec !== undefined ? { pollIntervalSec: draft.pollIntervalSec } : {}),
      ...(draft.seedExisting !== undefined ? { seedExisting: draft.seedExisting } : {}),
    };
  }
  if (old.kind === "micro_tool" && draft.kind === old.kind) {
    if (old.toolId !== draft.toolId) return draft;
    return {
      ...old,
      ...(draft.pollIntervalSec !== undefined ? { pollIntervalSec: draft.pollIntervalSec } : {}),
      ...(draft.seedExisting !== undefined ? { seedExisting: draft.seedExisting } : {}),
    };
  }
  if (old.kind === "webhook" && draft.kind === old.kind) {
    return draft;
  }
  return { ...old, ...draft } as SignalSourceConfig;
}

// The editor intentionally covers fewer fields than the engine. Omitted visible
// fields mean "cleared", while hidden settings must survive unrelated edits.
export function mergeTriggerEdit(base: SignalFlowRule, draft: SignalFlowRuleInput, controls: EditorOptions): SignalFlowRuleInput {
  const source = mergeSource(base, draft.source, controls);
  const existingExtrasById = new Map((base.triggers ?? []).slice(1).map((t) => [t.id, t]));
  const mergedTriggers: SignalTriggerBindingInput[] | undefined = Array.isArray(draft.triggers) && draft.triggers.length > 1
    ? draft.triggers.map((item, idx) => {
        if (idx === 0) {
          return {
            ...item,
            source,
          };
        }
        const prev = item.id ? existingExtrasById.get(item.id) : undefined;
        return {
          ...item,
          source: prev ? mergeSecondarySource(prev.source, item.source) : item.source,
        };
      })
    : undefined;
  const projectChanged = (draft.projectId || "") !== triggerProject(base);
  let target = mergeTarget(base,draft,projectChanged);
  const baseSourceKeys = new Set(getSignalFlowTriggers(base).map((t) => JSON.stringify(sourceIdentity(t.source))));
  const nextSourceKeys = mergedTriggers
    ? mergedTriggers.map((t) => JSON.stringify(sourceIdentity(t.source)))
    : [JSON.stringify(sourceIdentity(source))];
  const moved = !nextSourceKeys.some((k) => baseSourceKeys.has(k));
  const addedNewSource = nextSourceKeys.some((k) => !baseSourceKeys.has(k));
  const old = base.filter, next = draft.filter ?? {};
  const policy = draft.effectPolicy ?? base.effectPolicy;
  const oldPolicy = base.effectPolicy;
  const targetChanged = base.target.kind !== target.kind
    || (target.kind === "run_micro_tool" && base.target.kind === target.kind && target.toolId !== base.target.toolId);
  const pending = !!old.packBinding?.pending;
  // Keep old permissions out of unrelated or newly added sources. Never silently
  // attach hidden filters/tools or elevated write grants to a brand-new source.
  if ((moved || addedNewSource) && !pending && (old.filterToolId || target.kind === "execute_action"
    || (isMatter(target) && (target.projectRouteRules?.length || target.skillIds?.length || target.playbookId))
    || (target.kind === "run_micro_tool" && target.inputTemplate) || policy.stagedActionTemplates?.length)) {
    throw new Error(tr("当前规则带有专用处理设置。请为新来源单独建一条规则，原规则会保留。",
      "This rule uses source-specific settings. Create a separate rule for the new source."));
  }
  const rebind = (moved || addedNewSource || targetChanged) && !pending;
  if (rebind && isKnowledge(target) && policy.defaultWriteMode === "stage_for_review") {
    target = {...target,stageForReview:true};
  }
  if (rebind && (policy.defaultWriteMode === "auto" || (isKnowledge(target) && target.stageForReview === false))) {
    throw new Error(tr("更换来源或目标前，请先开启「对外写操作先存草稿」。",
      "Enable draft review before changing the source or destination."));
  }
  return {
    ...draft, id:base.id, enabled:base.enabled, description:base.description,
    projectId:projectChanged ? draft.projectId || null : base.projectId,
    source,
    ...(mergedTriggers ? { triggers: mergedTriggers } : { triggers: undefined }),
    target,
    filter:{
      ...old, ...next,
      fieldPredicates:next.fieldPredicates ?? (!old.fieldPredicates?.length ? old.fieldPredicates : undefined),
      textPattern:editedText(old.textPattern, next.textPattern),
      excludePattern:editedText(old.excludePattern, next.excludePattern),
      aiTriageEnabled:!!old.aiTriageEnabled === !!next.aiTriageEnabled ? old.aiTriageEnabled : next.aiTriageEnabled,
      aiTriageInstruction: !old.aiTriageEnabled && !next.aiTriageEnabled
        ? old.aiTriageInstruction : editedText(old.aiTriageInstruction,next.aiTriageInstruction),
    },
    governor:{...base.governor,...draft.governor},
    effectPolicy:{
      ...oldPolicy, ...policy, stagedActionTemplates:policy.stagedActionTemplates,
      autoApproveActions:rebind || policy.defaultWriteMode !== oldPolicy.defaultWriteMode ? undefined : oldPolicy.autoApproveActions,
    },
  };
}
