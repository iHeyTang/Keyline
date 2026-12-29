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

/** Edit one canonical rule without replacing the other rule groups. */
export function patchRuntimeFailoverRules(
  rules: readonly RuntimeEngineFailoverRule[],
  engineKey: string,
  input: Record<string, unknown>,
): { rules: RuntimeEngineFailoverRule[]; rule?: RuntimeEngineFailoverRule } {
  if ((input.remove !== undefined && typeof input.remove !== "boolean")
    || (input.preview !== undefined && typeof input.preview !== "boolean")) {
    throw new Error("remove 和 preview 必须是布尔值。");
  }
  const requestedId = typeof input.ruleId === "string" ? input.ruleId.trim() : "";
  if (input.ruleId !== undefined && (!requestedId || requestedId.length > 64 || /[\0\r\n]/.test(requestedId))) {
    throw new Error("备用规则标识无效。");
  }
  const existing = requestedId
    ? rules.find((rule) => rule.id === requestedId)
    : rules.find((rule) => rule.sourceModels.length === 0);
  if (input.remove === true) {
    return { rules: rules.filter((rule) => rule !== existing) };
  }
  const sourceModels = input.sourceModels === undefined ? existing?.sourceModels ?? [] : input.sourceModels;
  if (!Array.isArray(sourceModels) || (!requestedId && sourceModels.length > 0)) {
    throw new Error("配置特定主模型时，请指定规则标识和模型列表。");
  }
  const cleanSources = sourceModels.map(normalizeFailoverModelId);
  if (cleanSources.some((model) => !model)) throw new Error("主模型标识无效。");
  const reservePercent = input.reservePercent === undefined ? existing?.reservePercent ?? 0 : input.reservePercent;
  if (typeof reservePercent !== "number" || !Number.isInteger(reservePercent) || reservePercent < 0 || reservePercent > 99) {
    throw new Error("剩余额度阈值必须是 0 至 99 的整数。");
  }
  const backups = input.backups === undefined ? existing?.backups : input.backups;
  if (!Array.isArray(backups) || !backups.length) {
    throw new Error("请提供至少一个备用。移除规则请使用 remove。");
  }
  const cleanBackups = backups.map((entry): RuntimeFailoverTarget => {
    const target = asRecord(entry);
    const key = typeof target?.engineKey === "string" ? target.engineKey.trim() : "";
    const model = normalizeFailoverModelId(target?.model);
    if (!ENGINE_KEY_RE.test(key) || (target?.model !== undefined && !model)) {
      throw new Error("备用引擎或模型标识无效。");
    }
    return { engineKey: key, ...(model ? { model } : {}) };
  });
  const preferredIndex = input.preferredBackupIndex;
  if (preferredIndex !== undefined
    && (typeof preferredIndex !== "number" || !Number.isInteger(preferredIndex)
      || preferredIndex < -1 || preferredIndex >= cleanBackups.length)) {
    throw new Error("手动备用序号超出列表范围。");
  }
  const preferredBackup = typeof preferredIndex === "number"
    ? cleanBackups[preferredIndex]
    : cleanBackups.find((target) => isSameFailoverTarget(target, existing?.preferredBackup));
  const next = {
    id: existing?.id || requestedId || (rules.some((rule) => rule.id === "default") ? "" : "default"),
    sourceModels: cleanSources,
    backups: cleanBackups,
    reservePercent,
    preferredBackup,
  };
  const updated = rules.map((rule) => rule === existing ? next : rule);
  const compiled = normalizeEngineFailoverPolicy({ rules: existing ? updated : [...updated, next] }, engineKey).rules ?? [];
  const ruleIndex = existing ? rules.indexOf(existing) : rules.length;
  const rule = compiled[ruleIndex];
  if (compiled.length !== (existing ? rules.length : rules.length + 1)
    || !rule || rule.sourceModels.length !== cleanSources.length || rule.backups.length !== cleanBackups.length
    || compiled.some((otherRule, index) => index !== ruleIndex && JSON.stringify(otherRule) !== JSON.stringify(rules[index]))) {
    throw new Error("规则包含重复的主模型、默认规则或备用，或把主模型设为了自己的备用。");
  }
  return { rules: compiled, rule };
}
