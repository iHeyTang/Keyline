import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isEngineAutoPolicyEmpty, normalizeEngineAutoPolicy } from "./auto-router.ts";
import type {
  AgentProfile,
  RuntimeEngineFailoverPolicy,
  RuntimePoolSettings,
  RuntimePresetPoolPolicy,
  RuntimeProviderRecord,
  RuntimeRotationStrategy,
  RuntimeSlotAuthMode,
  RuntimeSlotMeta,
  RuntimeSlotRole,
} from "./protocol.ts";
import {
  failoverTargetIdentity,
  getEngineFailoverRules,
  isSameFailoverTarget,
  matchFailoverRule,
  normalizeEngineFailoverPolicy,
  sameFailoverModelId,
} from "./runtime-failover-policy.ts";
export {
  failoverTargetIdentity,
  getEngineFailoverRules,
  isSameFailoverTarget,
  matchFailoverRule,
  normalizeEngineFailoverPolicy,
  sameFailoverModelId,
};
import {
  findRuntimeCatalogEntry,
  runtimeEngineKey,
  RUNTIME_CATALOG_BY_ID,
  type RuntimeOAuthIsolationSpec,
} from "./runtime-catalog.ts";
import {
  describeFailoverReason,
  resolveProviderChain,
  type FailoverSwitchInfo,
  type ProviderChainResolution,
} from "./runtime-failover.ts";
import type { RuntimeQuickHealth } from "./runtime-quota.ts";

export const RUNTIME_POOL_SETTING_KEY = "runtime_pool_policies";

export const DEFAULT_RUNTIME_PRESET_POOL_POLICY: RuntimePresetPoolPolicy = {
  strategy: "smart_balance",
  stickySession: true,
  lowQuotaThresholdPct: 5,
  defaultCooldownMinutes: 10,
};

export const VALID_ROTATION_STRATEGIES: readonly RuntimeRotationStrategy[] = [
  "smart_balance",
  "fill_then_next",
  "round_robin",
  "off",
];

export const VALID_SLOT_ROLES: readonly RuntimeSlotRole[] = [
  "active",
  "fallback_only",
  "disabled",
];

export const VALID_SLOT_AUTH_MODES: readonly RuntimeSlotAuthMode[] = [
  "default",
  "oauth_isolated",
  "api_key",
  "custom_env",
];

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SENSITIVE_ENV_KEY_RE = /(?:key|token|secret|password|passwd|auth|credential)/i;

const SLOT_CONFIG_RESERVED_KEYS = [
  "slotLabel",
  "authMode",
  "isolatedDir",
  "isolationEnvVar",
  "poolRole",
  "poolOrder",
  "env",
  "model",
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_RE.test(key);
}

export function maskEnvValue(key: string, value: string): string {
  const clean = value.trim();
  if (!clean) return "";
  if (!isSensitiveEnvKey(key)) return clean;
  if (clean.length <= 8) return "••••••••";
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function sanitizeEnvMap(raw?: Record<string, unknown> | null): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!SAFE_ENV_KEY_RE.test(key)) continue;
    if (typeof v !== "string") continue;
    if (/[\u0000\r\n]/.test(v)) continue;
    const val = v.trim();
    if (!val) continue;
    out[key] = val;
  }
  return out;
}

export function validateEnvKey(key: string): string {
  const clean = key.trim();
  if (!SAFE_ENV_KEY_RE.test(clean)) {
    throw new Error(`环境变量名「${key}」格式无效，仅允许字母、数字与下划线且不能以数字开头。`);
  }
  return clean;
}

export function isPrimaryCatalogProvider(
  provider: Pick<RuntimeProviderRecord, "id" | "preset">,
): boolean {
  if (RUNTIME_CATALOG_BY_ID.has(provider.id)) return true;
  if (provider.preset && provider.id === `rt:${provider.preset}`) return true;
  return false;
}

export function isAdditionalRuntimeSlot(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "config">,
): boolean {
  return !isPrimaryCatalogProvider(provider);
}

export function getProviderSlotMeta(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "config">,
): RuntimeSlotMeta {
  const cfg = asRecord(provider.config) ?? {};
  const rawLabel = typeof cfg.slotLabel === "string" ? cfg.slotLabel.trim() : "";
  const rawAuthMode = typeof cfg.authMode === "string" ? cfg.authMode.trim() : "";
  const authMode: RuntimeSlotAuthMode = VALID_SLOT_AUTH_MODES.includes(rawAuthMode as RuntimeSlotAuthMode)
    ? (rawAuthMode as RuntimeSlotAuthMode)
    : isPrimaryCatalogProvider(provider)
      ? "default"
      : "custom_env";
  const isolatedDir = typeof cfg.isolatedDir === "string" && cfg.isolatedDir.trim()
    ? cfg.isolatedDir.trim()
    : undefined;
  const isolationEnvVar = typeof cfg.isolationEnvVar === "string" && cfg.isolationEnvVar.trim()
    ? cfg.isolationEnvVar.trim()
    : undefined;
  const rawRole = typeof cfg.poolRole === "string" ? cfg.poolRole.trim() : "";
  const poolRole: RuntimeSlotRole = VALID_SLOT_ROLES.includes(rawRole as RuntimeSlotRole)
    ? (rawRole as RuntimeSlotRole)
    : "active";
  const poolOrder = typeof cfg.poolOrder === "number" && Number.isFinite(cfg.poolOrder)
    ? Math.max(0, Math.round(cfg.poolOrder))
    : undefined;
  const env = sanitizeEnvMap(asRecord(cfg.env));
  return {
    ...(rawLabel ? { slotLabel: rawLabel } : {}),
    authMode,
    ...(isolatedDir ? { isolatedDir } : {}),
    ...(isolationEnvVar ? { isolationEnvVar } : {}),
    poolRole,
    ...(poolOrder !== undefined ? { poolOrder } : {}),
    env,
  };
}

const COMMON_API_KEY_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "CURSOR_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "GH_TOKEN",
  "FACTORY_API_KEY",
  "AMP_API_KEY",
  "DASHSCOPE_API_KEY",
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "QODER_PERSONAL_ACCESS_TOKEN",
  "CODEBUDDY_API_KEY",
  "CODEBUDDY_AUTH_TOKEN",
] as const;

export function isOAuthIsolatedSlot(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "config"> | null,
): boolean {
  if (!provider) return false;
  return getProviderSlotMeta(provider).authMode === "oauth_isolated";
}

/**
 * Returns true when a slot represents a vendor OAuth / consumer subscription login
 * rather than an explicit API key or custom endpoint slot.
 */
export function isOAuthSubscriptionSlot(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "config"> | null,
): boolean {
  if (!provider) return false;
  const meta = getProviderSlotMeta(provider);
  if (meta.authMode === "oauth_isolated") return true;
  if (meta.authMode === "api_key" || meta.authMode === "custom_env") return false;
  const entry = findRuntimeCatalogEntry(provider);
  const presetApiKeys = (entry?.multiSlotSpec?.apiKeyPresets ?? []).map((p) => p.apiKeyEnvVar);
  for (const key of [...presetApiKeys, ...COMMON_API_KEY_ENV_VARS]) {
    if (meta.env[key]?.trim()) return false;
  }
  return true;
}

/**
 * Strict compliance gate: isolated OAuth slots (`oauth_isolated`) are bind-only
 * (for separating Work vs Personal accounts per partner/project) and NEVER
 * participate in automated same-vendor rotation or failover pooling.
 * Default primary slots may still fail over to compliant `api_key` / `custom_env`
 * slots (e.g. "Main Subscription + Pay-As-You-Go API Key Fallback"), and multiple
 * API Key / BYOK slots rotate freely.
 */
export function isSlotEligibleForAutoPool(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "config"> | null,
): boolean {
  if (!provider) return false;
  return !isOAuthIsolatedSlot(provider);
}

/**
 * Returns true when chaining `primary -> candidate` as a fallback would violate
 * strict anti-pooling compliance (two OAuth subscription slots of the same vendor).
 */
export function isSameVendorOAuthFallbackBlocked(
  primary: Pick<RuntimeProviderRecord, "id" | "preset" | "config">,
  candidate: Pick<RuntimeProviderRecord, "id" | "preset" | "config">,
): boolean {
  if (primary.id === candidate.id) return false;
  const primaryPreset = (primary.preset ?? findRuntimeCatalogEntry(primary)?.preset)?.toLowerCase();
  const candPreset = (candidate.preset ?? findRuntimeCatalogEntry(candidate)?.preset)?.toLowerCase();
  if (!primaryPreset || !candPreset || primaryPreset !== candPreset) return false;
  if (!isPoolableRuntimePreset(primaryPreset)) return false;
  if (isOAuthIsolatedSlot(candidate)) return true;
  return isOAuthSubscriptionSlot(primary) && isOAuthSubscriptionSlot(candidate);
}

export function extractProviderConfigEnv(
  provider?: Pick<RuntimeProviderRecord, "config"> | null,
): Record<string, string> {
  if (!provider) return {};
  const cfg = asRecord(provider.config);
  return sanitizeEnvMap(asRecord(cfg?.env));
}

/**
 * Merges freshly discovered preset defaults with any user-configured slot metadata
 * (slotLabel, poolRole, poolOrder, env, model, isolatedDir) so re-scanning never wipes slot config.
 */
export function mergePreservedProviderConfig(
  discoveredConfig: Record<string, unknown>,
  existingConfig?: Record<string, unknown> | null,
): Record<string, unknown> {
  const existing = asRecord(existingConfig);
  if (!existing) return { ...discoveredConfig };
  const merged: Record<string, unknown> = { ...discoveredConfig };
  for (const key of SLOT_CONFIG_RESERVED_KEYS) {
    if (existing[key] !== undefined) {
      merged[key] = existing[key];
    }
  }
  return merged;
}

export function sortPresetPoolSlots<
  T extends Pick<RuntimeProviderRecord, "id" | "preset" | "config" | "createdAt">,
>(slots: readonly T[]): T[] {
  return [...slots].sort((a, b) => {
    const metaA = getProviderSlotMeta(a);
    const metaB = getProviderSlotMeta(b);
    const orderA = metaA.poolOrder ?? (isPrimaryCatalogProvider(a) ? 0 : 100);
    const orderB = metaB.poolOrder ?? (isPrimaryCatalogProvider(b) ? 0 : 100);
    if (orderA !== orderB) return orderA - orderB;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
}

export function isPoolableRuntimePreset(preset?: string | null): boolean {
  const clean = preset?.trim().toLowerCase();
  return Boolean(clean && clean !== "custom" && clean !== "acp");
}

export function getPresetPoolSlots(
  allProviders: readonly RuntimeProviderRecord[],
  preset?: string | null,
): RuntimeProviderRecord[] {
  const clean = preset?.trim().toLowerCase();
  if (!isPoolableRuntimePreset(clean)) return [];
  const matching = allProviders.filter((p) => {
    const pPreset = (p.preset ?? findRuntimeCatalogEntry(p)?.preset)?.toLowerCase();
    return pPreset === clean;
  });
  return sortPresetPoolSlots(matching);
}

export function isAgentSlotPinned(
  agent?: { runtimeOverride?: Record<string, unknown> } | null,
): boolean {
  return agent?.runtimeOverride?.pinProviderSlot === true;
}

export function withAgentSlotPinned(
  existingOverride: Record<string, unknown> | undefined,
  pinned: boolean,
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...(existingOverride ?? {}) };
  if (pinned) {
    next.pinProviderSlot = true;
  } else {
    delete next.pinProviderSlot;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function resolveRuntimeProfilesRoot(dataDir: string): string {
  return resolve(join(dataDir, "runtime-profiles"));
}

export function buildIsolatedSlotDirPath(dataDir: string, slotId: string): string {
  const safeSlug = slotId
    .replace(/^rt:/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "slot";
  return join(resolveRuntimeProfilesRoot(dataDir), safeSlug);
}

/**
 * Ensures an isolated OAuth profile directory and any companion subdirectories / seed files exist,
 * returning the exact environment variables to attach to the slot.
 */
export function ensureIsolatedSlotDir(params: {
  dataDir: string;
  slotId: string;
  oauthSpec: RuntimeOAuthIsolationSpec;
  existingDir?: string;
}): { isolatedDir: string; env: Record<string, string> } {
  const profilesRoot = resolveRuntimeProfilesRoot(params.dataDir);
  const isolatedDir = params.existingDir?.trim()
    ? resolve(params.existingDir.trim())
    : buildIsolatedSlotDirPath(params.dataDir, params.slotId);

  if (isolatedDir !== profilesRoot && !isolatedDir.startsWith(`${profilesRoot}${sep}`)) {
    throw new Error("隔离目录路径必须位于 Keyline 托管目录内。");
  }

  mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {
    [params.oauthSpec.envVar]: isolatedDir,
  };

  for (const extra of params.oauthSpec.extraEnvVars ?? []) {
    const sub = join(isolatedDir, extra.subdir);
    mkdirSync(sub, { recursive: true, mode: 0o700 });
    env[extra.envVar] = sub;
  }

  for (const seed of params.oauthSpec.seedFiles ?? []) {
    const targetPath = join(isolatedDir, seed.relativePath);
    if (!existsSync(targetPath)) {
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
      writeFileSync(targetPath, seed.content, { encoding: "utf8", mode: 0o600 });
    }
  }

  return { isolatedDir, env };
}

export function removeIsolatedSlotDirIfManaged(dataDir: string, isolatedDir?: string): boolean {
  if (!isolatedDir?.trim()) return false;
  const profilesRoot = resolveRuntimeProfilesRoot(dataDir);
  const target = resolve(isolatedDir.trim());
  if (!target.startsWith(`${profilesRoot}${sep}`)) {
    return false;
  }
  try {
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
      return true;
    }
  } catch {
    // Non-fatal cleanup error
  }
  return false;
}

export function normalizePresetPoolPolicy(
  raw?: Partial<RuntimePresetPoolPolicy> | Record<string, unknown> | null,
): RuntimePresetPoolPolicy {
  const rec = asRecord(raw);
  const rawStrategy = typeof rec?.strategy === "string" ? rec.strategy.trim() : "";
  const strategy: RuntimeRotationStrategy = VALID_ROTATION_STRATEGIES.includes(rawStrategy as RuntimeRotationStrategy)
    ? (rawStrategy as RuntimeRotationStrategy)
    : DEFAULT_RUNTIME_PRESET_POOL_POLICY.strategy;
  const stickySession = rec?.stickySession === false ? false : true;
  const rawThreshold = Number(rec?.lowQuotaThresholdPct);
  const lowQuotaThresholdPct = Number.isFinite(rawThreshold)
    ? Math.max(0, Math.min(50, Math.round(rawThreshold)))
    : DEFAULT_RUNTIME_PRESET_POOL_POLICY.lowQuotaThresholdPct;
  const rawCooldown = Number(rec?.defaultCooldownMinutes);
  const defaultCooldownMinutes = Number.isFinite(rawCooldown)
    ? Math.max(1, Math.min(180, Math.round(rawCooldown)))
    : DEFAULT_RUNTIME_PRESET_POOL_POLICY.defaultCooldownMinutes;
  return {
    strategy,
    stickySession,
    lowQuotaThresholdPct,
    defaultCooldownMinutes,
  };
}

export interface RuntimeExecutionTarget {
  provider: RuntimeProviderRecord;
  /** Explicit target model for this step. Omitted means inherit slot/CLI default (or partner override on primary). */
  model?: string;
  /** True when this step was introduced by a failover rule's backup list (including same-engine model backups). */
  isBackup?: boolean;
}

function isExecutionTarget(
  value: RuntimeProviderRecord | RuntimeExecutionTarget,
): value is RuntimeExecutionTarget {
  return "provider" in value && Boolean((value as RuntimeExecutionTarget).provider);
}

/** Resolve a single attempt without changing the partner or a shared slot's defaults. */
export function resolveRuntimeAttempt(
  agent: AgentProfile,
  providerOrTarget: RuntimeProviderRecord | RuntimeExecutionTarget,
  bound: RuntimeProviderRecord | undefined,
  settings: RuntimePoolSettings,
) {
  const isTarget = isExecutionTarget(providerOrTarget);
  const provider = isTarget ? providerOrTarget.provider : providerOrTarget;
  const targetModel = isTarget ? providerOrTarget.model?.trim() || undefined : undefined;
  const isBackup = isTarget ? Boolean(providerOrTarget.isBackup) : false;

  const boundKey = bound && runtimeEngineKey(bound);
  const targetKey = runtimeEngineKey(provider);
  const sameEngine = provider.id === agent.runtimeProviderId || targetKey === boundKey;

  let runtimeOverride: Record<string, unknown> | undefined;
  if (isBackup) {
    if (sameEngine) {
      // Same-engine model failover preserves non-model slot/arg overrides while switching model.
      runtimeOverride = targetModel
        ? { ...(agent.runtimeOverride ?? {}), model: targetModel }
        : agent.runtimeOverride;
    } else {
      // A different engine must never inherit the original model, arguments or environment.
      runtimeOverride = targetModel ? { model: targetModel } : undefined;
    }
  } else if (isTarget) {
    runtimeOverride = sameEngine
      ? agent.runtimeOverride
      : (targetModel ? { model: targetModel } : undefined);
  } else {
    // Legacy call site passing a bare RuntimeProviderRecord without RuntimeExecutionTarget.
    const inherited = sameEngine ? agent.runtimeOverride : undefined;
    let backupModel: string | undefined;
    if (!sameEngine && boundKey) {
      const primaryModel = (typeof agent.runtimeOverride?.model === "string" && agent.runtimeOverride.model.trim())
        || (typeof bound?.config?.model === "string" && bound.config.model.trim())
        || undefined;
      const matched = matchFailoverRule(settings.failoverByEngine?.[boundKey], primaryModel, boundKey);
      backupModel = matched?.backups.find((target) => target.engineKey === targetKey)?.model
        ?? settings.failoverByEngine?.[boundKey]?.backupModels?.[targetKey];
    }
    runtimeOverride = backupModel ? { model: backupModel } : inherited;
  }

  const attemptAgent = provider.id === agent.runtimeProviderId && runtimeOverride === agent.runtimeOverride
    ? agent
    : { ...agent, runtimeProviderId: provider.id, runtimeOverride };
  const model = (typeof runtimeOverride?.model === "string" && runtimeOverride.model.trim())
    || (typeof provider.config?.model === "string" && provider.config.model.trim())
    || undefined;
  return { agent: attemptAgent, model };
}

export function isEngineBackupSlot(provider: RuntimeProviderRecord): boolean {
  return getProviderSlotMeta(provider).poolRole !== "disabled" && isSlotEligibleForAutoPool(provider);
}

export function normalizeRuntimePoolSettings(
  raw?: Partial<RuntimePoolSettings> | Record<string, unknown> | null,
): RuntimePoolSettings {
  const rec = asRecord(raw);
  const rawByPreset = asRecord(rec?.byPreset);
  const byPreset: Record<string, RuntimePresetPoolPolicy> = {};
  if (rawByPreset) {
    for (const [preset, policy] of Object.entries(rawByPreset)) {
      const clean = preset.trim().toLowerCase();
      if (!clean) continue;
      byPreset[clean] = normalizePresetPoolPolicy(policy as Partial<RuntimePresetPoolPolicy>);
    }
  }
  const failoverByEngine = Object.fromEntries(
    Object.entries(asRecord(rec?.failoverByEngine) ?? {})
      .map(([key, policy]) => [key, normalizeEngineFailoverPolicy(policy, key)] as const)
      .filter(([, policy]) => (policy.rules?.length ?? 0) > 0 || policy.backupEngineKeys.length > 0),
  );
  const autoByEngine = Object.fromEntries(
    Object.entries(asRecord(rec?.autoByEngine) ?? {})
      .map(([key, policy]) => [key, normalizeEngineAutoPolicy(policy)] as const)
      .filter(([, policy]) => !isEngineAutoPolicyEmpty(policy)),
  );
  return {
    byPreset,
    ...(Object.keys(failoverByEngine).length ? { failoverByEngine } : {}),
    ...(Object.keys(autoByEngine).length ? { autoByEngine } : {}),
  };
}

export function getPresetPoolPolicy(
  settings: RuntimePoolSettings,
  preset?: string | null,
): RuntimePresetPoolPolicy {
  const clean = preset?.trim().toLowerCase();
  if (!clean) return { ...DEFAULT_RUNTIME_PRESET_POOL_POLICY };
  return settings.byPreset[clean]
    ? { ...settings.byPreset[clean]! }
    : { ...DEFAULT_RUNTIME_PRESET_POOL_POLICY };
}

export function mergeRuntimePoolPolicyPatch(
  current: RuntimePoolSettings,
  preset: string,
  patch: Partial<RuntimePresetPoolPolicy>,
): RuntimePoolSettings {
  const clean = preset.trim().toLowerCase();
  if (!clean) return current;
  const existing = getPresetPoolPolicy(current, clean);
  const merged = normalizePresetPoolPolicy({
    ...existing,
    ...patch,
  });
  return {
    ...current,
    byPreset: {
      ...current.byPreset,
      [clean]: merged,
    },
  };
}

export interface PooledProviderChainResolution extends ProviderChainResolution {
  /** Ordered `(provider, model)` execution targets, including same-engine model backups. */
  targets?: RuntimeExecutionTarget[];
  /** Present when multi-slot pool scheduling actively selected the initial provider. */
  poolSelection?: {
    preset: string;
    strategy: RuntimeRotationStrategy;
    selectedProviderId: string;
    reason: "sticky_session" | "smart_balance" | "fill_then_next" | "round_robin" | "fallback_slot";
  };
}

function isProviderHealthy(
  provider: RuntimeProviderRecord,
  health?: RuntimeQuickHealth,
): boolean {
  if (!provider.available) return false;
  if (!health) return true;
  return health.status !== "rate_limited" && health.status !== "unavailable";
}

function remainingQuotaPercent(health?: RuntimeQuickHealth): number | undefined {
  const used = health?.quotaRoutingUsedPercent === undefined ? health?.maxUsedPercent : health.quotaRoutingUsedPercent;
  if (typeof used !== "number" || !Number.isFinite(used)) {
    return undefined;
  }
  return Math.max(0, Math.min(100, 100 - used));
}

interface RuntimeChainInput {
  primaryProviderId: string;
  primaryModel?: string;
  pinProviderSlot?: boolean;
  fallbackProviderIds?: readonly string[];
  overrideProviderId?: string;
  stickyProviderId?: string;
  allProviders: readonly RuntimeProviderRecord[];
  poolSettings?: RuntimePoolSettings;
  getHealth?: (provider: RuntimeProviderRecord, model?: string) => RuntimeQuickHealth;
  advanceCursor?: boolean;
}

export class RuntimePoolScheduler {
  private readonly rrCursorByPreset = new Map<string, number>();
  private readonly inFlightByProviderId = new Map<string, number>();

  acquire(providerId: string): void {
    const clean = providerId.trim();
    if (!clean) return;
    this.inFlightByProviderId.set(clean, (this.inFlightByProviderId.get(clean) ?? 0) + 1);
  }

  release(providerId: string): void {
    const clean = providerId.trim();
    if (!clean) return;
    const next = (this.inFlightByProviderId.get(clean) ?? 0) - 1;
    if (next <= 0) {
      this.inFlightByProviderId.delete(clean);
    } else {
      this.inFlightByProviderId.set(clean, next);
    }
  }

  getInFlightCount(providerId: string): number {
    return this.inFlightByProviderId.get(providerId) ?? 0;
  }

  snapshotInFlight(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, count] of this.inFlightByProviderId.entries()) {
      if (count > 0) out[id] = count;
    }
    return out;
  }

  resetCursors(): void {
    this.rrCursorByPreset.clear();
  }

  /**
   * Orders healthy candidates for a single preset pool according to strategy,
   * in-flight concurrency, remaining quota, and round-robin cursor.
   */
  private orderHealthySlots(params: {
    preset: string;
    slots: readonly RuntimeProviderRecord[];
    policy: RuntimePresetPoolPolicy;
    healthById: ReadonlyMap<string, RuntimeQuickHealth | undefined>;
    advanceCursor: boolean;
  }): RuntimeProviderRecord[] {
    const { preset, slots, policy, healthById, advanceCursor } = params;
    if (slots.length <= 1) return [...slots];

    const cursor = this.rrCursorByPreset.get(preset) ?? 0;
    const len = slots.length;

    if (policy.strategy === "round_robin") {
      const start = ((cursor % len) + len) % len;
      const rotated = [...slots.slice(start), ...slots.slice(0, start)];
      if (advanceCursor) {
        this.rrCursorByPreset.set(preset, (start + 1) % len);
      }
      return rotated;
    }

    if (policy.strategy === "fill_then_next") {
      const aboveThreshold: RuntimeProviderRecord[] = [];
      const belowThreshold: RuntimeProviderRecord[] = [];
      for (const slot of slots) {
        const rem = remainingQuotaPercent(healthById.get(slot.id));
        if (rem !== undefined && rem <= policy.lowQuotaThresholdPct) {
          belowThreshold.push(slot);
        } else {
          aboveThreshold.push(slot);
        }
      }
      return [...aboveThreshold, ...belowThreshold];
    }

    // smart_balance:
    // 1. Prefer slots above lowQuotaThresholdPct over near-exhausted slots
    // 2. Prefer slots with fewer in-flight concurrent runs
    // 3. If both have live remaining quota differing by >= 5%, prefer higher remaining quota
    // 4. Tie-break by round-robin offset from cursor so equal / no-quota slots rotate smoothly
    const start = ((cursor % len) + len) % len;
    const rrOffset = new Map<string, number>();
    slots.forEach((slot, idx) => {
      rrOffset.set(slot.id, (idx - start + len) % len);
    });

    const scored = slots.map((slot) => {
      const rem = remainingQuotaPercent(healthById.get(slot.id));
      const below = rem !== undefined && rem <= policy.lowQuotaThresholdPct ? 1 : 0;
      const inFlight = this.getInFlightCount(slot.id);
      return {
        slot,
        below,
        inFlight,
        rem,
        rr: rrOffset.get(slot.id) ?? 0,
      };
    });

    scored.sort((a, b) => {
      if (a.below !== b.below) return a.below - b.below;
      if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
      if (a.rem !== undefined && b.rem !== undefined && Math.abs(a.rem - b.rem) >= 5) {
        return b.rem - a.rem;
      }
      return a.rr - b.rr;
    });

    const ordered = scored.map((item) => item.slot);
    if (advanceCursor && ordered.length > 0) {
      const chosenOrigIdx = slots.findIndex((s) => s.id === ordered[0]!.id);
      if (chosenOrigIdx >= 0) {
        this.rrCursorByPreset.set(preset, (chosenOrigIdx + 1) % len);
      }
    }
    return ordered;
  }

  resolveEngineProviderChain(params: Omit<RuntimeChainInput, "fallbackProviderIds">): PooledProviderChainResolution {
    const bound = params.allProviders.find((provider) => provider.id === params.primaryProviderId);
    const boundKey = bound && runtimeEngineKey(bound);
    const policy = boundKey ? params.poolSettings?.failoverByEngine?.[boundKey] : undefined;
    const effectivePrimaryModel = params.primaryModel?.trim()
      || (typeof bound?.config?.model === "string" && bound.config.model.trim())
      || undefined;
    const primaryHealthGetter = params.getHealth
      ? (provider: RuntimeProviderRecord) => params.getHealth!(provider, effectivePrimaryModel)
      : undefined;
    const matchedRule = bound && boundKey
      ? matchFailoverRule(policy, effectivePrimaryModel, boundKey)
      : undefined;

    if (!bound || !boundKey || !matchedRule?.backups.length) {
      const resolved = this.resolvePooledProviderChain({ ...params, getHealth: primaryHealthGetter });
      return {
        ...resolved,
        targets: resolved.chain.map((provider) => ({
          provider,
          ...(effectivePrimaryModel ? { model: effectivePrimaryModel } : {}),
          isBackup: false,
        })),
      };
    }

    const rawPreferred = params.overrideProviderId ? undefined : matchedRule.preferredBackup;
    const preferredAlreadyActive = Boolean(
      rawPreferred
      && rawPreferred.engineKey === boundKey
      && effectivePrimaryModel
      && sameFailoverModelId(rawPreferred.model, effectivePrimaryModel),
    );
    const preferred = preferredAlreadyActive ? undefined : rawPreferred;
    const orderedBackupSpecs = preferred
      ? [preferred, ...matchedRule.backups.filter((spec) => !isSameFailoverTarget(spec, preferred))]
      : matchedRule.backups;

    const backupTargets: RuntimeExecutionTarget[] = [];
    const seenBackupSteps = new Set<string>();
    const pushBackupTarget = (provider: RuntimeProviderRecord, model?: string) => {
      const cleanModel = model?.trim() || undefined;
      const stepKey = `${provider.id}::${(cleanModel ?? "").toLowerCase()}`;
      if (seenBackupSteps.has(stepKey)) return;
      seenBackupSteps.add(stepKey);
      backupTargets.push({
        provider,
        ...(cleanModel ? { model: cleanModel } : {}),
        isBackup: true,
      });
    };

    for (const spec of orderedBackupSpecs) {
      const specModel = spec.model?.trim() || undefined;
      if (spec.engineKey === boundKey) {
        // Same-engine model failover requires a distinct concrete model.
        if (!specModel || (effectivePrimaryModel && sameFailoverModelId(specModel, effectivePrimaryModel))) {
          continue;
        }
        const sameEngineSlots = params.pinProviderSlot || isOAuthIsolatedSlot(bound)
          ? [bound]
          : (() => {
            const eligible = params.allProviders.filter((provider) =>
              runtimeEngineKey(provider) === boundKey && isEngineBackupSlot(provider),
            );
            const representative = eligible.find((provider) => provider.id === bound.id)
              ?? eligible.find(isPrimaryCatalogProvider)
              ?? eligible[0];
            if (!representative) return [bound];
            return this.resolvePooledProviderChain({
              primaryProviderId: representative.id,
              allProviders: eligible,
              poolSettings: params.poolSettings,
              getHealth: params.getHealth ? (provider) => params.getHealth!(provider, specModel) : undefined,
              advanceCursor: false,
            }).chain;
          })();
        for (const slot of sameEngineSlots) {
          pushBackupTarget(slot, specModel);
        }
        continue;
      }

      const eligible = params.allProviders.filter((provider) =>
        runtimeEngineKey(provider) === spec.engineKey
        && isEngineBackupSlot(provider)
        && !isSameVendorOAuthFallbackBlocked(bound, provider),
      );
      const representative = eligible.find(isPrimaryCatalogProvider) ?? eligible[0];
      if (!representative) continue;
      const expanded = this.resolvePooledProviderChain({
        primaryProviderId: representative.id,
        allProviders: eligible,
        poolSettings: params.poolSettings,
        getHealth: params.getHealth ? (provider) => params.getHealth!(provider, specModel) : undefined,
        advanceCursor: false,
      }).chain;
      for (const slot of expanded) {
        pushBackupTarget(slot, specModel);
      }
    }

    if (params.overrideProviderId?.trim()) {
      const overrideResolved = this.resolvePooledProviderChain({
        ...params,
        getHealth: primaryHealthGetter,
        fallbackProviderIds: [],
      });
      const overrideTargets: RuntimeExecutionTarget[] = overrideResolved.chain.map((provider) => ({
        provider,
        ...(provider.id === bound.id && effectivePrimaryModel ? { model: effectivePrimaryModel } : {}),
        isBackup: false,
      }));
      const seen = new Set(overrideTargets.map((t) => `${t.provider.id}::${(t.model ?? "").toLowerCase()}`));
      for (const backup of backupTargets) {
        const stepKey = `${backup.provider.id}::${(backup.model ?? "").toLowerCase()}`;
        if (seen.has(stepKey)) continue;
        seen.add(stepKey);
        overrideTargets.push(backup);
      }
      return {
        ...overrideResolved,
        chain: overrideTargets.map((target) => target.provider),
        targets: overrideTargets,
      };
    }

    const primary = this.resolvePooledProviderChain({ ...params, getHealth: primaryHealthGetter, advanceCursor: false });
    const primaryTargets: RuntimeExecutionTarget[] = primary.chain.map((provider) => ({
      provider,
      ...(effectivePrimaryModel ? { model: effectivePrimaryModel } : {}),
      isBackup: false,
    }));
    const targetHealth = (target: RuntimeExecutionTarget) => params.getHealth?.(target.provider, target.model);
    const healthyTarget = (target: RuntimeExecutionTarget) => isProviderHealthy(target.provider, targetHealth(target));
    const healthyBackup = backupTargets.filter(healthyTarget);
    const unhealthyBackup = backupTargets.filter((target) => !healthyTarget(target));

    if (!preferred && healthyBackup.length === 0) {
      const resolved = this.resolvePooledProviderChain({ ...params, getHealth: primaryHealthGetter });
      const resolvedPrimaryTargets: RuntimeExecutionTarget[] = resolved.chain.map((provider) => ({
        provider,
        ...(effectivePrimaryModel ? { model: effectivePrimaryModel } : {}),
        isBackup: false,
      }));
      const combinedTargets = [...resolvedPrimaryTargets, ...backupTargets];
      return {
        ...resolved,
        chain: combinedTargets.map((target) => target.provider),
        targets: combinedTargets,
      };
    }

    const reservesQuota = (target: RuntimeExecutionTarget) => {
      if (!matchedRule.reservePercent) return false;
      const remaining = remainingQuotaPercent(targetHealth(target));
      return remaining !== undefined && remaining <= matchedRule.reservePercent;
    };
    const primaryHealthy = primaryTargets.filter(healthyTarget);
    const reservedPrimary = primaryHealthy.filter(reservesQuota);

    // Manual selection excludes the main model/engine. Automatic reservation only
    // changes priority: a backup can still fail after a healthy preflight.
    const targets: RuntimeExecutionTarget[] = preferred
      ? [...healthyBackup, ...unhealthyBackup]
      : [
          ...primaryHealthy.filter((target) => !reservedPrimary.includes(target)),
          ...healthyBackup,
          ...reservedPrimary,
          ...primaryTargets.filter((target) => !healthyTarget(target) && !reservesQuota(target)),
          ...unhealthyBackup,
        ];
    const chain = targets.map((target) => target.provider);

    if (!preferred && primaryHealthy[0] === targets[0] && primaryTargets[0] === targets[0]) {
      const resolved = this.resolvePooledProviderChain({ ...params, getHealth: primaryHealthGetter });
      return { ...resolved, chain, targets };
    }

    const chosen = targets[0];
    if (!chosen || !chosen.isBackup || !healthyTarget(chosen)) {
      return {
        chain,
        targets,
        ...(primary.preflightSwitch && chosen && chosen.provider.id === primary.preflightSwitch.toProvider.id
          ? { preflightSwitch: primary.preflightSwitch }
          : {}),
      };
    }

    const fromProvider = primary.preflightSwitch?.fromProvider ?? bound;
    const sameEngineSwitch = runtimeEngineKey(chosen.provider) === boundKey;
    const toModel = chosen.model
      || (typeof chosen.provider.config?.model === "string" && chosen.provider.config.model.trim())
      || undefined;
    const reason = preferred
      ? (sameEngineSwitch ? "手动切换至备用模型" : "手动切换至备用引擎")
      : reservedPrimary.length > 0
        ? `主引擎剩余额度已达到 ${matchedRule.reservePercent}% 自动切换阈值`
        : describeFailoverReason(undefined, params.getHealth?.(fromProvider, effectivePrimaryModel));
    return {
      chain,
      targets,
      preflightSwitch: {
        fromProvider,
        ...(effectivePrimaryModel ? { fromModel: effectivePrimaryModel } : {}),
        toProvider: chosen.provider,
        ...(toModel ? { toModel } : {}),
        reason,
        stage: "preflight",
      },
    };
  }

  /**
   * Resolves the ordered execution chain for an agent run, combining:
   * - Same-preset multi-slot rotation pool (unless pinned, single-slot, override, or strategy === "off")
   * - Active session stickiness to preserve CLI resume & prompt caching
   * - Fallback-only slots (e.g. pay-as-you-go API key backups)
   * - Cross-engine `fallbackProviderIds` chain (expanding multi-slot fallback engines automatically)
   */
  resolvePooledProviderChain(params: RuntimeChainInput): PooledProviderChainResolution {
    const byId = new Map(params.allProviders.map((p) => [p.id, p]));
    const advanceCursor = params.advanceCursor !== false;

    // Explicit one-off override (e.g. "retry with runtime") bypasses pool rotation
    if (params.overrideProviderId?.trim()) {
      return resolveProviderChain({
        primaryProviderId: params.primaryProviderId,
        fallbackProviderIds: params.fallbackProviderIds,
        overrideProviderId: params.overrideProviderId,
        allProviders: params.allProviders,
        getHealth: params.getHealth,
      });
    }

    const primary = byId.get(params.primaryProviderId.trim());
    if (!primary) {
      return resolveProviderChain({
        primaryProviderId: params.primaryProviderId,
        fallbackProviderIds: params.fallbackProviderIds,
        allProviders: params.allProviders,
        getHealth: params.getHealth,
      });
    }

    const poolSettings = params.poolSettings ?? { byPreset: {} };
    const rawPrimaryPreset = (primary.preset ?? findRuntimeCatalogEntry(primary)?.preset)?.toLowerCase();
    const primaryPreset = isPoolableRuntimePreset(rawPrimaryPreset) ? rawPrimaryPreset : undefined;
    const primaryIsBindOnlyOAuth = isOAuthIsolatedSlot(primary);

    // Strict compliance: never allow manual fallbackProviderIds to chain two OAuth slots of the same vendor.
    const safeFallbackIds = (params.fallbackProviderIds ?? []).filter((fbId) => {
      const fb = byId.get(fbId.trim());
      if (!fb) return true;
      return !isSameVendorOAuthFallbackBlocked(primary, fb);
    });

    const allPresetSlots = primaryPreset ? getPresetPoolSlots(params.allProviders, primaryPreset) : [primary];
    const enabledPresetSlots = allPresetSlots.filter(
      (slot) => getProviderSlotMeta(slot).poolRole !== "disabled" && isSlotEligibleForAutoPool(slot),
    );
    const policy = getPresetPoolPolicy(poolSettings, primaryPreset);

    const useSamePresetPool = Boolean(
      !params.pinProviderSlot
      && !primaryIsBindOnlyOAuth
      && primaryPreset
      && enabledPresetSlots.length > 1
      && policy.strategy !== "off",
    );

    if (!useSamePresetPool) {
      return resolveProviderChain({
        primaryProviderId: params.primaryProviderId,
        fallbackProviderIds: safeFallbackIds,
        allProviders: params.allProviders,
        getHealth: params.getHealth,
      });
    }

    const healthById = new Map<string, RuntimeQuickHealth | undefined>();
    const readHealth = (provider: RuntimeProviderRecord): RuntimeQuickHealth | undefined => {
      if (!healthById.has(provider.id)) {
        healthById.set(provider.id, params.getHealth?.(provider));
      }
      return healthById.get(provider.id);
    };

    const activeSlots: RuntimeProviderRecord[] = [];
    const fallbackOnlySlots: RuntimeProviderRecord[] = [];
    for (const slot of enabledPresetSlots) {
      readHealth(slot);
      const role = getProviderSlotMeta(slot).poolRole;
      if (role === "fallback_only") {
        fallbackOnlySlots.push(slot);
      } else {
        activeSlots.push(slot);
      }
    }

    const healthyActive = activeSlots.filter((s) => isProviderHealthy(s, healthById.get(s.id)));
    const unhealthyActive = activeSlots.filter((s) => !isProviderHealthy(s, healthById.get(s.id)));
    const healthyFallbackOnly = fallbackOnlySlots.filter((s) => isProviderHealthy(s, healthById.get(s.id)));
    const unhealthyFallbackOnly = fallbackOnlySlots.filter((s) => !isProviderHealthy(s, healthById.get(s.id)));

    const stickyId = params.stickyProviderId?.trim();
    const stickyInActive = stickyId ? healthyActive.find((s) => s.id === stickyId) : undefined;
    const stickyInFallback = !stickyInActive && stickyId && healthyActive.length === 0
      ? healthyFallbackOnly.find((s) => s.id === stickyId)
      : undefined;

    let selectedReason: NonNullable<PooledProviderChainResolution["poolSelection"]>["reason"] = policy.strategy === "off"
      ? "smart_balance"
      : policy.strategy;

    const orderedHealthyActive = this.orderHealthySlots({
      preset: primaryPreset!,
      slots: healthyActive,
      policy,
      healthById,
      advanceCursor: advanceCursor && !(policy.stickySession && Boolean(stickyInActive)),
    });

    let orderedPrimaryHealthy: RuntimeProviderRecord[];
    if (policy.stickySession && stickyInActive) {
      const stickyRem = remainingQuotaPercent(healthById.get(stickyInActive.id));
      const stickyLow = stickyRem !== undefined && stickyRem <= policy.lowQuotaThresholdPct;
      const hasBetterNonLow = policy.strategy === "fill_then_next"
        && stickyLow
        && orderedHealthyActive.some((s) => {
          const r = remainingQuotaPercent(healthById.get(s.id));
          return r === undefined || r > policy.lowQuotaThresholdPct;
        });
      if (!hasBetterNonLow) {
        selectedReason = "sticky_session";
        orderedPrimaryHealthy = [
          stickyInActive,
          ...orderedHealthyActive.filter((s) => s.id !== stickyInActive.id),
          ...healthyFallbackOnly,
        ];
      } else {
        orderedPrimaryHealthy = [...orderedHealthyActive, ...healthyFallbackOnly];
      }
    } else if (policy.stickySession && stickyInFallback) {
      selectedReason = "sticky_session";
      orderedPrimaryHealthy = [
        stickyInFallback,
        ...healthyFallbackOnly.filter((s) => s.id !== stickyInFallback.id),
      ];
    } else if (orderedHealthyActive.length > 0) {
      orderedPrimaryHealthy = [...orderedHealthyActive, ...healthyFallbackOnly];
    } else if (healthyFallbackOnly.length > 0) {
      selectedReason = "fallback_slot";
      orderedPrimaryHealthy = [...healthyFallbackOnly];
    } else {
      orderedPrimaryHealthy = [];
    }

    // Collect cross-engine fallback candidates (expanding multi-slot fallback engines when healthy)
    const seenIds = new Set<string>(orderedPrimaryHealthy.map((p) => p.id));
    const healthyCrossFallbacks: RuntimeProviderRecord[] = [];
    const unhealthyCrossFallbacks: RuntimeProviderRecord[] = [];

    for (const fbId of safeFallbackIds) {
      const cleanId = fbId.trim();
      if (!cleanId || seenIds.has(cleanId)) continue;
      const fbProvider = byId.get(cleanId);
      if (!fbProvider) continue;
      const rawFbPreset = (fbProvider.preset ?? findRuntimeCatalogEntry(fbProvider)?.preset)?.toLowerCase();
      const fbPreset = isPoolableRuntimePreset(rawFbPreset) ? rawFbPreset : undefined;
      const fbPolicy = getPresetPoolPolicy(poolSettings, fbPreset);
      const fbSiblings = fbPreset && fbPreset !== primaryPreset && fbPolicy.strategy !== "off" && !isOAuthIsolatedSlot(fbProvider)
        ? getPresetPoolSlots(params.allProviders, fbPreset).filter(
          (s) => getProviderSlotMeta(s).poolRole !== "disabled" && isSlotEligibleForAutoPool(s),
        )
        : [fbProvider];
      const fbCandidates = fbSiblings.length > 1 && isPrimaryCatalogProvider(fbProvider)
        ? fbSiblings
        : [fbProvider];

      for (const cand of fbCandidates) {
        if (seenIds.has(cand.id)) continue;
        seenIds.add(cand.id);
        const h = readHealth(cand);
        if (isProviderHealthy(cand, h)) {
          healthyCrossFallbacks.push(cand);
        } else {
          unhealthyCrossFallbacks.push(cand);
        }
      }
    }

    const trailingUnhealthy = [
      ...unhealthyActive,
      ...unhealthyFallbackOnly,
      ...unhealthyCrossFallbacks,
    ].filter((p) => {
      if (seenIds.has(p.id)) return false;
      seenIds.add(p.id);
      return true;
    });

    const chain = [
      ...orderedPrimaryHealthy,
      ...healthyCrossFallbacks,
      ...trailingUnhealthy,
    ];

    if (chain.length === 0) {
      return { chain: [primary] };
    }

    const chosen = chain[0]!;
    // Report preflightSwitch only when an expected sticky slot or the entire bound pool was unhealthy
    let preflightSwitch: FailoverSwitchInfo | undefined;
    const expectedSlot = (stickyId ? byId.get(stickyId) : undefined) ?? primary;
    const expectedHealth = readHealth(expectedSlot);
    const expectedUnhealthy = !isProviderHealthy(expectedSlot, expectedHealth);
    if (expectedUnhealthy && chosen.id !== expectedSlot.id && isProviderHealthy(chosen, readHealth(chosen))) {
      preflightSwitch = {
        fromProvider: expectedSlot,
        toProvider: chosen,
        reason: describeFailoverReason(undefined, expectedHealth),
        stage: "preflight",
      };
    }

    return {
      chain,
      ...(preflightSwitch ? { preflightSwitch } : {}),
      poolSelection: {
        preset: primaryPreset!,
        strategy: policy.strategy,
        selectedProviderId: chosen.id,
        reason: selectedReason,
      },
    };
  }
}
