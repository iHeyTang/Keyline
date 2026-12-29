import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { KeylineCloudService } from "./keyline-cloud.ts";
import { resolveKeylineSubagentModel, resolveKeylineSubagentSelection } from "./pi-subagent.ts";
import { normalizeSubagentTier, type SubagentModelTier } from "./subagent-tiers.ts";
export { resolveKeylineSubagentModel };
import type {
  KeylineFreeAllowanceSummary,
  KeylinePrepaidSummary,
  RuntimeAuthStateInfo,
  RuntimeModelCatalog,
  RuntimeProviderInput,
  RuntimeQuotaSnapshot,
  RuntimeQuotaWindow,
} from "./protocol.ts";
import type { AgentRuntimeAdapter, RuntimeEvent, RuntimeLaunchRequest, RuntimeProbeResult } from "./runtime-adapter.ts";
import { KEYLINE_AI_MODEL, KEYLINE_RUNTIME, KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { clearPiSessions, runPiHarness } from "./pi-harness.ts";
import { formatCny } from "../../src/shared/ai-allowance.ts";

interface CloudModel {
  id: string;
  displayName: string;
  supportsImages: boolean;
  supportsReasoning: boolean;
  tier?: SubagentModelTier;
  contextWindow?: number;
  maxTokens?: number;
}

interface ModelPreferences {
  read(account: string): string | null;
  write(account: string, model: string): void;
}

interface AiStatus {
  models: CloudModel[];
  usedTokens?: number;
  enabled: boolean;
  billingModel?: "prepaid_payg";
  model: string;
  limitTokens: number;
  remainingTokens: number;
  usedRequests?: number;
  resetsAt: number | null;
  resetPeriodDays?: number;
  prepaid?: KeylinePrepaidSummary;
  freeAllowance?: KeylineFreeAllowanceSummary;
}

interface Availability {
  probe: RuntimeProbeResult;
  quota?: AiStatus;
}

const signedOut: Availability = {
  probe: { available: false, authState: "login_required", message: "请先登录 Keyline 账号。" },
};

function readStatus(value: AiStatus & { limitRequests?: number; remainingRequests?: number }): AiStatus | undefined {
  const counter = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const waitingForFirstUse = value.resetPeriodDays === 7 && value.resetsAt === null;
  if (![value.limitTokens, value.remainingTokens].every(counter) ||
    (!waitingForFirstUse && (!counter(value.resetsAt) || value.resetsAt > 8.64e15)) ||
    (value.usedTokens !== undefined && !counter(value.usedTokens)) ||
    value.remainingTokens > value.limitTokens) return;
  // Old servers only reported the remaining count. Never convert it to a quota window.
  let usedRequests = value.usedRequests;
  if (usedRequests === undefined && counter(value.limitRequests) && counter(value.remainingRequests)) {
    usedRequests = value.limitRequests - value.remainingRequests;
  }
  if (usedRequests !== undefined && !counter(usedRequests)) return;
  // A v1 deployment can advertise just its single model, with no models array.
  const legacy = value.model === KEYLINE_AI_MODEL;
  const models = value.models === undefined
    ? [{ id: value.model, displayName: value.model, supportsImages: legacy, supportsReasoning: legacy }]
    : value.models;
  if (!Array.isArray(models) || !models.length || models.length > 128) return;
  const ids = new Set<string>();
  for (const model of models) {
    if (!model || typeof model.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model.id)
      || ids.has(model.id) || typeof model.displayName !== "string" || !model.displayName.trim()
      || model.displayName.length > 128 || /[\x00-\x1f\x7f]/.test(model.displayName)
      || typeof model.supportsImages !== "boolean" || typeof model.supportsReasoning !== "boolean") return;
    ids.add(model.id);
  }
  if (!ids.has(value.model)) return;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  const rawPrepaid = value.prepaid as unknown as Record<string, unknown> | undefined;
  const prepaid: KeylinePrepaidSummary | undefined = rawPrepaid && typeof rawPrepaid === "object"
    && finite(rawPrepaid.balanceTokens) && finite(rawPrepaid.balanceCny)
    && finite(rawPrepaid.paidTokens) && finite(rawPrepaid.paidCny)
    && finite(rawPrepaid.bonusTokens) && finite(rawPrepaid.bonusCny)
    && finite(rawPrepaid.expiringBonusTokens)
    ? {
        balanceTokens: Math.max(0, rawPrepaid.balanceTokens),
        balanceCny: Math.max(0, rawPrepaid.balanceCny),
        paidTokens: Math.max(0, rawPrepaid.paidTokens),
        paidCny: Math.max(0, rawPrepaid.paidCny),
        bonusTokens: Math.max(0, rawPrepaid.bonusTokens),
        bonusCny: Math.max(0, rawPrepaid.bonusCny),
        expiringBonusTokens: Math.max(0, rawPrepaid.expiringBonusTokens),
        nextBonusExpiresAt: finite(rawPrepaid.nextBonusExpiresAt) ? rawPrepaid.nextBonusExpiresAt : null,
      }
    : undefined;
  const rawFree = value.freeAllowance as unknown as Record<string, unknown> | undefined;
  const freeAllowance: KeylineFreeAllowanceSummary | undefined = rawFree && typeof rawFree === "object"
    && typeof rawFree.enabled === "boolean"
    && finite(rawFree.limitTokens) && finite(rawFree.usedTokens)
    && finite(rawFree.remainingTokens) && finite(rawFree.remainingPercent)
    && finite(rawFree.resetPeriodDays)
    ? {
        enabled: rawFree.enabled,
        limitTokens: Math.max(0, rawFree.limitTokens),
        usedTokens: Math.max(0, rawFree.usedTokens),
        remainingTokens: Math.max(0, rawFree.remainingTokens),
        remainingPercent: Math.max(0, Math.min(100, rawFree.remainingPercent)),
        resetPeriodDays: rawFree.resetPeriodDays,
        resetsAt: finite(rawFree.resetsAt) ? rawFree.resetsAt : null,
      }
    : undefined;
  return {
    ...value,
    ...(value.billingModel === "prepaid_payg" ? { billingModel: "prepaid_payg" as const } : {}),
    prepaid,
    freeAllowance,
    usedRequests,
    models: models.map(({ id, displayName, supportsImages, supportsReasoning, tier, contextWindow, maxTokens }) => {
      const normalizedTier = normalizeSubagentTier(tier);
      return {
        id,
        displayName,
        supportsImages,
        supportsReasoning,
        ...(normalizedTier ? { tier: normalizedTier } : {}),
        ...(typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow >= 4_096
          ? { contextWindow: Math.floor(contextWindow) }
          : {}),
        ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens >= 256
          ? { maxTokens: Math.floor(maxTokens) }
          : {}),
      };
    }),
  };
}

export function keylineProvider(available: boolean, model?: string): RuntimeProviderInput {
  const { id, name, kind, preset, command } = KEYLINE_RUNTIME;
  return { id, name, kind, preset, command, config: model ? { model } : {}, available };
}

function quotaWindow({ remainingTokens: remaining, limitTokens: limit, usedTokens: used = limit - remaining, resetsAt, resetPeriodDays }: AiStatus): RuntimeQuotaWindow {
  const weekly = resetPeriodDays === 7;
  const remainingPercent = limit > 0 ? Math.max(0, Math.min(100, 100 * remaining / limit)) : 0;
  return {
    id: weekly ? "weekly-tokens" : "daily-tokens",
    label: weekly ? "7 天 Token" : "每日 Token",
    limit, remaining, used, ...(resetsAt == null ? {} : { resetsAt }),
    windowMinutes: (weekly ? 7 : 1) * 1440, remainingPercent, usedPercent: 100 - remainingPercent,
    status: remainingPercent === 0 ? "limit_reached" : remainingPercent <= 10 ? "warning" : "ok",
  };
}

export class KeylineAiAdapter implements AgentRuntimeAdapter {
  readonly kind = KEYLINE_RUNTIME.kind;
  private readonly cloud: KeylineCloudService;
  private identity?: string;
  private cached?: { value: Availability; until: number };
  /**
   * Last successfully fetched cloud model catalog for the current account.
   * Retained across post-run quota cache invalidations (`this.cached = undefined`) and
   * 30s quota TTLs so model capability metadata stays available on subsequent turns.
   * Cleared only on `reset()` (sign-out or account switch).
   */
  private lastCatalogQuota?: { account: string; quota: AiStatus };
  private pending?: Promise<Availability>;
  private generation = 0;

  private readonly preferences?: ModelPreferences;
  private readonly sessionStoreDir?: string;

  constructor(cloud: KeylineCloudService, preferences?: ModelPreferences, sessionStoreDir?: string) {
    this.preferences = preferences;
    this.sessionStoreDir = sessionStoreDir;
    this.cloud = cloud;
  }

  reset(): void {
    this.generation++;
    this.identity = undefined;
    this.cached = undefined;
    this.lastCatalogQuota = undefined;
    this.pending = undefined;
    clearPiSessions(this.sessionStoreDir);
  }

  accountChanged(): boolean {
    const next = this.cloud.getAiAccountId();
    if (this.identity === next) return false;
    this.reset();
    this.identity = next;
    return true;
  }

  private async load(account: string): Promise<Availability> {
    const unavailable = (message: string): Availability =>
      ({ probe: { available: false, authState: "unknown", message } });
    if (!this.cloud.supports("ai.chat.v1")) return unavailable("云端版本暂不支持 AI");
    try {
      const response = await this.cloud.requestAi(account, AbortSignal.timeout(6000));
      if (response.status === 401 || response.status === 403) return signedOut;
      if (response.status === 404) return unavailable("云端版本暂不支持 AI");
      if (!response.ok) return unavailable("暂时无法连接云端");
      const data = await response.json() as AiStatus;
      if (data?.enabled === false) return unavailable("云端未开通 AI");
      const quota = data?.enabled === true && readStatus(data);
      if (!quota) return unavailable("无法读取模型和额度");
      return { probe: { available: true, authState: "ready", message: "已连接" }, quota };
    } catch {
      return unavailable("暂时无法连接云端");
    }
  }

  private async state(force = false): Promise<Availability> {
    this.accountChanged();
    if (!this.identity) return signedOut;
    if (!force && this.cached && this.cached.until > Date.now()) return this.cached.value;
    if (this.pending) return this.pending;
    const generation = this.generation;
    const requestedAccount = this.identity;
    this.pending = this.load(requestedAccount).then((value) => {
      if (generation !== this.generation || this.identity !== this.cloud.getAiAccountId()) return signedOut;
      if (value.quota) {
        this.lastCatalogQuota = { account: requestedAccount, quota: value.quota };
      }
      this.cached = { value, until: value.quota
        ? Math.min(
            value.quota.resetsAt ?? Infinity,
            value.quota.prepaid?.nextBonusExpiresAt ?? Infinity,
            Date.now() + 30_000,
          )
        : Date.now() + 5_000 };
      return value;
    }).finally(() => {
      if (generation === this.generation) this.pending = undefined;
    });
    return this.pending;
  }

  async probe(): Promise<RuntimeProbeResult> {
    return (await this.state(true)).probe;
  }

  async auth(force: boolean): Promise<RuntimeAuthStateInfo> {
    const { probe } = await this.state(force);
    return {
      providerId: KEYLINE_RUNTIME_ID, preset: "keyline", checkedAt: Date.now(), detail: probe.message,
      status: probe.available ? "authenticated" : probe.authState === "login_required" ? "unauthenticated" : "unknown",
    };
  }

  private catalog(quota: AiStatus): RuntimeModelCatalog {
    const preferredModel = this.identity && this.preferences?.read(this.identity) || undefined;
    const configuredDefault = preferredModel || quota.model;
    return {
      providerId: KEYLINE_RUNTIME_ID, source: "builtin_catalog", cloudDefault: quota.model,
      preferredModel, configuredDefault,
      models: quota.models.map(m => ({
        ...m,
        isDefault: m.id === configuredDefault,
        supportedReasoningEfforts: m.supportsReasoning && !/^deepseek-/i.test(m.id)
          ? ["off", "low", "medium", "high"]
          : [],
      })),
    };
  }

  private currentQuotaForCatalog(): AiStatus | undefined {
    const account = this.cloud.getAiAccountId();
    if (!account) return undefined;
    if (this.cached?.value.quota && this.identity === account) {
      return this.cached.value.quota;
    }
    if (this.lastCatalogQuota?.account === account) {
      return this.lastCatalogQuota.quota;
    }
    return undefined;
  }

  currentDefault() {
    const quota = this.currentQuotaForCatalog();
    return quota ? this.catalog(quota).configuredDefault : undefined;
  }

  currentCatalog(): RuntimeModelCatalog | undefined {
    const quota = this.currentQuotaForCatalog();
    return quota ? this.catalog(quota) : undefined;
  }

  async models(refresh = false): Promise<RuntimeModelCatalog> {
    const { quota, probe } = await this.state(refresh);
    return quota ? this.catalog(quota)
      : { providerId: KEYLINE_RUNTIME_ID, source: "none", models: [], note: probe.message };
  }

  async setPreferredModel(model: string): Promise<RuntimeModelCatalog> {
    const account = this.cloud.getAiAccountId();
    const { quota, probe } = await this.state(true);
    if (!account || account !== this.cloud.getAiAccountId() || !quota || !this.preferences)
      throw new Error(probe.message || "请重新登录 Keyline。");
    if (model && !quota.models.some(m => m.id === model)) throw new Error("模型不可用，请重新选择。");
    this.preferences.write(account, model);
    return this.catalog(quota);
  }

  async quota(): Promise<Omit<RuntimeQuotaSnapshot, "localUsage">> {
    const { quota, probe } = await this.state(true);
    return {
      providerId: KEYLINE_RUNTIME_ID, preset: "keyline", checkedAt: Date.now(), source: "Keyline 云端",
      billingMode: quota?.prepaid ? "api_key" : "unknown",
      coverage: quota ? "live_quota" : "local_only",
      windows: quota ? [
        quotaWindow(quota),
      ] : [],
      ...(quota?.prepaid ? { prepaid: quota.prepaid, creditsBalance: formatCny(quota.prepaid.balanceCny) } : {}),
      ...(quota?.freeAllowance ? { freeAllowance: quota.freeAllowance } : {}),
      ...(quota ? { modelCatalog: this.catalog(quota), todayModelRequests: quota.usedRequests } : { note: probe.message }),
    };
  }

  async run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void> {
    const account = this.cloud.getAiAccountId();
    if (!account) throw new Error(signedOut.probe.message);
    if (request.provider.id !== KEYLINE_RUNTIME_ID || request.provider.preset !== "keyline") {
      throw new Error("无效的 Keyline AI 引擎。");
    }
    const override = request.agent.runtimeOverride?.model;
    const cachedQuickQuota = request.quickMode && this.lastCatalogQuota?.account === account
      ? this.lastCatalogQuota.quota
      : undefined;
    let quota: AiStatus | undefined;
    let probe: RuntimeProbeResult | undefined;
    if (cachedQuickQuota) {
      const candidateId = (typeof override === "string" && override.trim()) || this.catalog(cachedQuickQuota).configuredDefault;
      if (cachedQuickQuota.models.some(m => m.id === candidateId)) {
        quota = cachedQuickQuota;
      }
    }
    if (!quota) {
      const loaded = await this.state();
      quota = loaded.quota;
      probe = loaded.probe;
    }
    if (!quota || account !== this.cloud.getAiAccountId()) throw new Error(probe?.message || "请检查 Keyline 登录状态。");
    const id = (typeof override === "string" && override.trim()) || this.catalog(quota).configuredDefault;
    const model = quota.models.find(m => m.id === id);
    if (!model) throw new Error("所选模型已不可用，请重新选择。");
    request.signal.throwIfAborted();
    // Pi's SDK builds the completion payload. The local host replaces both the URL and all headers.
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.url !== "https://keyline.invalid/v1/chat/completions" || req.method !== "POST") {
        throw new Error("未授权的模型接口。");
      }
      const body = await req.text();
      if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw new Error("请求过大，请减少或压缩图片后重试。");
      const res = await this.cloud.requestAi(account, AbortSignal.any([request.signal, req.signal]), body);
      if (!res.ok) {
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          this.lastCatalogQuota = undefined;
        }
        if (res.status === 429) emit({ type: "rate_limit", windows: [], limitReached: true, message: "云端额度不足或请求过于频繁。" });
        return res;
      }
      if (!res.headers.get("content-type")?.includes("text/event-stream")) {
        await res.body?.cancel().catch(() => {});
        throw new Error("云端没有返回模型数据流，请检查云端版本。");
      }
      return res;
    };
    try {
      await runPiHarness(request, emit, { fetch: send, accountId: account, model, sessionStoreDir: this.sessionStoreDir });
    } finally {
      this.cached = undefined;
    }
  }

  async runInProcessSubagent(params: {
    request: RuntimeLaunchRequest;
    requestedModel?: string;
    requestedTier?: SubagentModelTier;
    readOnly?: boolean;
    parentModelId?: string;
    staticSystemPrompt: string;
    directTools: readonly AgentTool[];
    promptCacheKeySeed: string;
    emit: (event: RuntimeEvent) => void;
  }): Promise<{ modelId: string }> {
    const account = this.cloud.getAiAccountId();
    if (!account) throw new Error(signedOut.probe.message);
    let quota = this.currentQuotaForCatalog();
    let probe: RuntimeProbeResult | undefined;
    if (!quota) {
      const loaded = await this.state();
      quota = loaded.quota;
      probe = loaded.probe;
    }
    if (!quota || account !== this.cloud.getAiAccountId()) {
      throw new Error(probe?.message || "请检查 Keyline 登录状态。");
    }
    const configuredDefault = this.catalog(quota).configuredDefault || quota.model;
    const selection = resolveKeylineSubagentSelection({
      models: quota.models,
      requestedModel: params.requestedModel,
      requestedTier: params.requestedTier,
      requestedReasoningEffort: params.request.reasoningEffort,
      parentModelId: params.parentModelId,
      defaultModelId: configuredDefault,
      readOnly: params.readOnly,
    });
    const model = selection.model;
    const launchRequest: RuntimeLaunchRequest = !params.request.reasoningEffort && selection.reasoningEffort
      ? { ...params.request, reasoningEffort: selection.reasoningEffort }
      : params.request;
    launchRequest.signal.throwIfAborted();
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.url !== "https://keyline.invalid/v1/chat/completions" || req.method !== "POST") {
        throw new Error("未授权的模型接口。");
      }
      const body = await req.text();
      if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw new Error("请求过大，请减少或压缩图片后重试。");
      const res = await this.cloud.requestAi(account, AbortSignal.any([launchRequest.signal, req.signal]), body);
      if (!res.ok) {
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          this.lastCatalogQuota = undefined;
        }
        if (res.status === 429) {
          params.emit({ type: "rate_limit", windows: [], limitReached: true, message: "云端额度不足或请求过于频繁。" });
        }
        return res;
      }
      if (!res.headers.get("content-type")?.includes("text/event-stream")) {
        await res.body?.cancel().catch(() => {});
        throw new Error("云端没有返回模型数据流，请检查云端版本。");
      }
      return res;
    };
    await runPiHarness(launchRequest, params.emit, {
      fetch: send,
      accountId: account,
      model,
      ephemeralSession: true,
      staticSystemPrompt: params.staticSystemPrompt,
      directTools: params.directTools,
      promptCacheKeySeed: params.promptCacheKeySeed,
    });
    return { modelId: model.id };
  }
}
