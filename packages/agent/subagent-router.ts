import type {
  ReasoningEffortLevel,
  RuntimeModelCatalog,
  RuntimeProviderRecord,
} from "./protocol.ts";
import { findRuntimeCatalogEntry, KEYLINE_RUNTIME_ID, runtimeEngineKey } from "./runtime-catalog.ts";
import { resolveSubagentTargetProvider } from "./subagent-runner.ts";
import {
  buildSubagentArmKey,
  scoreAndSelectSubagentArm,
  type SubagentCandidateArm,
  type SubagentScoreBreakdown,
  type SubagentSelectionMode,
  type SubagentStatsLookup,
} from "./subagent-scorer.ts";
import {
  defaultTierForTaskKind,
  enumerateExternalTierCandidates,
  enumerateKeylineTierCandidates,
  resolveExternalSubagentTierSelection,
  resolveKeylineSubagentSelection,
  type KeylineSubagentCloudModel,
  type SubagentModelTier,
  type SubagentTaskKind,
} from "./subagent-tiers.ts";

export const SUBAGENT_CATALOG_PROBE_TIMEOUT_MS = 1_500;

export interface SubagentRoutingMetadata {
  mode: SubagentSelectionMode;
  taskKind: SubagentTaskKind;
  tier: SubagentModelTier;
  armKey: string;
  candidateCount: number;
  reason: string;
}

export interface ResolvedSubagentRoute {
  targetProvider: RuntimeProviderRecord;
  engineKey: string;
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  tier: SubagentModelTier;
  taskKind: SubagentTaskKind;
  routing: SubagentRoutingMetadata;
  breakdown?: SubagentScoreBreakdown;
}

export interface SubagentProviderHealth {
  status: "ok" | "warning" | "rate_limited" | "unavailable";
  detail?: string;
}

export interface ResolveSubagentRouteParams {
  providers: readonly RuntimeProviderRecord[];
  callerProvider?: RuntimeProviderRecord;
  requestedEngine?: string;
  requestedModel?: string;
  requestedTier?: SubagentModelTier;
  requestedTaskKind?: SubagentTaskKind;
  requestedReasoningEffort?: ReasoningEffortLevel;
  readOnly: boolean;
  statsLookup: SubagentStatsLookup;
  /** Returns quick health for an external provider (rate_limited / unavailable excluded). */
  getProviderHealth: (provider: RuntimeProviderRecord, model?: string) => SubagentProviderHealth;
  /** Returns current in-flight concurrency count for soft load-balancing. */
  getInFlightCount: (provider: RuntimeProviderRecord) => number;
  /** Returns configured default model & effort for a candidate external provider slot. */
  getSlotDefaults: (provider: RuntimeProviderRecord) => {
    defaultModel?: string;
    defaultReasoningEffort?: ReasoningEffortLevel;
  };
  /** Cached or live catalog lookup (bounded by `catalogTimeoutMs` so slow CLI probes never stall routing). */
  getModelCatalog: (providerId: string) => Promise<RuntimeModelCatalog | null>;
  /** Optional Keyline AI cloud catalog for `rt:keyline` candidates. */
  getKeylineCloudModels?: () => Promise<{
    available: boolean;
    models: readonly KeylineSubagentCloudModel[];
    defaultModelId: string;
    parentModelId?: string;
  } | null>;
  /**
   * When false (default), locally ready CLI/ACP engines are preferred first and `rt:keyline`
   * enters the automatic pool only when no healthy local CLI/ACP candidate is available.
   */
  allowKeylineInAutoPool?: boolean;
  catalogTimeoutMs?: number;
  nowMs?: number;
}

function isRunnableSubagentProvider(provider: RuntimeProviderRecord): boolean {
  if (!provider.available) return false;
  return provider.kind === "cli_process"
    || provider.kind === "acp_local"
    || provider.id === KEYLINE_RUNTIME_ID;
}

function isSameEngine(
  a: RuntimeProviderRecord | undefined,
  b: RuntimeProviderRecord | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.id === b.id) return true;
  return runtimeEngineKey(a).toLowerCase() === runtimeEngineKey(b).toLowerCase();
}

async function probeCatalogWithTimeout(
  fn: () => Promise<RuntimeModelCatalog | null>,
  timeoutMs: number,
): Promise<RuntimeModelCatalog | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn().catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function formatAvailableEnginesHint(providers: readonly RuntimeProviderRecord[]): string {
  const ready = providers.filter(isRunnableSubagentProvider);
  if (ready.length === 0) {
    return "请先在「设置 → AI 与模型」接入至少一个可用执行引擎。";
  }
  const labels = ready.map((p) => `${runtimeEngineKey(p)} (${findRuntimeCatalogEntry(p)?.shortName ?? p.name})`);
  return `本机可用引擎：${labels.join("、")}`;
}

/**
 * Unified cross-engine subagent router.
 *
 * Precedence:
 * 1) Explicit `engine` + explicit `model` -> direct execution (`explicit`).
 * 2) Explicit `engine` only -> score candidates within that engine's ready slot(s).
 * 3) Explicit `model` only -> find ready provider(s) exposing that model, score & select.
 * 4) Auto (`engine` omitted or `"auto"`, `model` omitted) -> unified candidate pool across
 *    all locally ready engines (`cli_process`/`acp_local` first, `rt:keyline` on-demand fallback
 *    or equal pool when `allowKeylineInAutoPool: true`), ranked by the local online scorer.
 */
export async function resolveSubagentRoute(
  params: ResolveSubagentRouteParams,
): Promise<ResolvedSubagentRoute> {
  const {
    providers,
    callerProvider,
    requestedModel,
    requestedReasoningEffort,
    readOnly,
    statsLookup,
    getProviderHealth,
    getInFlightCount,
    getSlotDefaults,
    getModelCatalog,
    getKeylineCloudModels,
  } = params;
  const taskKind: SubagentTaskKind = params.requestedTaskKind ?? "general";
  const tier: SubagentModelTier = params.requestedTier ?? defaultTierForTaskKind(taskKind);
  const catalogTimeoutMs = params.catalogTimeoutMs ?? SUBAGENT_CATALOG_PROBE_TIMEOUT_MS;
  const nowMs = params.nowMs ?? Date.now();
  const rawEngine = params.requestedEngine?.trim();
  const cleanEngine = rawEngine && rawEngine.toLowerCase() !== "auto" ? rawEngine : undefined;
  const cleanModel = requestedModel?.trim() || undefined;

  // -------------------------------------------------------------------------
  // Case 1 & 2: Explicit `engine` override
  // -------------------------------------------------------------------------
  if (cleanEngine) {
    const targetProvider = resolveSubagentTargetProvider(providers, cleanEngine);
    if (!targetProvider) {
      throw new Error(`找不到目标执行引擎「${cleanEngine}」。${formatAvailableEnginesHint(providers)}`);
    }
    if (!targetProvider.available) {
      throw new Error(`目标执行引擎「${targetProvider.name}」当前不可用。${formatAvailableEnginesHint(providers)}`);
    }

    const engineKey = runtimeEngineKey(targetProvider);
    const providerName = findRuntimeCatalogEntry(targetProvider)?.shortName ?? targetProvider.name;

    // Explicit engine + explicit model: direct execution, zero scorer interference.
    if (cleanModel) {
      if (targetProvider.id === KEYLINE_RUNTIME_ID) {
        const keylineInfo = await getKeylineCloudModels?.().catch(() => null);
        if (keylineInfo && keylineInfo.models.length > 0) {
          const sel = resolveKeylineSubagentSelection({
            models: keylineInfo.models,
            requestedModel: cleanModel,
            requestedTier: params.requestedTier,
            requestedReasoningEffort,
            parentModelId: keylineInfo.parentModelId,
            defaultModelId: keylineInfo.defaultModelId,
            readOnly,
          });
          const armKey = buildSubagentArmKey(engineKey, sel.model.id, sel.reasoningEffort);
          return {
            targetProvider,
            engineKey,
            model: sel.model.id,
            ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
            tier,
            taskKind,
            routing: {
              mode: "explicit",
              taskKind,
              tier,
              armKey,
              candidateCount: 1,
              reason: `explicit_engine_and_model:${providerName}`,
            },
          };
        }
      }
      const defaults = getSlotDefaults(targetProvider);
      const catalog = params.requestedTier
        ? await probeCatalogWithTimeout(() => getModelCatalog(targetProvider.id), catalogTimeoutMs)
        : null;
      const sel = resolveExternalSubagentTierSelection({
        targetProvider,
        explicitModel: cleanModel,
        requestedTier: params.requestedTier,
        explicitReasoningEffort: requestedReasoningEffort,
        defaultModel: defaults.defaultModel,
        defaultReasoningEffort: defaults.defaultReasoningEffort,
        catalog,
        readOnly,
      });
      const armKey = buildSubagentArmKey(engineKey, sel.model, sel.reasoningEffort);
      return {
        targetProvider,
        engineKey,
        ...(sel.model ? { model: sel.model } : {}),
        ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
        tier,
        taskKind,
        routing: {
          mode: "explicit",
          taskKind,
          tier,
          armKey,
          candidateCount: 1,
          reason: `explicit_engine_and_model:${providerName}`,
        },
      };
    }

    // Explicit engine without explicit model: score tier candidates within this engine.
    const candidates = await buildCandidatesForProviders({
      providers: [targetProvider],
      callerProvider,
      tier,
      readOnly,
      requestedReasoningEffort,
      getProviderHealth,
      getInFlightCount,
      getSlotDefaults,
      getModelCatalog,
      getKeylineCloudModels,
      catalogTimeoutMs,
      ignoreHealthFilter: true, // Explicit override still honors user choice
    });

    if (candidates.length === 0) {
      if (targetProvider.id === KEYLINE_RUNTIME_ID) {
        throw new Error(
          readOnly
            ? "当前 Keyline AI 目录没有可自动选择的模型。"
            : "当前没有可用于自动派发可写子任务的模型，请指定合适的 model 或使用只读模式。",
        );
      }
      // Preserve single-provider resolution with the real catalog and effective tier so write-safety
      // guardrails fail closed instead of bypassing weak CLI defaults.
      const defaults = getSlotDefaults(targetProvider);
      const catalog = await probeCatalogWithTimeout(() => getModelCatalog(targetProvider.id), catalogTimeoutMs);
      const sel = resolveExternalSubagentTierSelection({
        targetProvider,
        requestedTier: readOnly ? params.requestedTier : tier,
        explicitReasoningEffort: requestedReasoningEffort,
        defaultModel: defaults.defaultModel,
        defaultReasoningEffort: defaults.defaultReasoningEffort,
        catalog,
        readOnly,
      });
      const armKey = buildSubagentArmKey(engineKey, sel.model, sel.reasoningEffort);
      return {
        targetProvider,
        engineKey,
        ...(sel.model ? { model: sel.model } : {}),
        ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
        tier,
        taskKind,
        routing: {
          mode: "explicit",
          taskKind,
          tier,
          armKey,
          candidateCount: 1,
          reason: `explicit_engine_default:${providerName}`,
        },
      };
    }

    const scored = scoreAndSelectSubagentArm({
      candidates,
      statsLookup,
      taskKind,
      tier,
      readOnly,
      nowMs,
    });
    return {
      targetProvider,
      engineKey,
      ...(scored.selected.model ? { model: scored.selected.model } : {}),
      ...(scored.selected.reasoningEffort ? { reasoningEffort: scored.selected.reasoningEffort } : {}),
      tier,
      taskKind,
      routing: {
        mode: "explicit",
        taskKind,
        tier,
        armKey: scored.selected.armKey,
        candidateCount: candidates.length,
        reason: `explicit_engine_scored:${providerName}`,
      },
      breakdown: scored.selectedBreakdown,
    };
  }

  // -------------------------------------------------------------------------
  // Case 3: Explicit `model` without `engine` -> find matching ready provider(s)
  // -------------------------------------------------------------------------
  const runnableProviders = providers.filter(isRunnableSubagentProvider);
  if (runnableProviders.length === 0) {
    throw new Error(`当前没有可用的本地执行引擎。${formatAvailableEnginesHint(providers)}`);
  }

  if (cleanModel) {
    const matchedCandidates: SubagentCandidateArm[] = [];
    const providerById = new Map(runnableProviders.map((p) => [p.id, p]));
    await Promise.all(runnableProviders.map(async (provider) => {
      const isKeyline = provider.id === KEYLINE_RUNTIME_ID;
      const health = isKeyline ? { status: "ok" as const } : getProviderHealth(provider, cleanModel);
      if (health.status === "unavailable" || health.status === "rate_limited") return;
      const engineKey = runtimeEngineKey(provider);
      const providerName = findRuntimeCatalogEntry(provider)?.shortName ?? provider.name;

      if (isKeyline) {
        const keylineInfo = await getKeylineCloudModels?.().catch(() => null);
        if (!keylineInfo?.available) return;
        const found = keylineInfo.models.find((m) => m.id.toLowerCase() === cleanModel.toLowerCase());
        if (!found) return;
        const sel = resolveKeylineSubagentSelection({
          models: keylineInfo.models,
          requestedModel: found.id,
          requestedTier: params.requestedTier,
          requestedReasoningEffort,
          parentModelId: keylineInfo.parentModelId,
          defaultModelId: keylineInfo.defaultModelId,
          readOnly,
        });
        matchedCandidates.push({
          providerId: provider.id,
          engineKey,
          providerName,
          model: sel.model.id,
          ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
          armKey: buildSubagentArmKey(engineKey, sel.model.id, sel.reasoningEffort),
          tier,
          readOnly,
          resolutionSource: "explicit",
          priorQuality: 0.78,
          healthStatus: "ok",
          inFlightCount: getInFlightCount(provider),
          isKeylineAI: true,
          isSameEngineAsCaller: isSameEngine(callerProvider, provider),
        });
        return;
      }

      const catalog = await probeCatalogWithTimeout(() => getModelCatalog(provider.id), catalogTimeoutMs);
      const matched = catalog?.models.find((m) => m.id.toLowerCase() === cleanModel.toLowerCase());
      if (!matched) return;
      const defaults = getSlotDefaults(provider);
      const sel = resolveExternalSubagentTierSelection({
        targetProvider: provider,
        explicitModel: matched.id,
        requestedTier: params.requestedTier,
        explicitReasoningEffort: requestedReasoningEffort,
        defaultModel: defaults.defaultModel,
        defaultReasoningEffort: defaults.defaultReasoningEffort,
        catalog,
        readOnly,
      });
      matchedCandidates.push({
        providerId: provider.id,
        engineKey,
        providerName,
        model: sel.model ?? matched.id,
        ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
        armKey: buildSubagentArmKey(engineKey, sel.model ?? matched.id, sel.reasoningEffort),
        tier,
        readOnly,
        resolutionSource: "explicit",
        priorQuality: 0.78,
        healthStatus: health.status,
        inFlightCount: getInFlightCount(provider),
        isKeylineAI: false,
        isSameEngineAsCaller: isSameEngine(callerProvider, provider),
      });
    }));

    if (matchedCandidates.length === 0) {
      throw new Error(
        `本机已就绪引擎目录中未找到模型「${cleanModel}」。请同时指定 engine 或省略 model 由宿主自动选模。${formatAvailableEnginesHint(providers)}`,
      );
    }

    const scored = scoreAndSelectSubagentArm({
      candidates: matchedCandidates,
      statsLookup,
      taskKind,
      tier,
      readOnly,
      nowMs,
    });
    const targetProvider = providerById.get(scored.selected.providerId)!;
    return {
      targetProvider,
      engineKey: scored.selected.engineKey,
      ...(scored.selected.model ? { model: scored.selected.model } : {}),
      ...(scored.selected.reasoningEffort ? { reasoningEffort: scored.selected.reasoningEffort } : {}),
      tier,
      taskKind,
      routing: {
        mode: "explicit",
        taskKind,
        tier,
        armKey: scored.selected.armKey,
        candidateCount: matchedCandidates.length,
        reason: `explicit_model_matched:${scored.selected.providerName}`,
      },
      breakdown: scored.selectedBreakdown,
    };
  }

  // -------------------------------------------------------------------------
  // Case 4: Full Auto Mode -> unified cross-engine candidate pool + online scorer
  // -------------------------------------------------------------------------
  const localExternalProviders = runnableProviders.filter((p) => p.id !== KEYLINE_RUNTIME_ID);
  const keylineProvider = runnableProviders.find((p) => p.id === KEYLINE_RUNTIME_ID);
  const providerById = new Map(runnableProviders.map((p) => [p.id, p]));

  const localCandidates = await buildCandidatesForProviders({
    providers: localExternalProviders,
    callerProvider,
    tier,
    readOnly,
    requestedReasoningEffort,
    getProviderHealth,
    getInFlightCount,
    getSlotDefaults,
    getModelCatalog,
    getKeylineCloudModels,
    catalogTimeoutMs,
    ignoreHealthFilter: false,
  });

  let poolCandidates = localCandidates;
  const shouldIncludeKeyline = Boolean(keylineProvider) && (
    params.allowKeylineInAutoPool === true || localCandidates.length === 0
  );
  if (shouldIncludeKeyline && keylineProvider) {
    const keylineCandidates = await buildCandidatesForProviders({
      providers: [keylineProvider],
      callerProvider,
      tier,
      readOnly,
      requestedReasoningEffort,
      getProviderHealth,
      getInFlightCount,
      getSlotDefaults,
      getModelCatalog,
      getKeylineCloudModels,
      catalogTimeoutMs,
      ignoreHealthFilter: false,
    });
    poolCandidates = [...localCandidates, ...keylineCandidates];
  }

  if (poolCandidates.length === 0) {
    throw new Error(
      `当前没有健康且符合${readOnly ? "只读" : "可写"}要求的子代理候选引擎（可能均处于限流或不可用状态）。${formatAvailableEnginesHint(providers)}`,
    );
  }

  const scored = scoreAndSelectSubagentArm({
    candidates: poolCandidates,
    statsLookup,
    taskKind,
    tier,
    readOnly,
    nowMs,
  });
  const targetProvider = providerById.get(scored.selected.providerId)!;
  const reasonTag = scored.selectionMode === "auto_explore"
    ? "ucb_explore"
    : scored.selectionMode === "fallback"
      ? `guardrail_fallback:${scored.selectedBreakdown.demotedReason ?? "none"}`
      : scored.selectedBreakdown.effectiveN >= 1
        ? "learned_exploit"
        : "cold_start_prior";

  return {
    targetProvider,
    engineKey: scored.selected.engineKey,
    ...(scored.selected.model ? { model: scored.selected.model } : {}),
    ...(scored.selected.reasoningEffort ? { reasoningEffort: scored.selected.reasoningEffort } : {}),
    tier,
    taskKind,
    routing: {
      mode: scored.selectionMode,
      taskKind,
      tier,
      armKey: scored.selected.armKey,
      candidateCount: poolCandidates.length,
      reason: `${reasonTag}:${scored.selected.providerName}`,
    },
    breakdown: scored.selectedBreakdown,
  };
}

async function buildCandidatesForProviders(params: {
  providers: readonly RuntimeProviderRecord[];
  callerProvider?: RuntimeProviderRecord;
  tier: SubagentModelTier;
  readOnly: boolean;
  requestedReasoningEffort?: ReasoningEffortLevel;
  getProviderHealth: (provider: RuntimeProviderRecord, model?: string) => SubagentProviderHealth;
  getInFlightCount: (provider: RuntimeProviderRecord) => number;
  getSlotDefaults: (provider: RuntimeProviderRecord) => {
    defaultModel?: string;
    defaultReasoningEffort?: ReasoningEffortLevel;
  };
  getModelCatalog: (providerId: string) => Promise<RuntimeModelCatalog | null>;
  getKeylineCloudModels?: () => Promise<{
    available: boolean;
    models: readonly KeylineSubagentCloudModel[];
    defaultModelId: string;
    parentModelId?: string;
  } | null>;
  catalogTimeoutMs: number;
  ignoreHealthFilter: boolean;
}): Promise<SubagentCandidateArm[]> {
  const {
    providers,
    callerProvider,
    tier,
    readOnly,
    requestedReasoningEffort,
    getProviderHealth,
    getInFlightCount,
    getSlotDefaults,
    getModelCatalog,
    getKeylineCloudModels,
    catalogTimeoutMs,
    ignoreHealthFilter,
  } = params;

  const perProviderLists = await Promise.all(providers.map(async (provider): Promise<SubagentCandidateArm[]> => {
    const isKeyline = provider.id === KEYLINE_RUNTIME_ID;
    const health = isKeyline ? { status: "ok" as const } : getProviderHealth(provider);
    if (!ignoreHealthFilter && (health.status === "unavailable" || health.status === "rate_limited")) {
      return [];
    }

    const engineKey = runtimeEngineKey(provider);
    const providerName = findRuntimeCatalogEntry(provider)?.shortName ?? provider.name;
    const inFlightCount = getInFlightCount(provider);
    const sameAsCaller = isSameEngine(callerProvider, provider);

    if (isKeyline) {
      const keylineInfo = await getKeylineCloudModels?.().catch(() => null);
      if (!keylineInfo || !keylineInfo.available || keylineInfo.models.length === 0) {
        return [];
      }
      const tierCandidates = enumerateKeylineTierCandidates({
        models: keylineInfo.models,
        requestedTier: tier,
        requestedReasoningEffort,
        parentModelId: keylineInfo.parentModelId,
        defaultModelId: keylineInfo.defaultModelId,
        readOnly,
      });
      return tierCandidates.map((cand) => ({
        providerId: provider.id,
        engineKey,
        providerName,
        ...(cand.model ? { model: cand.model } : {}),
        ...(cand.reasoningEffort ? { reasoningEffort: cand.reasoningEffort } : {}),
        armKey: buildSubagentArmKey(engineKey, cand.model, cand.reasoningEffort),
        tier,
        readOnly,
        resolutionSource: cand.source,
        priorQuality: cand.priorQuality,
        healthStatus: "ok",
        inFlightCount,
        isKeylineAI: true,
        isSameEngineAsCaller: sameAsCaller,
      }));
    }

    const defaults = getSlotDefaults(provider);
    const catalog = await probeCatalogWithTimeout(() => getModelCatalog(provider.id), catalogTimeoutMs);
    const tierCandidates = enumerateExternalTierCandidates({
      targetProvider: provider,
      requestedTier: tier,
      explicitReasoningEffort: requestedReasoningEffort,
      defaultModel: defaults.defaultModel,
      defaultReasoningEffort: defaults.defaultReasoningEffort,
      catalog,
      readOnly,
    });
    return tierCandidates.filter(cand => {
      if (ignoreHealthFilter) return true;
      const state = getProviderHealth(provider, cand.model).status;
      return state !== "unavailable" && state !== "rate_limited";
    }).map((cand) => ({
      providerId: provider.id,
      engineKey,
      providerName,
      ...(cand.model ? { model: cand.model } : {}),
      ...(cand.reasoningEffort ? { reasoningEffort: cand.reasoningEffort } : {}),
      armKey: buildSubagentArmKey(engineKey, cand.model, cand.reasoningEffort),
      tier,
      readOnly,
      resolutionSource: cand.source,
      priorQuality: cand.priorQuality,
      healthStatus: health.status,
      inFlightCount,
      isKeylineAI: false,
      isSameEngineAsCaller: sameAsCaller,
    }));
  }));

  return perProviderLists.flat();
}
