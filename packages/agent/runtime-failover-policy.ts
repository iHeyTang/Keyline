import type {
  RuntimeEngineFailoverPolicy,
  RuntimeEngineFailoverRule,
  RuntimeFailoverTarget,
} from "./protocol.ts";

const ENGINE_KEY_RE = /^(?:id|preset):.{1,128}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeFailoverModelId(raw: unknown): string | undefined {
  const model = typeof raw === "string" ? raw.trim() : "";
  if (!model || model.length > 160 || /[\0\r\n]/.test(model)) return undefined;
  return model;
}

export function sameFailoverModelId(a?: string | null, b?: string | null): boolean {
  return (a?.trim().toLowerCase() ?? "") === (b?.trim().toLowerCase() ?? "");
}

export function isSameFailoverTarget(
  a?: RuntimeFailoverTarget | null,
  b?: RuntimeFailoverTarget | null,
): boolean {
  return Boolean(a && b && a.engineKey === b.engineKey && sameFailoverModelId(a.model, b.model));
}

export function failoverTargetIdentity(target: Pick<RuntimeFailoverTarget, "engineKey" | "model">): string {
  return `${target.engineKey}::${(target.model ?? "").trim().toLowerCase()}`;
}

export function getEngineFailoverRules(
  policy?: RuntimeEngineFailoverPolicy | null,
  engineKey?: string,
): RuntimeEngineFailoverRule[] {
  if (!policy) return [];
  if (Array.isArray(policy.rules)) {
    return engineKey ? normalizeEngineFailoverPolicy(policy, engineKey).rules ?? [] : policy.rules;
  }
  if (!policy.backupEngineKeys?.length) return [];
  if (engineKey) {
    return normalizeEngineFailoverPolicy(policy, engineKey).rules ?? [];
  }
  const backups: RuntimeFailoverTarget[] = policy.backupEngineKeys.map((key) => {
    const model = normalizeFailoverModelId(policy.backupModels?.[key]);
    return { engineKey: key, ...(model ? { model } : {}) };
  });
  const preferredBackup = policy.preferredEngineKey
    ? backups.find((b) => b.engineKey === policy.preferredEngineKey)
    : undefined;
  return [{
    id: "default",
    sourceModels: [],
    backups,
    reservePercent: typeof policy.reservePercent === "number" && Number.isFinite(policy.reservePercent)
      ? Math.max(0, Math.min(99, Math.round(policy.reservePercent)))
      : 0,
    ...(preferredBackup ? { preferredBackup } : {}),
  }];
}

export function matchFailoverRule(
  policy: RuntimeEngineFailoverPolicy | undefined,
  primaryModel: string | undefined,
  engineKey?: string,
): RuntimeEngineFailoverRule | undefined {
  const rules = getEngineFailoverRules(policy, engineKey);
  if (!rules.length) return undefined;
  const clean = primaryModel?.trim() ?? "";
  if (clean) {
    const exact = rules.find((rule) => rule.sourceModels.some((model) => model === clean));
    if (exact) return exact;
    const lower = clean.toLowerCase();
    const insensitive = rules.find((rule) => rule.sourceModels.some((model) => model.toLowerCase() === lower));
    if (insensitive) return insensitive;
  }
  return rules.find((rule) => rule.sourceModels.length === 0);
}

export function normalizeEngineFailoverPolicy(raw: unknown, engineKey: string): RuntimeEngineFailoverPolicy {
  const policy = asRecord(raw);
  const normalizedRules: RuntimeEngineFailoverRule[] = [];

  if (Array.isArray(policy?.rules)) {
    const claimedModels = new Set<string>();
    const usedRuleIds = new Set<string>();
    let hasCatchAll = false;

    for (let idx = 0; idx < policy.rules.length && normalizedRules.length < 50; idx++) {
      const rawRule = asRecord(policy.rules[idx]);
      if (!rawRule) continue;

      const rawSources = Array.isArray(rawRule.sourceModels) ? rawRule.sourceModels : [];
      const hadExplicitSources = rawSources.length > 0;
      const sourceModels: string[] = [];
      const localSeenSources = new Set<string>();
      for (const entry of rawSources) {
        const model = normalizeFailoverModelId(entry);
        if (!model) continue;
        const lower = model.toLowerCase();
        if (localSeenSources.has(lower) || claimedModels.has(lower)) continue;
        localSeenSources.add(lower);
        sourceModels.push(model);
      }
      if (hadExplicitSources && sourceModels.length === 0) continue;
      if (!hadExplicitSources && hasCatchAll) continue;

      const rawBackups = Array.isArray(rawRule.backups) ? rawRule.backups : [];
      const backups: RuntimeFailoverTarget[] = [];
      const seenTargets = new Set<string>();
      for (const entry of rawBackups) {
        const rec = asRecord(entry);
        if (!rec) continue;
        const targetEngineKey = typeof rec.engineKey === "string" ? rec.engineKey.trim() : "";
        if (!ENGINE_KEY_RE.test(targetEngineKey)) continue;
        const model = normalizeFailoverModelId(rec.model);
        if (targetEngineKey === engineKey) {
          if (!model) continue;
          if (sourceModels.length > 0 && sourceModels.some((source) => sameFailoverModelId(source, model))) {
            continue;
          }
        }
        const target: RuntimeFailoverTarget = {
          engineKey: targetEngineKey,
          ...(model ? { model } : {}),
        };
        const identity = failoverTargetIdentity(target);
        if (seenTargets.has(identity)) continue;
        seenTargets.add(identity);
        backups.push(target);
      }
      if (backups.length === 0) continue;

      if (hadExplicitSources) {
        for (const source of sourceModels) claimedModels.add(source.toLowerCase());
      } else {
        hasCatchAll = true;
      }

      const rawReserve = rawRule.reservePercent;
      const reservePercent = typeof rawReserve === "number" && Number.isFinite(rawReserve)
        ? Math.max(0, Math.min(99, Math.round(rawReserve)))
        : 0;

      const rawPreferred = asRecord(rawRule.preferredBackup);
      let preferredBackup: RuntimeFailoverTarget | undefined;
      if (rawPreferred && typeof rawPreferred.engineKey === "string") {
        const prefModel = normalizeFailoverModelId(rawPreferred.model);
        const prefCandidate: RuntimeFailoverTarget = {
          engineKey: rawPreferred.engineKey.trim(),
          ...(prefModel ? { model: prefModel } : {}),
        };
        preferredBackup = backups.find((backup) => isSameFailoverTarget(backup, prefCandidate));
      }

      const rawId = typeof rawRule.id === "string" ? rawRule.id.trim() : "";
      let id = rawId && rawId.length <= 64 && !/[\0\r\n]/.test(rawId) && !usedRuleIds.has(rawId)
        ? rawId
        : `rule-${normalizedRules.length + 1}`;
      while (usedRuleIds.has(id)) {
        id = `rule-${usedRuleIds.size + 1}`;
      }
      usedRuleIds.add(id);

      normalizedRules.push({
        id,
        sourceModels,
        backups,
        reservePercent,
        ...(preferredBackup ? { preferredBackup } : {}),
      });
    }
  } else {
    const entries = Array.isArray(policy?.backupEngineKeys) ? policy.backupEngineKeys : [];
    const legacyBackupKeys = [...new Set(entries.filter((key): key is string =>
      typeof key === "string" && key !== engineKey && ENGINE_KEY_RE.test(key),
    ))];
    const rawModels = asRecord(policy?.backupModels);
    const backups: RuntimeFailoverTarget[] = legacyBackupKeys.map((key) => {
      const model = normalizeFailoverModelId(rawModels?.[key]);
      return { engineKey: key, ...(model ? { model } : {}) };
    });
    const reserve = policy?.reservePercent;
    const reservePercent = typeof reserve === "number" && Number.isFinite(reserve)
      ? Math.max(0, Math.min(99, Math.round(reserve)))
      : 0;
    const preferredKey = typeof policy?.preferredEngineKey === "string" ? policy.preferredEngineKey : undefined;
    const preferredBackup = preferredKey ? backups.find((backup) => backup.engineKey === preferredKey) : undefined;
    if (backups.length > 0) {
      normalizedRules.push({
        id: "default",
        sourceModels: [],
        backups,
        reservePercent,
        ...(preferredBackup ? { preferredBackup } : {}),
      });
    }
  }

  const backupEngineKeys: string[] = [];
  const backupModels: Record<string, string> = {};
  let reservePercent = 0;
  for (const rule of normalizedRules) {
    if (rule.reservePercent > reservePercent) reservePercent = rule.reservePercent;
    for (const target of rule.backups) {
      if (target.engineKey === engineKey) continue;
      if (!backupEngineKeys.includes(target.engineKey)) {
        backupEngineKeys.push(target.engineKey);
        if (target.model) backupModels[target.engineKey] = target.model;
      }
    }
  }
  const singleCatchAll = normalizedRules.length === 1 && normalizedRules[0]!.sourceModels.length === 0
    ? normalizedRules[0]
    : undefined;
  const preferredEngineKey = singleCatchAll?.preferredBackup && singleCatchAll.preferredBackup.engineKey !== engineKey
    ? singleCatchAll.preferredBackup.engineKey
    : undefined;

  return {
    ...(normalizedRules.length ? { rules: normalizedRules } : {}),
    backupEngineKeys,
    ...(Object.keys(backupModels).length ? { backupModels } : {}),
    reservePercent,
    ...(preferredEngineKey ? { preferredEngineKey } : {}),
  };
}
