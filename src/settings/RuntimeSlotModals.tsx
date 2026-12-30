import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  getCodeBuddyApiKeyPortalUrl,
  parseCodeBuddyCredentialInput,
  readCodeBuddySiteFromEnv,
  type CodeBuddyCredentialEnvVar,
  type CodeBuddySite,
} from "../../packages/agent/codebuddy-auth-config.ts";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  RuntimePresetPoolPolicy,
  RuntimeProviderRecord,
  RuntimeRotationStrategy,
  RuntimeSlotAuthMode,
  RuntimeSlotRole,
} from "../../packages/agent/protocol.ts";
import {
  getRuntimeMultiSlotSpec,
  type RuntimeCatalogEntry,
} from "../../packages/agent/runtime-catalog.ts";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import {
  isOAuthLikeSlot,
  readProviderSlotLabel,
  readProviderSlotRole,
} from "../panels/runtime-provider-picker";
import { useI18n } from "../shared/i18n";
import { SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

interface EnvRow {
  key: string;
  value: string;
  /** True when editing an existing sensitive env whose real value is hidden until modified. */
  isExistingSecret?: boolean;
  /** True when user clicked clear on an existing key. */
  removed?: boolean;
}

const SENSITIVE_KEY_RE = /(?:key|token|secret|password|passwd|auth|credential)/i;

function maskSecretPreview(value: string): string {
  const clean = value.trim();
  if (!clean) return "";
  if (clean.length <= 8) return "••••••••";
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function readSlotConfig(provider?: RuntimeProviderRecord | null): Record<string, unknown> {
  if (!provider?.config || typeof provider.config !== "object" || Array.isArray(provider.config)) return {};
  return provider.config as Record<string, unknown>;
}

function readSlotEnv(provider?: RuntimeProviderRecord | null): Record<string, string> {
  const raw = readSlotConfig(provider).env;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && k.trim()) out[k.trim()] = v;
  }
  return out;
}

function ComplianceInfoIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2 14 13H2L8 2.2Z" />
      <path d="M8 6.1v3.2" />
      <circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="rt-slot-chevron"
      data-open={open || undefined}
      aria-hidden="true"
    >
      <path d="m6 4 4 4-4 4" />
    </svg>
  );
}

function CheckMarkIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m3.5 8.5 3 3 6-6.5" />
    </svg>
  );
}

export interface RuntimeSlotEditorTarget {
  mode: "create" | "edit";
  entry: RuntimeCatalogEntry;
  /** Default/base provider for inheriting command when creating, or the slot being edited. */
  provider: RuntimeProviderRecord;
  isPrimary?: boolean;
}

export function RuntimeSlotEditorModal({
  target,
  onClose,
  onSaved,
}: {
  target: RuntimeSlotEditorTarget | null;
  onClose: () => void;
  onSaved: (saved: RuntimeProviderRecord, options?: { startLogin?: boolean }) => void;
}) {
  const { tr, locale } = useI18n();
  const spec = useMemo(() => (target ? getRuntimeMultiSlotSpec(target.entry) : null), [target]);
  const hasOAuthIsolation = Boolean(spec?.oauthIsolation);
  const apiKeyPresets = spec?.apiKeyPresets ?? [];
  const isCodeBuddy = target?.entry.preset === "codebuddy";

  const [authMode, setAuthMode] = useState<Exclude<RuntimeSlotAuthMode, "default">>("api_key");
  const [slotLabel, setSlotLabel] = useState("");
  const [poolRole, setPoolRole] = useState<RuntimeSlotRole>("active");
  const [presetIdx, setPresetIdx] = useState(0);
  const [initialPresetIdx, setInitialPresetIdx] = useState(0);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [apiKeyExistingPreview, setApiKeyExistingPreview] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [codeBuddySite, setCodeBuddySite] = useState<CodeBuddySite>(locale === "en-US" ? "external" : "internal");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  const [modelInput, setModelInput] = useState("");
  const [commandInput, setCommandInput] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [loginAfterCreate, setLoginAfterCreate] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (!target) return;
    const entrySpec = getRuntimeMultiSlotSpec(target.entry);
    const presets = entrySpec.apiKeyPresets ?? [];
    setFormError("");
    setSaving(false);
    setClearApiKey(false);

    if (target.mode === "create") {
      // Strict compliance default: prioritize pay-as-you-go API Key first (with fallback_only
      // when primary is a subscription/OAuth account), then custom env, then bind-only OAuth.
      const defaultAuth: Exclude<RuntimeSlotAuthMode, "default"> = presets.length > 0
        ? "api_key"
        : "custom_env";
      const primaryIsOAuth = isOAuthLikeSlot(target.provider);
      const defaultRole: RuntimeSlotRole = defaultAuth === "api_key" && primaryIsOAuth
        ? "fallback_only"
        : "active";
      setAuthMode(defaultAuth);
      setSlotLabel("");
      setPoolRole(defaultRole);
      setPresetIdx(0);
      setInitialPresetIdx(0);
      setApiKeyInput("");
      setApiKeyExistingPreview("");
      setBaseUrlInput("");
      setCodeBuddySite(locale === "en-US" ? "external" : "internal");
      setEnvRows(defaultAuth === "custom_env" ? [{ key: "", value: "" }] : []);
      setModelInput("");
      setCommandInput("");
      setShowAdvanced(false);
      setLoginAfterCreate(Boolean(entrySpec.oauthIsolation && target.entry.authSpec));
    } else {
      const cfg = readSlotConfig(target.provider);
      const env = readSlotEnv(target.provider);
      const rawAuth = typeof cfg.authMode === "string" ? cfg.authMode : (target.isPrimary ? "default" : "custom_env");
      const supportsApiKeyEdit = rawAuth === "api_key" || (Boolean(target.isPrimary) && presets.length > 0 && rawAuth !== "oauth_isolated");
      const effectiveMode: Exclude<RuntimeSlotAuthMode, "default"> = rawAuth === "oauth_isolated"
        ? "oauth_isolated"
        : supportsApiKeyEdit
          ? "api_key"
          : "custom_env";
      setAuthMode(effectiveMode);
      setSlotLabel(
        typeof cfg.slotLabel === "string" && cfg.slotLabel.trim()
          ? cfg.slotLabel.trim()
          : (target.isPrimary ? "" : readProviderSlotLabel(target.provider)),
      );
      const loadedRole = readProviderSlotRole(target.provider);
      setPoolRole(effectiveMode === "oauth_isolated" && loadedRole === "fallback_only" ? "active" : loadedRole);
      setModelInput(typeof cfg.model === "string" ? cfg.model : "");
      setCommandInput(target.provider.command ?? "");
      setShowAdvanced(false);
      setLoginAfterCreate(false);

      const protectedKeys = new Set<string>();
      if (rawAuth === "oauth_isolated" && entrySpec.oauthIsolation) {
        protectedKeys.add(entrySpec.oauthIsolation.envVar);
        for (const extra of entrySpec.oauthIsolation.extraEnvVars ?? []) {
          protectedKeys.add(extra.envVar);
        }
      }

      const matchedPresetIdx = presets.findIndex((p) => Boolean(env[p.apiKeyEnvVar]));
      const chosenIdx = matchedPresetIdx >= 0 ? matchedPresetIdx : 0;
      setPresetIdx(chosenIdx);
      setInitialPresetIdx(chosenIdx);
      const chosenPreset = presets[chosenIdx];
      const consumedKeys = new Set<string>(protectedKeys);

      if (effectiveMode === "api_key" && chosenPreset) {
        const curKey = env[chosenPreset.apiKeyEnvVar] ?? "";
        setApiKeyInput("");
        setApiKeyExistingPreview(curKey ? maskSecretPreview(curKey) : "");
        consumedKeys.add(chosenPreset.apiKeyEnvVar);
        if (target.entry.preset === "codebuddy") {
          setCodeBuddySite(readCodeBuddySiteFromEnv(env, locale === "en-US" ? "external" : "internal"));
          consumedKeys.add("CODEBUDDY_INTERNET_ENVIRONMENT");
        }
        if (chosenPreset.baseUrlEnvVar) {
          setBaseUrlInput(env[chosenPreset.baseUrlEnvVar] ?? "");
          consumedKeys.add(chosenPreset.baseUrlEnvVar);
        } else {
          setBaseUrlInput("");
        }
      } else {
        setApiKeyInput("");
        setApiKeyExistingPreview("");
        setBaseUrlInput("");
        if (target.entry.preset === "codebuddy") {
          setCodeBuddySite(readCodeBuddySiteFromEnv(env, locale === "en-US" ? "external" : "internal"));
        }
      }

      const remainingRows: EnvRow[] = Object.entries(env)
        .filter(([k]) => !consumedKeys.has(k))
        .map(([k, v]) => ({
          key: k,
          value: SENSITIVE_KEY_RE.test(k) ? "" : v,
          isExistingSecret: SENSITIVE_KEY_RE.test(k),
        }));
      setEnvRows(remainingRows);
    }
  }, [target]);

  if (!target || !spec) return null;

  const isEdit = target.mode === "edit";
  const isPrimary = Boolean(target.isPrimary);
  const existingCfg = isEdit ? readSlotConfig(target.provider) : {};
  const existingRawAuth = typeof existingCfg.authMode === "string" ? existingCfg.authMode : (isPrimary ? "default" : "custom_env");
  const existingEnvMap = isEdit ? readSlotEnv(target.provider) : {};
  const currentPreset = apiKeyPresets[presetIdx] ?? apiKeyPresets[0];
  const initialPreset = apiKeyPresets[initialPresetIdx] ?? apiKeyPresets[0];
  const baseCommand = target.provider.command ?? target.entry.command;

  const handlePresetSwitch = (nextIdx: number) => {
    const nextPreset = apiKeyPresets[nextIdx];
    if (!nextPreset) return;
    setPresetIdx(nextIdx);
    setFormError("");
    setClearApiKey(false);
    setApiKeyInput("");
    if (isEdit) {
      const existingKey = existingEnvMap[nextPreset.apiKeyEnvVar] ?? "";
      setApiKeyExistingPreview(existingKey ? maskSecretPreview(existingKey) : "");
      setBaseUrlInput(nextPreset.baseUrlEnvVar ? (existingEnvMap[nextPreset.baseUrlEnvVar] ?? "") : "");
      const presetManagedKeys = new Set<string>([
        nextPreset.apiKeyEnvVar,
        ...(nextPreset.baseUrlEnvVar ? [nextPreset.baseUrlEnvVar] : []),
      ]);
      setEnvRows((prev) => prev.filter((row) => !presetManagedKeys.has(row.key.trim())));
    } else {
      setApiKeyExistingPreview("");
      setBaseUrlInput("");
    }
  };

  const handleModeSwitch = (nextMode: Exclude<RuntimeSlotAuthMode, "default">) => {
    setAuthMode(nextMode);
    setFormError("");
    if (nextMode === "oauth_isolated") {
      setPoolRole("active");
    } else if (nextMode === "api_key" && isOAuthLikeSlot(target.provider)) {
      setPoolRole("fallback_only");
    }
    if (nextMode === "custom_env") {
      setEnvRows((prev) => (prev.length === 0 ? [{ key: "", value: "" }] : prev));
    } else {
      // Drop empty placeholder rows so OAuth / API Key views stay spotless
      setEnvRows((prev) => prev.filter((row) => row.key.trim() || row.value.trim() || row.isExistingSecret));
    }
  };

  const filledExtraEnvCount = envRows.filter((r) => r.key.trim() && (r.value.trim() || r.isExistingSecret)).length;
  const advancedConfiguredCount =
    (modelInput.trim() ? 1 : 0)
    + (commandInput.trim() && commandInput.trim() !== baseCommand ? 1 : 0)
    + (authMode !== "custom_env" ? filledExtraEnvCount : 0);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    const cleanLabel = slotLabel.trim();
    if (!isPrimary && !cleanLabel) {
      setFormError(tr("请填写账号或槽位名称。", "Please enter a name for this slot."));
      return;
    }

    setSaving(true);
    try {
      if (!isEdit) {
        const env: Record<string, string> = {};
        if (authMode === "api_key" && currentPreset) {
          const cleanKey = apiKeyInput.trim();
          if (!cleanKey) {
            setFormError(tr("请填写 {var}。", "Please enter {var}.", { var: currentPreset.apiKeyEnvVar }));
            setSaving(false);
            return;
          }
          if (isCodeBuddy) {
            const parsed = parseCodeBuddyCredentialInput(
              cleanKey,
              codeBuddySite,
              currentPreset.apiKeyEnvVar as CodeBuddyCredentialEnvVar,
            );
            if (!parsed.ok) {
              setFormError(parsed.error);
              setSaving(false);
              return;
            }
            env[parsed.envVar] = parsed.token;
            env.CODEBUDDY_INTERNET_ENVIRONMENT = parsed.site;
          } else {
            env[currentPreset.apiKeyEnvVar] = cleanKey;
          }
          if (currentPreset.baseUrlEnvVar && baseUrlInput.trim()) {
            env[currentPreset.baseUrlEnvVar] = baseUrlInput.trim();
          }
        }
        for (const row of envRows) {
          const k = row.key.trim();
          const v = row.value.trim();
          if (!k && !v) continue;
          if (!k || !v) {
            setFormError(tr("环境变量的键和值均不能为空。", "Both variable name and value are required."));
            setSaving(false);
            return;
          }
          env[k] = v;
        }
        const cleanCmd = commandInput.trim();
        if (authMode === "custom_env" && Object.keys(env).length === 0 && (!cleanCmd || cleanCmd === baseCommand)) {
          setFormError(tr("请至少填写一项环境变量或自定义可执行路径。", "Configure at least one environment variable or custom executable path."));
          setSaving(false);
          return;
        }

        const saved = await workspaceRpc<RuntimeProviderRecord>("runtime_slot_create", {
          preset: target.entry.preset,
          slotLabel: cleanLabel,
          authMode,
          poolRole: authMode === "oauth_isolated" ? "active" : poolRole,
          ...(cleanCmd ? { command: cleanCmd } : {}),
          ...(modelInput.trim() ? { model: modelInput.trim() } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
        });
        onSaved(saved, {
          startLogin: authMode === "oauth_isolated" && loginAfterCreate && Boolean(target.entry.authSpec),
        });
        onClose();
      } else {
        const existingEnv = readSlotEnv(target.provider);
        const envPatch: Record<string, string | null> = {};
        const retainedKeys = new Set<string>();

        if (authMode === "api_key" && currentPreset) {
          const switchedPreset = Boolean(initialPreset && initialPreset.apiKeyEnvVar !== currentPreset.apiKeyEnvVar);
          const cleanKey = apiKeyInput.trim();
          const hasExistingForCurrent = Boolean(existingEnv[currentPreset.apiKeyEnvVar]);
          if (existingRawAuth === "api_key" && !cleanKey && !hasExistingForCurrent) {
            setFormError(tr("请填写 {var}。", "Please enter {var}.", { var: currentPreset.apiKeyEnvVar }));
            setSaving(false);
            return;
          }
          if (clearApiKey && isPrimary) {
            envPatch[currentPreset.apiKeyEnvVar] = null;
            if (isCodeBuddy) {
              envPatch.CODEBUDDY_INTERNET_ENVIRONMENT = null;
            }
          } else if (cleanKey) {
            if (isCodeBuddy) {
              const parsed = parseCodeBuddyCredentialInput(
                cleanKey,
                codeBuddySite,
                currentPreset.apiKeyEnvVar as CodeBuddyCredentialEnvVar,
              );
              if (!parsed.ok) {
                setFormError(parsed.error);
                setSaving(false);
                return;
              }
              Object.assign(envPatch, parsed.envPatch);
              retainedKeys.add(parsed.envVar);
              retainedKeys.add("CODEBUDDY_INTERNET_ENVIRONMENT");
            } else {
              envPatch[currentPreset.apiKeyEnvVar] = cleanKey;
              retainedKeys.add(currentPreset.apiKeyEnvVar);
            }
          } else if (hasExistingForCurrent) {
            retainedKeys.add(currentPreset.apiKeyEnvVar);
            if (isCodeBuddy) {
              envPatch.CODEBUDDY_INTERNET_ENVIRONMENT = codeBuddySite;
              retainedKeys.add("CODEBUDDY_INTERNET_ENVIRONMENT");
            }
          }

          if (switchedPreset && initialPreset && (cleanKey || hasExistingForCurrent || clearApiKey)) {
            envPatch[initialPreset.apiKeyEnvVar] = null;
            if (initialPreset.baseUrlEnvVar && initialPreset.baseUrlEnvVar !== currentPreset.baseUrlEnvVar && existingEnv[initialPreset.baseUrlEnvVar]) {
              envPatch[initialPreset.baseUrlEnvVar] = null;
            }
          }

          if (currentPreset.baseUrlEnvVar) {
            const cleanUrl = baseUrlInput.trim();
            if (cleanUrl && !(clearApiKey && isPrimary)) {
              envPatch[currentPreset.baseUrlEnvVar] = cleanUrl;
              retainedKeys.add(currentPreset.baseUrlEnvVar);
            } else if (existingEnv[currentPreset.baseUrlEnvVar]) {
              envPatch[currentPreset.baseUrlEnvVar] = null;
            }
          }
        }
        if (existingRawAuth === "oauth_isolated" && spec.oauthIsolation) {
          retainedKeys.add(spec.oauthIsolation.envVar);
          for (const extra of spec.oauthIsolation.extraEnvVars ?? []) {
            retainedKeys.add(extra.envVar);
          }
        }

        for (const row of envRows) {
          const k = row.key.trim();
          const v = row.value.trim();
          if (!k) continue;
          if (row.removed) {
            envPatch[k] = null;
            continue;
          }
          retainedKeys.add(k);
          if (v) {
            envPatch[k] = v;
          } else if (!row.isExistingSecret) {
            envPatch[k] = null;
          }
        }

        for (const oldKey of Object.keys(existingEnv)) {
          if (!retainedKeys.has(oldKey) && !(oldKey in envPatch)) {
            envPatch[oldKey] = null;
          }
        }

        const cleanCmd = commandInput.trim();
        const saved = await workspaceRpc<RuntimeProviderRecord>("runtime_slot_update", {
          providerId: target.provider.id,
          slotLabel: cleanLabel,
          poolRole: existingRawAuth === "oauth_isolated" && poolRole === "fallback_only" ? "active" : poolRole,
          model: modelInput.trim() || null,
          ...(cleanCmd && cleanCmd !== target.provider.command ? { command: cleanCmd } : {}),
          ...(Object.keys(envPatch).length > 0 ? { envPatch } : {}),
        });
        onSaved(saved);
        onClose();
      }
    } catch (failure) {
      setFormError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  const isIsolatedOAuthSlot = isEdit ? existingRawAuth === "oauth_isolated" : authMode === "oauth_isolated";
  const isGuidedCodeBuddyPrimary = isEdit && isPrimary && isCodeBuddy && authMode === "api_key";
  const parsedCodeBuddyPreview = isGuidedCodeBuddyPrimary && apiKeyInput.trim()
    ? parseCodeBuddyCredentialInput(apiKeyInput, codeBuddySite)
    : undefined;
  const titleText = isGuidedCodeBuddyPrimary
    ? (apiKeyExistingPreview
      ? tr("管理 WorkBuddy 密钥", "Manage WorkBuddy Key")
      : tr("连接 WorkBuddy", "Connect WorkBuddy"))
    : isEdit
      ? (authMode === "api_key"
        ? tr("修改 {name} API Key 与配置", "Edit {name} API Key & Settings", { name: target.entry.shortName })
        : tr("编辑 {name} 槽位", "Edit {name} Slot", { name: target.entry.shortName }))
      : tr("添加 {name} 槽位", "Add {name} Slot", { name: target.entry.shortName });

  const roleChoices: Array<{ id: RuntimeSlotRole; label: string }> = isIsolatedOAuthSlot
    ? [
      { id: "active", label: tr("启用（仅绑定）", "Enabled (Bind-Only)") },
      { id: "disabled", label: tr("停用", "Off") },
    ]
    : isEdit
      ? [
        { id: "active", label: tr("参与轮换", "Active") },
        { id: "fallback_only", label: tr("仅兜底", "Fallback") },
        { id: "disabled", label: tr("停用", "Off") },
      ]
      : [
        { id: "fallback_only", label: tr("仅限流兜底", "Fallback Only") },
        { id: "active", label: tr("参与轮换", "Active") },
      ];

  const primaryActionLabel = saving
    ? tr("保存中…", "Saving…")
    : isGuidedCodeBuddyPrimary && !apiKeyExistingPreview
      ? tr("保存并启用", "Save & Enable")
      : !isEdit && authMode === "oauth_isolated" && loginAfterCreate && target.entry.authSpec
        ? tr("创建并登录", "Create & Sign In")
        : isEdit
          ? tr("保存更改", "Save Changes")
          : tr("添加", "Add");

  const renderEnvEditorRows = () => (
    <div className="rt-slot-env-block">
      {envRows.map((row, idx) => (
        <div key={idx} className="rt-slot-env-line">
          <input
            type="text"
            className="rt-slot-inline-input rt-slot-mono rt-slot-env-k"
            value={row.key}
            placeholder="ENV_KEY"
            disabled={saving || Boolean(row.isExistingSecret)}
            onChange={(e) => {
              const val = e.target.value;
              setEnvRows((prev) => prev.map((item, i) => (i === idx ? { ...item, key: val } : item)));
            }}
          />
          <span className="rt-slot-env-eq" aria-hidden="true">=</span>
          <input
            type={SENSITIVE_KEY_RE.test(row.key) ? "password" : "text"}
            autoComplete="off"
            className="rt-slot-inline-input rt-slot-mono rt-slot-env-v"
            value={row.value}
            placeholder={row.isExistingSecret
              ? tr("已配置，留空保持不变", "Configured, leave blank to keep")
              : tr("变量值", "Value")}
            disabled={saving}
            onChange={(e) => {
              const val = e.target.value;
              setEnvRows((prev) => prev.map((item, i) => (i === idx ? { ...item, value: val } : item)));
            }}
          />
          <button
            type="button"
            className="rt-slot-env-del"
            aria-label={tr("移除变量", "Remove variable")}
            onClick={() => setEnvRows((prev) => prev.filter((_, i) => i !== idx))}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className="rt-slot-add-env-row"
        disabled={saving}
        onClick={() => setEnvRows((prev) => [...prev, { key: "", value: "" }])}
      >
        + {tr("添加环境变量", "Add Environment Variable")}
      </button>
    </div>
  );

  return (
    <Modal
      open
      className="rt-sheet-modal rt-slot-modal"
      title={(
        <div className="rt-slot-hero">
          <span className="rt-slot-hero-icon" aria-hidden="true">
            <RuntimeEngineIcon provider={target.provider} size={20} />
          </span>
          <div className="rt-slot-hero-copy">
            <span className="rt-slot-hero-title">{titleText}</span>
            <span className="rt-slot-hero-sub">
              {isGuidedCodeBuddyPrimary
                ? tr("两步完成：去官网复制 API Key，粘贴到下方保存即可长期稳定使用。", "Two quick steps: copy your API Key from the official page, then paste and save below.")
                : isEdit
                  ? (isIsolatedOAuthSlot
                    ? tr("修改该独立 OAuth 槽位的显示名称、启停状态或模型覆盖（不参与自动轮换）。", "Update this isolated OAuth slot's alias, status, or model override (bind-only).")
                    : tr("修改该槽位的显示名称、轮换角色或独立参数。", "Update slot label, rotation role, or isolated overrides."))
                  : isIsolatedOAuthSlot
                    ? tr("创建独立隔离目录，仅用于按伙伴/项目单独绑定，不参与自动轮换。", "Creates an isolated directory strictly for per-partner binding without automatic rotation.")
                    : tr("添加按量 API Key 或自定义凭据，支持主账号限流兜底与多密钥均衡。", "Add a pay-as-you-go API key or custom credential for compliant fallback or multi-key balancing.")}
            </span>
          </div>
        </div>
      )}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <div className="rt-path-modal-spacer" />
          <Button variant="text" disabled={saving} onClick={onClose}>
            {tr("取消", "Cancel")}
          </Button>
          <Button
            variant="filled"
            className="rt-sheet-primary-btn"
            type="submit"
            form="rt-slot-editor-form"
            disabled={saving || (!isPrimary && !slotLabel.trim())}
          >
            {primaryActionLabel}
          </Button>
        </>
      )}
    >
      <form id="rt-slot-editor-form" className="rt-slot-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {/* Full-width native macOS segmented control (API Key prioritized first for compliance) */}
        {!isEdit && (
          <div className="rt-slot-seg-wrap">
            <div className="rt-slot-segmented" role="tablist" aria-label={tr("接入方式", "Slot mode")}>
              {apiKeyPresets.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  className="rt-slot-seg-btn"
                  aria-selected={authMode === "api_key"}
                  onClick={() => handleModeSwitch("api_key")}
                >
                  API Key
                </button>
              )}
              <button
                type="button"
                role="tab"
                className="rt-slot-seg-btn"
                aria-selected={authMode === "custom_env"}
                onClick={() => handleModeSwitch("custom_env")}
              >
                {tr("自定义环境", "Custom Env")}
              </button>
              {hasOAuthIsolation && (
                <button
                  type="button"
                  role="tab"
                  className="rt-slot-seg-btn"
                  aria-selected={authMode === "oauth_isolated"}
                  onClick={() => handleModeSwitch("oauth_isolated")}
                >
                  {tr("独立绑定账号", "Isolated Bind")}
                </button>
              )}
            </div>
            {!hasOAuthIsolation && spec.oauthUnsupportedNote && (
              <p className="rt-slot-footnote">{spec.oauthUnsupportedNote}</p>
            )}
          </div>
        )}

        {/* Guided 2-step card for WorkBuddy primary API key setup */}
        {isGuidedCodeBuddyPrimary ? (
          <div className="rt-slot-group rt-cb-guided-card">
            <div className="rt-cb-step">
              <div className="rt-cb-step-head">
                <div className="rt-cb-step-title">
                  <span className="rt-cb-step-num">1</span>
                  <span>{tr("前往官网复制 API Key", "Copy your API Key from WorkBuddy")}</span>
                </div>
                <div className="rt-slot-role-pills" role="radiogroup" aria-label={tr("账号站点", "Account site")}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={codeBuddySite === "internal"}
                    className="rt-slot-role-pill"
                    data-active={codeBuddySite === "internal" || undefined}
                    disabled={saving}
                    onClick={() => setCodeBuddySite("internal")}
                  >
                    {tr("国内站", "China")}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={codeBuddySite === "external"}
                    className="rt-slot-role-pill"
                    data-active={codeBuddySite === "external" || undefined}
                    disabled={saving}
                    onClick={() => setCodeBuddySite("external")}
                  >
                    {tr("国际站", "Global")}
                  </button>
                </div>
              </div>
              <div className="rt-cb-step-action-row">
                <span className="rt-cb-step-desc">
                  {codeBuddySite === "internal"
                    ? tr("打开国内站（codebuddy.cn），新建并复制一条密钥", "Open China site (codebuddy.cn), create and copy a key")
                    : tr("打开国际站（codebuddy.ai），新建并复制一条密钥", "Open Global site (codebuddy.ai), create and copy a key")}
                </span>
                <button
                  type="button"
                  className="rt-cb-portal-btn"
                  disabled={saving}
                  onClick={() => {
                    void invoke("agent_runtime_open_url", {
                      url: getCodeBuddyApiKeyPortalUrl(codeBuddySite),
                    }).catch(() => setFormError(tr("无法打开浏览器。", "Couldn’t open your browser.")));
                  }}
                >
                  {tr("前往官网获取 ↗", "Open Key Page ↗")}
                </button>
              </div>
            </div>

            <div className="rt-cb-step">
              <div className="rt-cb-step-head">
                <label className="rt-cb-step-title" htmlFor="rt-slot-apikey-input">
                  <span className="rt-cb-step-num">2</span>
                  <span>{tr("粘贴到下方", "Paste it below")}</span>
                </label>
                {apiKeyExistingPreview && !apiKeyInput.trim() && (
                  <button
                    type="button"
                    className="rt-slot-role-pill"
                    disabled={saving}
                    onClick={() => setClearApiKey((prev) => !prev)}
                  >
                    {clearApiKey ? tr("撤销清除", "Undo") : tr("清除当前密钥", "Clear Key")}
                  </button>
                )}
              </div>
              <input
                id="rt-slot-apikey-input"
                type="password"
                autoComplete="off"
                autoFocus
                className="rt-cb-key-input"
                value={apiKeyInput}
                placeholder={clearApiKey
                  ? tr("保存后将清除当前密钥", "Current key will be cleared on save")
                  : apiKeyExistingPreview
                    ? tr("已配置（{preview}），粘贴新密钥可替换", "Configured ({preview}), paste a new key to replace", { preview: apiKeyExistingPreview })
                    : tr("粘贴刚复制的 API Key", "Paste your API Key here")}
                disabled={saving || clearApiKey}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setApiKeyInput(nextVal);
                  if (clearApiKey) setClearApiKey(false);
                  if (nextVal.trim()) {
                    const detected = parseCodeBuddyCredentialInput(nextVal, codeBuddySite);
                    if (detected.ok) {
                      const nextIdx = apiKeyPresets.findIndex((p) => p.apiKeyEnvVar === detected.envVar);
                      if (nextIdx >= 0 && nextIdx !== presetIdx) {
                        setPresetIdx(nextIdx);
                      }
                    }
                  }
                }}
              />
              <p className="rt-cb-key-hint" data-valid={parsedCodeBuddyPreview?.ok ? "true" : undefined}>
                {parsedCodeBuddyPreview?.ok
                  ? tr("✓ 已识别密钥（{site}），点击右下角「{btn}」即可", "✓ Key recognized ({site}). Click \"{btn}\" to finish.", {
                    site: codeBuddySite === "internal" ? tr("国内站", "China") : tr("国际站", "Global"),
                    btn: apiKeyExistingPreview ? tr("保存更改", "Save Changes") : tr("保存并启用", "Save & Enable"),
                  })
                  : tr("直接粘贴即可，无需区分密钥类型，也无需手动配置环境变量。", "Just paste directly — credential type and site are configured automatically.")}
              </p>
            </div>
          </div>
        ) : (
        /* Primary Inset Grouped Form Card */
        <div className="rt-slot-group">
          <div className="rt-slot-row">
            <label className="rt-slot-row-label" htmlFor="rt-slot-label-input">
              {isPrimary ? tr("备注名", "Alias") : tr("名称", "Name")}
            </label>
            <input
              id="rt-slot-label-input"
              type="text"
              className="rt-slot-inline-input"
              value={slotLabel}
              placeholder={isPrimary
                ? tr("可选，留空显示「默认账号」", "Optional, defaults to \"Default\"")
                : isIsolatedOAuthSlot
                  ? tr("如：公司 Team 号、项目专用号", "e.g. Work Team, Dedicated Account")
                  : tr("如：按量 API 兜底、公司 API Key", "e.g. API Fallback, Work API Key")}
              maxLength={60}
              autoFocus
              disabled={saving}
              onChange={(e) => setSlotLabel(e.target.value)}
            />
          </div>

          <div className="rt-slot-row">
            <span className="rt-slot-row-label">
              {isIsolatedOAuthSlot
                ? tr("调度模式", "Scheduling")
                : tr("轮换角色", "Pool Role")}
            </span>
            {isIsolatedOAuthSlot && !isEdit ? (
              <span className="rt-slot-readonly-val">
                {tr("仅伙伴独立绑定（不参与轮换）", "Partner Bind-Only (No Auto-Rotation)")}
              </span>
            ) : (
              <div className="rt-slot-role-pills" role="radiogroup" aria-label={tr("轮换角色", "Pool role")}>
                {roleChoices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    role="radio"
                    aria-checked={poolRole === choice.id}
                    className="rt-slot-role-pill"
                    data-active={poolRole === choice.id || undefined}
                    disabled={saving}
                    onClick={() => setPoolRole(choice.id)}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Mode-specific integrated rows */}
          {authMode === "oauth_isolated" && !isEdit && target.entry.authSpec && (
            <div className="rt-slot-row">
              <div className="rt-slot-row-stack">
                <span className="rt-slot-row-label">{tr("创建后立即登录", "Sign in right away")}</span>
                <span className="rt-slot-row-sub">
                  {tr("保存后自动发起独立授权流程", "Launch isolated authorization immediately after saving")}
                </span>
              </div>
              <SettingsSwitch
                aria-label={tr("创建后立即登录", "Sign in right away")}
                checked={loginAfterCreate}
                disabled={saving}
                onChange={(e) => setLoginAfterCreate(e.target.checked)}
              />
            </div>
          )}

          {authMode === "api_key" && currentPreset && (
            <>
              {isCodeBuddy && (
                <div className="rt-slot-row">
                  <span className="rt-slot-row-label">{tr("站点", "Site")}</span>
                  <div className="rt-cb-inline-actions">
                    <div className="rt-slot-role-pills">
                      <button
                        type="button"
                        className="rt-slot-role-pill"
                        data-active={codeBuddySite === "internal" || undefined}
                        disabled={saving}
                        onClick={() => setCodeBuddySite("internal")}
                      >
                        {tr("国内站", "China")}
                      </button>
                      <button
                        type="button"
                        className="rt-slot-role-pill"
                        data-active={codeBuddySite === "external" || undefined}
                        disabled={saving}
                        onClick={() => setCodeBuddySite("external")}
                      >
                        {tr("国际站", "Global")}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="rt-cb-portal-btn"
                      disabled={saving}
                      onClick={() => {
                        void invoke("agent_runtime_open_url", {
                          url: getCodeBuddyApiKeyPortalUrl(codeBuddySite),
                        }).catch(() => setFormError(tr("无法打开浏览器。", "Couldn’t open your browser.")));
                      }}
                    >
                      {tr("获取密钥 ↗", "Get Key ↗")}
                    </button>
                  </div>
                </div>
              )}

              {apiKeyPresets.length > 1 && (
                <div className="rt-slot-row">
                  <span className="rt-slot-row-label">{tr("凭据类型", "Credential")}</span>
                  <div className="rt-slot-role-pills">
                    {apiKeyPresets.map((p, idx) => (
                      <button
                        key={p.apiKeyEnvVar}
                        type="button"
                        className="rt-slot-role-pill"
                        data-active={idx === presetIdx || undefined}
                        disabled={saving}
                        onClick={() => handlePresetSwitch(idx)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="rt-slot-row">
                <label className="rt-slot-row-label" htmlFor="rt-slot-apikey-input">
                  API Key
                </label>
                <div className="rt-slot-input-with-tag">
                  <input
                    id="rt-slot-apikey-input"
                    type="password"
                    autoComplete="off"
                    className="rt-slot-inline-input rt-slot-mono"
                    value={apiKeyInput}
                    placeholder={clearApiKey
                      ? tr("保存后将清除当前密钥", "Current key will be cleared on save")
                      : apiKeyExistingPreview
                        ? tr("已配置（{preview}），输入新密钥可替换", "Set ({preview}), enter a new key to replace", { preview: apiKeyExistingPreview })
                        : isPrimary && target.entry.authSpec
                          ? tr("可选，留空沿用账号登录态", "Optional, leave blank to use account sign-in")
                          : tr("粘贴专用密钥", "Paste dedicated key")}
                    disabled={saving || clearApiKey}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setApiKeyInput(nextVal);
                      if (clearApiKey) setClearApiKey(false);
                      if (isCodeBuddy && nextVal.trim()) {
                        const detected = parseCodeBuddyCredentialInput(nextVal, codeBuddySite);
                        if (detected.ok) {
                          const nextIdx = apiKeyPresets.findIndex((p) => p.apiKeyEnvVar === detected.envVar);
                          if (nextIdx >= 0 && nextIdx !== presetIdx) {
                            setPresetIdx(nextIdx);
                          }
                        }
                      }
                    }}
                  />
                  <code className="rt-slot-env-badge">{currentPreset.apiKeyEnvVar}</code>
                  {isEdit && isPrimary && apiKeyExistingPreview && !apiKeyInput.trim() && (
                    <button
                      type="button"
                      className="rt-slot-role-pill"
                      disabled={saving}
                      onClick={() => setClearApiKey((prev) => !prev)}
                    >
                      {clearApiKey ? tr("撤销清除", "Undo") : tr("清除密钥", "Clear Key")}
                    </button>
                  )}
                </div>
              </div>

              {currentPreset.baseUrlEnvVar && (
                <div className="rt-slot-row">
                  <label className="rt-slot-row-label" htmlFor="rt-slot-baseurl-input">
                    {tr("端点地址", "Base URL")}
                  </label>
                  <input
                    id="rt-slot-baseurl-input"
                    type="text"
                    className="rt-slot-inline-input rt-slot-mono"
                    value={baseUrlInput}
                    placeholder={currentPreset.baseUrlPlaceholder
                      ? tr("可选，如 {url}", "Optional, e.g. {url}", { url: currentPreset.baseUrlPlaceholder })
                      : tr("可选，留空走官方地址", "Optional, defaults to official endpoint")}
                    disabled={saving || clearApiKey}
                    onChange={(e) => setBaseUrlInput(e.target.value)}
                  />
                </div>
              )}
            </>
          )}
        </div>
        )}

        {/* Custom Env primary card */}
        {authMode === "custom_env" && (
          <div className="rt-slot-group">
            <div className="rt-slot-group-caption">{tr("环境变量", "Environment Variables")}</div>
            {renderEnvEditorRows()}
          </div>
        )}

        {/* Strict compliance notice for isolated OAuth mode */}
        {isIsolatedOAuthSlot && (
          <div className="rt-slot-quiet-note" data-tone="warn">
            <ComplianceInfoIcon />
            <span>
              {tr(
                "合规隔离模式{envPart}：仅用于不同伙伴或项目按需独立绑定（如公司与个人账号分离），不会参与同厂商自动轮换或限流接力。同机多消费订阅号混用存在上游封控风险，扩容请优先使用 API Key 兜底或跨引擎备选。",
                "Strict compliance mode{envPart}: strictly for per-partner/project binding (e.g. Work vs Personal) and excluded from same-vendor rotation or failover. Avoid pooling multiple consumer subscriptions on one machine; scale via pay-as-you-go API Keys or cross-engine fallback.",
                {
                  envPart: spec.oauthIsolation ? `（${spec.oauthIsolation.envVar}）` : "",
                },
              )}
              {isEdit && typeof existingCfg.isolatedDir === "string" && (
                <>
                  {" · "}
                  <code className="rt-slot-quiet-path" title={existingCfg.isolatedDir}>
                    {existingCfg.isolatedDir}
                  </code>
                </>
              )}
            </span>
          </div>
        )}

        {!isIsolatedOAuthSlot && poolRole === "fallback_only" && (
          <p className="rt-slot-footnote">
            {tr("推荐用于「主订阅 + API Key 兜底」：主账号正常时不消耗此密钥，仅在触发限流或不可用时自动顶上，零多号风控风险。", "Recommended for \"Main Subscription + API Key Fallback\": stays idle while primary is healthy and steps in only on rate limits.")}
          </p>
        )}

        {/* Quiet macOS Disclosure for Advanced Settings */}
        <div className="rt-slot-disclosure">
          <button
            type="button"
            className="rt-slot-disclosure-btn"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <span className="rt-slot-disclosure-lead">
              <ChevronIcon open={showAdvanced} />
              <span>{tr("高级设置", "Advanced")}</span>
              {advancedConfiguredCount > 0 && !showAdvanced && (
                <span className="rt-slot-disclosure-count">
                  {tr("已设 {count} 项", "{count} set", { count: advancedConfiguredCount })}
                </span>
              )}
            </span>
            <span className="rt-slot-disclosure-summary">
              {authMode === "custom_env"
                ? tr("默认模型 · 可执行路径", "Model · Binary path")
                : tr("默认模型 · 路径 · 附加变量", "Model · Path · Extra env")}
            </span>
          </button>

          {showAdvanced && (
            <div className="rt-slot-group rt-slot-advanced-card">
              {isGuidedCodeBuddyPrimary && (
                <>
                  <div className="rt-slot-row">
                    <label className="rt-slot-row-label" htmlFor="rt-slot-label-input">
                      {tr("备注名", "Alias")}
                    </label>
                    <input
                      id="rt-slot-label-input"
                      type="text"
                      className="rt-slot-inline-input"
                      value={slotLabel}
                      placeholder={tr("可选，留空显示「默认账号」", "Optional, defaults to \"Default\"")}
                      maxLength={60}
                      disabled={saving}
                      onChange={(e) => setSlotLabel(e.target.value)}
                    />
                  </div>
                  <div className="rt-slot-row">
                    <span className="rt-slot-row-label">{tr("轮换角色", "Pool Role")}</span>
                    <div className="rt-slot-role-pills" role="radiogroup" aria-label={tr("轮换角色", "Pool role")}>
                      {roleChoices.map((choice) => (
                        <button
                          key={choice.id}
                          type="button"
                          role="radio"
                          aria-checked={poolRole === choice.id}
                          className="rt-slot-role-pill"
                          data-active={poolRole === choice.id || undefined}
                          disabled={saving}
                          onClick={() => setPoolRole(choice.id)}
                        >
                          {choice.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {apiKeyPresets.length > 1 && (
                    <div className="rt-slot-row">
                      <span className="rt-slot-row-label">{tr("凭据类型", "Credential")}</span>
                      <div className="rt-slot-role-pills">
                        {apiKeyPresets.map((p, idx) => (
                          <button
                            key={p.apiKeyEnvVar}
                            type="button"
                            className="rt-slot-role-pill"
                            data-active={idx === presetIdx || undefined}
                            disabled={saving}
                            onClick={() => handlePresetSwitch(idx)}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
              <div className="rt-slot-row">
                <label className="rt-slot-row-label" htmlFor="rt-slot-model-input">
                  {tr("默认模型", "Model")}
                </label>
                <input
                  id="rt-slot-model-input"
                  type="text"
                  className="rt-slot-inline-input rt-slot-mono"
                  value={modelInput}
                  placeholder={tr("留空沿用伙伴或 CLI 默认", "Defaults to partner / CLI setting")}
                  disabled={saving}
                  onChange={(e) => setModelInput(e.target.value)}
                />
              </div>

              <div className="rt-slot-row">
                <label className="rt-slot-row-label" htmlFor="rt-slot-cmd-input">
                  {tr("可执行路径", "Binary")}
                </label>
                <input
                  id="rt-slot-cmd-input"
                  type="text"
                  className="rt-slot-inline-input rt-slot-mono"
                  value={commandInput}
                  placeholder={baseCommand}
                  disabled={saving}
                  onChange={(e) => setCommandInput(e.target.value)}
                />
              </div>

              {authMode !== "custom_env" && (
                <div className="rt-slot-row-env-section">
                  <div className="rt-slot-group-caption">{tr("附加环境变量", "Extra Environment Variables")}</div>
                  {renderEnvEditorRows()}
                </div>
              )}
            </div>
          )}
        </div>

        {formError && (
          <div className="rt-path-modal-error" role="alert">
            {formError}
          </div>
        )}
      </form>
    </Modal>
  );
}

export interface RuntimePoolPolicyTarget {
  entry: RuntimeCatalogEntry;
  provider: RuntimeProviderRecord;
  policy: RuntimePresetPoolPolicy;
}

export function RuntimePoolPolicyModal({
  target,
  onClose,
  onSave,
}: {
  target: RuntimePoolPolicyTarget | null;
  onClose: () => void;
  onSave: (preset: string, patch: Partial<RuntimePresetPoolPolicy>) => Promise<void>;
}) {
  const { tr } = useI18n();
  const [strategy, setStrategy] = useState<RuntimeRotationStrategy>("smart_balance");
  const [stickySession, setStickySession] = useState(true);
  const [lowQuotaThresholdPct, setLowQuotaThresholdPct] = useState("5");
  const [defaultCooldownMinutes, setDefaultCooldownMinutes] = useState("10");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!target) return;
    setStrategy(target.policy.strategy);
    setStickySession(target.policy.stickySession);
    setLowQuotaThresholdPct(String(target.policy.lowQuotaThresholdPct));
    setDefaultCooldownMinutes(String(target.policy.defaultCooldownMinutes));
    setErr("");
    setSaving(false);
  }, [target]);

  if (!target) return null;

  const strategyOptions: Array<{ id: RuntimeRotationStrategy; title: string; desc: string; recommended?: boolean }> = [
    {
      id: "smart_balance",
      title: tr("智能均衡", "Smart Balance"),
      recommended: true,
      desc: tr("优先选空闲且剩余额度更高的槽位，无实时额度时自动平滑轮转。", "Prefers idle slots with more remaining quota; smoothly rotates when live quota isn't exposed."),
    },
    {
      id: "fill_then_next",
      title: tr("用满再切", "Fill Then Next"),
      desc: tr("按槽位顺序优先消耗排在前面的账号，限流或低于阈值后再切下一个。", "Consumes slots in order and advances on rate limit or low remaining quota."),
    },
    {
      id: "round_robin",
      title: tr("严格轮询", "Round-Robin"),
      desc: tr("每个新任务按顺序轮流分配，均匀打散各槽位请求频率。", "Cycles evenly across active slots for every new task to spread RPM."),
    },
    {
      id: "off",
      title: tr("关闭自动轮换", "Rotation Off"),
      desc: tr("严格使用伙伴各自绑定的单一槽位，仅保留跨引擎备选接力。", "Disables same-engine rotation; partners strictly use their bound slot."),
    },
  ];

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErr("");
    try {
      const thresholdNum = Math.max(0, Math.min(50, Math.round(Number(lowQuotaThresholdPct) || 5)));
      const cooldownNum = Math.max(1, Math.min(180, Math.round(Number(defaultCooldownMinutes) || 10)));
      await onSave(target.entry.preset, {
        strategy,
        stickySession,
        lowQuotaThresholdPct: thresholdNum,
        defaultCooldownMinutes: cooldownNum,
      });
      onClose();
    } catch (failure) {
      setErr(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      className="rt-sheet-modal rt-pool-policy-modal"
      title={(
        <div className="rt-slot-hero">
          <span className="rt-slot-hero-icon" aria-hidden="true">
            <RuntimeEngineIcon provider={target.provider} size={20} />
          </span>
          <div className="rt-slot-hero-copy">
            <span className="rt-slot-hero-title">
              {tr("{name} 轮换与冷却设置", "{name} Rotation & Cooldown", { name: target.entry.shortName })}
            </span>
            <span className="rt-slot-hero-sub">
              {tr("仅作用于默认主凭据与 API Key / 自定义环境槽位；独立 OAuth 账号始终仅按伙伴绑定。", "Applies only to default + API Key / custom env slots; isolated OAuth accounts remain strictly bind-only.")}
            </span>
          </div>
        </div>
      )}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <div className="rt-path-modal-spacer" />
          <Button variant="text" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button variant="filled" className="rt-sheet-primary-btn" type="submit" form="rt-pool-policy-form" disabled={saving}>
            {saving ? tr("保存中…", "Saving…") : tr("保存策略", "Save Policy")}
          </Button>
        </>
      )}
    >
      <form id="rt-pool-policy-form" className="rt-slot-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {/* Grouped Radio List */}
        <div className="rt-slot-group rt-pool-radio-group" role="radiogroup" aria-label={tr("轮换策略", "Rotation strategy")}>
          {strategyOptions.map((opt) => {
            const active = strategy === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                className="rt-pool-radio-row"
                data-active={active || undefined}
                onClick={() => setStrategy(opt.id)}
              >
                <span className="rt-pool-radio-copy">
                  <span className="rt-pool-radio-head">
                    <span className="rt-pool-radio-title">{opt.title}</span>
                    {opt.recommended && (
                      <span className="rt-badge rt-badge-pool">{tr("推荐", "Recommended")}</span>
                    )}
                  </span>
                  <span className="rt-pool-radio-desc">{opt.desc}</span>
                </span>
                <span className="rt-pool-radio-check" aria-hidden="true">
                  {active && <CheckMarkIcon />}
                </span>
              </button>
            );
          })}
        </div>

        {/* Grouped Parameters Card */}
        <div className="rt-slot-group">
          <div className="rt-slot-row rt-slot-row-tall">
            <div className="rt-slot-row-stack">
              <span className="rt-slot-row-label">{tr("同会话槽位粘性", "Sticky Session Slot")}</span>
              <span className="rt-slot-row-sub">
                {tr("连续多轮留在当前健康槽位，保上下文续接与缓存", "Keep turns on the current healthy slot to preserve resume & cache")}
              </span>
            </div>
            <SettingsSwitch
              aria-label={tr("同会话槽位粘性", "Sticky session slot")}
              checked={stickySession}
              disabled={saving || strategy === "off"}
              onChange={(e) => setStickySession(e.target.checked)}
            />
          </div>

          <div className="rt-slot-row rt-slot-row-tall">
            <div className="rt-slot-row-stack">
              <label className="rt-slot-row-label" htmlFor="rt-pool-threshold">
                {tr("低额度提前避让", "Low-Quota Avoidance")}
              </label>
              <span className="rt-slot-row-sub">
                {tr("剩余额度不高于此值时，新任务优先选其他槽位", "Prefer other slots once remaining quota drops to or below this %")}
              </span>
            </div>
            <div className="rt-slot-num-control">
              <input
                id="rt-pool-threshold"
                type="number"
                min={0}
                max={50}
                className="rt-slot-num-input"
                value={lowQuotaThresholdPct}
                disabled={saving || strategy === "off"}
                onChange={(e) => setLowQuotaThresholdPct(e.target.value)}
              />
              <span className="rt-slot-num-unit">%</span>
            </div>
          </div>

          <div className="rt-slot-row rt-slot-row-tall">
            <div className="rt-slot-row-stack">
              <label className="rt-slot-row-label" htmlFor="rt-pool-cooldown">
                {tr("默认限流冷却", "Default Cooldown")}
              </label>
              <span className="rt-slot-row-sub">
                {tr("限流报错未附带重置时间时，按此时长暂停调度", "Cooldown duration when a 429 error omits an explicit reset time")}
              </span>
            </div>
            <div className="rt-slot-num-control">
              <input
                id="rt-pool-cooldown"
                type="number"
                min={1}
                max={180}
                className="rt-slot-num-input"
                value={defaultCooldownMinutes}
                disabled={saving}
                onChange={(e) => setDefaultCooldownMinutes(e.target.value)}
              />
              <span className="rt-slot-num-unit">{tr("分钟", "min")}</span>
            </div>
          </div>
        </div>

        {err && <div className="rt-path-modal-error" role="alert">{err}</div>}
      </form>
    </Modal>
  );
}
