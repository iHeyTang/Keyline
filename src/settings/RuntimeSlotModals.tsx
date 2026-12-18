import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type FormEvent } from "react";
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
import { readProviderSlotLabel, readProviderSlotRole } from "../panels/runtime-provider-picker";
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
  const { tr } = useI18n();
  const spec = useMemo(() => (target ? getRuntimeMultiSlotSpec(target.entry) : null), [target]);
  const hasOAuthIsolation = Boolean(spec?.oauthIsolation);
  const apiKeyPresets = spec?.apiKeyPresets ?? [];

  const [authMode, setAuthMode] = useState<Exclude<RuntimeSlotAuthMode, "default">>("api_key");
  const [slotLabel, setSlotLabel] = useState("");
  const [poolRole, setPoolRole] = useState<RuntimeSlotRole>("active");
  const [presetIdx, setPresetIdx] = useState(0);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [apiKeyExistingPreview, setApiKeyExistingPreview] = useState("");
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

    if (target.mode === "create") {
      const defaultAuth: Exclude<RuntimeSlotAuthMode, "default"> = entrySpec.oauthIsolation
        ? "oauth_isolated"
        : presets.length > 0
          ? "api_key"
          : "custom_env";
      setAuthMode(defaultAuth);
      setSlotLabel("");
      setPoolRole("active");
      setPresetIdx(0);
      setApiKeyInput("");
      setApiKeyExistingPreview("");
      setBaseUrlInput("");
      setEnvRows(defaultAuth === "custom_env" ? [{ key: "", value: "" }] : []);
      setModelInput("");
      setCommandInput(target.provider.command ?? target.entry.command);
      setShowAdvanced(false);
      setLoginAfterCreate(Boolean(entrySpec.oauthIsolation && target.entry.authSpec));
    } else {
      const cfg = readSlotConfig(target.provider);
      const env = readSlotEnv(target.provider);
      const rawAuth = typeof cfg.authMode === "string" ? cfg.authMode : (target.isPrimary ? "default" : "custom_env");
      const effectiveMode: Exclude<RuntimeSlotAuthMode, "default"> = rawAuth === "oauth_isolated"
        ? "oauth_isolated"
        : rawAuth === "api_key"
          ? "api_key"
          : "custom_env";
      setAuthMode(effectiveMode);
      setSlotLabel(
        typeof cfg.slotLabel === "string" && cfg.slotLabel.trim()
          ? cfg.slotLabel.trim()
          : (target.isPrimary ? "" : readProviderSlotLabel(target.provider)),
      );
      setPoolRole(readProviderSlotRole(target.provider));
      setModelInput(typeof cfg.model === "string" ? cfg.model : "");
      setCommandInput(target.provider.command ?? target.entry.command);
      setShowAdvanced(Boolean(cfg.model));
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
      const chosenPreset = presets[chosenIdx];
      const consumedKeys = new Set<string>(protectedKeys);

      if (effectiveMode === "api_key" && chosenPreset) {
        const curKey = env[chosenPreset.apiKeyEnvVar] ?? "";
        setApiKeyInput("");
        setApiKeyExistingPreview(curKey ? maskSecretPreview(curKey) : "");
        consumedKeys.add(chosenPreset.apiKeyEnvVar);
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
  const currentPreset = apiKeyPresets[presetIdx] ?? apiKeyPresets[0];

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    const cleanLabel = slotLabel.trim();
    if (!isPrimary && !cleanLabel) {
      setFormError(tr("请填写槽位名称（例如：公司 Pro、备用 Key）。", "Please enter a slot name (e.g. Work Pro, Backup Key)."));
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
          env[currentPreset.apiKeyEnvVar] = cleanKey;
          if (currentPreset.baseUrlEnvVar && baseUrlInput.trim()) {
            env[currentPreset.baseUrlEnvVar] = baseUrlInput.trim();
          }
        }
        for (const row of envRows) {
          const k = row.key.trim();
          const v = row.value.trim();
          if (!k && !v) continue;
          if (!k || !v) {
            setFormError(tr("环境变量的键和值均不能为空。", "Environment variable keys and values must both be filled."));
            setSaving(false);
            return;
          }
          env[k] = v;
        }
        if (authMode === "custom_env" && Object.keys(env).length === 0 && commandInput.trim() === (target.provider.command ?? target.entry.command)) {
          setFormError(tr("请至少配置一项环境变量或自定义可执行路径。", "Please configure at least one environment variable or custom executable path."));
          setSaving(false);
          return;
        }

        const saved = await workspaceRpc<RuntimeProviderRecord>("runtime_slot_create", {
          preset: target.entry.preset,
          slotLabel: cleanLabel,
          authMode,
          poolRole,
          ...(commandInput.trim() ? { command: commandInput.trim() } : {}),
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

        if (existingRawAuth === "api_key" && currentPreset) {
          if (apiKeyInput.trim()) {
            envPatch[currentPreset.apiKeyEnvVar] = apiKeyInput.trim();
          }
          if (currentPreset.baseUrlEnvVar) {
            const cleanUrl = baseUrlInput.trim();
            if (cleanUrl) envPatch[currentPreset.baseUrlEnvVar] = cleanUrl;
            else if (existingEnv[currentPreset.baseUrlEnvVar]) envPatch[currentPreset.baseUrlEnvVar] = null;
          }
        }

        const retainedKeys = new Set<string>();
        if (existingRawAuth === "api_key" && currentPreset) {
          retainedKeys.add(currentPreset.apiKeyEnvVar);
          if (currentPreset.baseUrlEnvVar) retainedKeys.add(currentPreset.baseUrlEnvVar);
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

        // Remove any previously existing non-protected keys that were deleted from the list
        for (const oldKey of Object.keys(existingEnv)) {
          if (!retainedKeys.has(oldKey) && !(oldKey in envPatch)) {
            envPatch[oldKey] = null;
          }
        }

        const saved = await workspaceRpc<RuntimeProviderRecord>("runtime_slot_update", {
          providerId: target.provider.id,
          slotLabel: cleanLabel,
          poolRole,
          model: modelInput.trim() || null,
          ...(commandInput.trim() && commandInput.trim() !== target.provider.command ? { command: commandInput.trim() } : {}),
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

  const titleText = isEdit
    ? tr("编辑 {name} 槽位", "Edit {name} Slot", { name: target.entry.shortName })
    : tr("为 {name} 添加账号 / 配置槽位", "Add Account / Slot for {name}", { name: target.entry.shortName });

  return (
    <Modal
      open
      className="rt-sheet-modal rt-slot-modal"
      title={(
        <span className="rt-path-modal-title">
          <RuntimeEngineIcon provider={target.provider} size={18} />
          <span>{titleText}</span>
        </span>
      )}
      description={isEdit
        ? tr("调整该槽位的名称、轮换角色、专属模型或环境变量。", "Update slot label, rotation role, optional model override, or environment variables.")
        : tr("新增的槽位将自动加入 {name} 引擎池，可按轮换策略分摊请求或在限流时无缝接力。", "New slots join the {name} pool for automatic rotation or rate-limit failover.", {
          name: target.entry.shortName,
        })}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <div className="rt-path-modal-spacer" />
          <Button variant="text" disabled={saving} onClick={onClose}>
            {tr("取消", "Cancel")}
          </Button>
          <Button
            variant="filled"
            type="submit"
            form="rt-slot-editor-form"
            disabled={saving || (!isPrimary && !slotLabel.trim())}
          >
            {saving
              ? tr("保存中…", "Saving…")
              : !isEdit && authMode === "oauth_isolated" && loginAfterCreate && target.entry.authSpec
                ? tr("创建并去登录", "Create & Sign In")
                : isEdit
                  ? tr("保存更改", "Save Changes")
                  : tr("添加槽位", "Add Slot")}
          </Button>
        </>
      )}
    >
      <form id="rt-slot-editor-form" className="rt-slot-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {!isEdit && (
          <div className="rt-slot-field">
            <span className="rt-path-modal-label">{tr("接入方式", "Slot Mode")}</span>
            <div className="rt-slot-mode-tabs" role="tablist">
              {hasOAuthIsolation && (
                <button
                  type="button"
                  role="tab"
                  className="rt-slot-mode-tab"
                  aria-selected={authMode === "oauth_isolated"}
                  onClick={() => { setAuthMode("oauth_isolated"); setFormError(""); }}
                >
                  {tr("独立 OAuth 账号", "Isolated OAuth")}
                </button>
              )}
              {apiKeyPresets.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  className="rt-slot-mode-tab"
                  aria-selected={authMode === "api_key"}
                  onClick={() => { setAuthMode("api_key"); setFormError(""); }}
                >
                  {tr("API Key / 端点", "API Key / Endpoint")}
                </button>
              )}
              <button
                type="button"
                role="tab"
                className="rt-slot-mode-tab"
                aria-selected={authMode === "custom_env"}
                onClick={() => {
                  setAuthMode("custom_env");
                  setEnvRows((prev) => (prev.length === 0 ? [{ key: "", value: "" }] : prev));
                  setFormError("");
                }}
              >
                {tr("自定义环境变量", "Custom Env")}
              </button>
            </div>
            {!hasOAuthIsolation && spec.oauthUnsupportedNote && (
              <p className="rt-slot-hint">{spec.oauthUnsupportedNote}</p>
            )}
          </div>
        )}

        <div className="rt-slot-two-col">
          <div className="rt-slot-field">
            <label className="rt-path-modal-label" htmlFor="rt-slot-label-input">
              {isPrimary
                ? tr("槽位备注名（可选）", "Slot Alias (Optional)")
                : tr("槽位名称", "Slot Name")}
            </label>
            <input
              id="rt-slot-label-input"
              type="text"
              className="rt-path-modal-input"
              value={slotLabel}
              placeholder={isPrimary
                ? tr("留空显示「默认账号」", "Leave blank for \"Default\"")
                : tr("例如：公司 Pro、个人号 2、中转备用", "e.g. Work Pro, Personal #2, Backup Key")}
              maxLength={60}
              autoFocus
              disabled={saving}
              onChange={(e) => setSlotLabel(e.target.value)}
            />
          </div>

          <div className="rt-slot-field">
            <label className="rt-path-modal-label" htmlFor="rt-slot-role-select">
              {tr("池内角色", "Pool Role")}
            </label>
            <select
              id="rt-slot-role-select"
              className="rt-slot-select"
              value={poolRole}
              disabled={saving}
              onChange={(e) => setPoolRole(e.target.value as RuntimeSlotRole)}
            >
              <option value="active">{tr("参与常规轮换", "Active in rotation")}</option>
              <option value="fallback_only">{tr("仅兜底（常规槽位限流时顶上）", "Fallback only (used on rate limit)")}</option>
              <option value="disabled">{tr("暂时停用", "Disabled")}</option>
            </select>
          </div>
        </div>

        {/* Mode-specific section */}
        {authMode === "oauth_isolated" && spec.oauthIsolation && (
          <div className="rt-slot-info-box">
            <div className="rt-slot-info-title">
              <span>{tr("独立凭据目录隔离", "Isolated Profile Directory")}</span>
              <code className="rt-slot-code-pill">{spec.oauthIsolation.envVar}</code>
            </div>
            <p className="rt-slot-hint">{spec.oauthIsolation.hint}</p>
            {isEdit && typeof existingCfg.isolatedDir === "string" && (
              <div className="rt-slot-path-preview" title={existingCfg.isolatedDir}>
                {existingCfg.isolatedDir}
              </div>
            )}
            {!isEdit && target.entry.authSpec && (
              <label className="rt-slot-checkbox">
                <input
                  type="checkbox"
                  checked={loginAfterCreate}
                  onChange={(e) => setLoginAfterCreate(e.target.checked)}
                />
                <span>{tr("创建后立即发起独立账号登录", "Start isolated sign-in right after creating")}</span>
              </label>
            )}
          </div>
        )}

        {authMode === "api_key" && currentPreset && (
          <div className="rt-slot-field">
            {apiKeyPresets.length > 1 && !isEdit && (
              <div className="rt-slot-preset-pills">
                {apiKeyPresets.map((p, idx) => (
                  <button
                    key={p.apiKeyEnvVar}
                    type="button"
                    className="rt-slot-preset-pill"
                    data-active={idx === presetIdx || undefined}
                    onClick={() => setPresetIdx(idx)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}
            <label className="rt-path-modal-label" htmlFor="rt-slot-apikey-input">
              {currentPreset.apiKeyEnvVar}
            </label>
            <input
              id="rt-slot-apikey-input"
              type="password"
              autoComplete="off"
              className="rt-path-modal-input"
              value={apiKeyInput}
              placeholder={apiKeyExistingPreview
                ? tr("已配置（{preview}），留空保持不变", "Configured ({preview}); leave blank to keep", { preview: apiKeyExistingPreview })
                : tr("粘贴该槽位专用的 API Key / Token", "Paste dedicated API key or token for this slot")}
              disabled={saving}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />
            {currentPreset.baseUrlEnvVar && (
              <>
                <label className="rt-path-modal-label" htmlFor="rt-slot-baseurl-input" style={{ marginTop: 8 }}>
                  {currentPreset.baseUrlEnvVar} {tr("（可选，用于自定义中转/网关端点）", "(Optional custom endpoint)")}
                </label>
                <input
                  id="rt-slot-baseurl-input"
                  type="text"
                  className="rt-path-modal-input"
                  value={baseUrlInput}
                  placeholder={currentPreset.baseUrlPlaceholder ?? "https://api.example.com/v1"}
                  disabled={saving}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                />
              </>
            )}
          </div>
        )}

        {/* Custom environment variables (always shown in custom_env mode; expandable or pre-populated in edit/other modes) */}
        {(authMode === "custom_env" || envRows.length > 0 || showAdvanced) && (
          <div className="rt-slot-field">
            <div className="rt-slot-field-head">
              <span className="rt-path-modal-label">
                {authMode === "custom_env"
                  ? tr("环境变量配置", "Environment Variables")
                  : tr("附加环境变量（可选）", "Extra Environment Variables (Optional)")}
              </span>
              <button
                type="button"
                className="rt-quota-link-btn"
                onClick={() => setEnvRows((prev) => [...prev, { key: "", value: "" }])}
              >
                + {tr("新增变量", "Add Variable")}
              </button>
            </div>
            {envRows.length === 0 ? (
              <p className="rt-slot-hint">{tr("暂无附加环境变量，点击右上角「新增变量」添加。", "No extra variables yet. Click \"Add Variable\" above.")}</p>
            ) : (
              <div className="rt-slot-env-list">
                {envRows.map((row, idx) => (
                  <div key={idx} className="rt-slot-env-row">
                    <input
                      type="text"
                      className="rt-path-modal-input rt-slot-env-key"
                      value={row.key}
                      placeholder="ENV_KEY"
                      disabled={saving || Boolean(row.isExistingSecret)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEnvRows((prev) => prev.map((item, i) => (i === idx ? { ...item, key: val } : item)));
                      }}
                    />
                    <input
                      type={SENSITIVE_KEY_RE.test(row.key) ? "password" : "text"}
                      autoComplete="off"
                      className="rt-path-modal-input rt-slot-env-val"
                      value={row.value}
                      placeholder={row.isExistingSecret ? tr("已配置（留空保持不变）", "Configured (leave blank to keep)") : tr("变量值", "Value")}
                      disabled={saving}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEnvRows((prev) => prev.map((item, i) => (i === idx ? { ...item, value: val } : item)));
                      }}
                    />
                    <button
                      type="button"
                      className="rt-slot-env-remove"
                      title={tr("移除变量", "Remove variable")}
                      onClick={() => setEnvRows((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="rt-slot-advanced-toggle">
          <button
            type="button"
            className="rt-quota-link-btn"
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced
              ? tr("收起高级选项 ▴", "Hide advanced options ▴")
              : tr("高级选项（槽位默认模型 / 路径 / 附加变量）▾", "Advanced (slot default model / binary path / env) ▾")}
          </button>
        </div>

        {showAdvanced && (
          <div className="rt-slot-two-col">
            <div className="rt-slot-field">
              <label className="rt-path-modal-label" htmlFor="rt-slot-model-input">
                {tr("槽位默认模型（可选）", "Slot Default Model (Optional)")}
              </label>
              <input
                id="rt-slot-model-input"
                type="text"
                className="rt-path-modal-input"
                value={modelInput}
                placeholder={tr("留空沿用伙伴或 CLI 默认", "Leave blank for partner/CLI default")}
                disabled={saving}
                onChange={(e) => setModelInput(e.target.value)}
              />
            </div>
            <div className="rt-slot-field">
              <label className="rt-path-modal-label" htmlFor="rt-slot-cmd-input">
                {tr("可执行路径（可选）", "Executable Path (Optional)")}
              </label>
              <input
                id="rt-slot-cmd-input"
                type="text"
                className="rt-path-modal-input"
                value={commandInput}
                placeholder={target.entry.command}
                disabled={saving}
                onChange={(e) => setCommandInput(e.target.value)}
              />
            </div>
          </div>
        )}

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

  const strategyOptions: Array<{ id: RuntimeRotationStrategy; title: string; desc: string }> = [
    {
      id: "smart_balance",
      title: tr("智能均衡（推荐）", "Smart Balance (Recommended)"),
      desc: tr("新任务与多伙伴并发优先选未冷却、并发最少且剩余额度更高的槽位；无实时额度时自动平滑轮询。", "Picks the least busy slot with highest remaining quota for new/concurrent tasks; falls back to smooth rotation when live quota isn't exposed."),
    },
    {
      id: "fill_then_next",
      title: tr("用满再切", "Fill Then Next"),
      desc: tr("严格按槽位顺序优先消耗排在前面的账号，限流或剩余额度低于阈值后再切下一个。", "Consumes slots strictly in order and moves to the next slot on rate limit or low remaining quota."),
    },
    {
      id: "round_robin",
      title: tr("严格轮询", "Round-Robin"),
      desc: tr("每个新任务按顺序轮流分配到各个常规槽位，均匀打散请求频率（RPM）。", "Distributes each new task evenly across active slots in cyclic order to spread RPM."),
    },
    {
      id: "off",
      title: tr("关闭自动轮换", "Rotation Off"),
      desc: tr("不自动跨槽位轮换，严格使用伙伴各自绑定的槽位（仍保留伙伴级跨引擎备选接力）。", "Disables automatic same-engine rotation; partners strictly use their bound slot."),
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
        <span className="rt-path-modal-title">
          <RuntimeEngineIcon provider={target.provider} size={18} />
          <span>{tr("{name} 多槽位轮换策略", "{name} Rotation Policy", { name: target.entry.shortName })}</span>
        </span>
      )}
      description={tr("配置该引擎下多个账号/配置槽位的分派与限流冷却行为。", "Configure how requests are balanced and cooled down across multiple slots for this runtime.")}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <div className="rt-path-modal-spacer" />
          <Button variant="text" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button variant="filled" type="submit" form="rt-pool-policy-form" disabled={saving}>
            {saving ? tr("保存中…", "Saving…") : tr("保存策略", "Save Policy")}
          </Button>
        </>
      )}
    >
      <form id="rt-pool-policy-form" className="rt-slot-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="rt-pool-strategy-list" role="radiogroup" aria-label={tr("轮换策略", "Rotation strategy")}>
          {strategyOptions.map((opt) => {
            const active = strategy === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                className="rt-pool-strategy-card"
                data-active={active || undefined}
                onClick={() => setStrategy(opt.id)}
              >
                <span className="rt-pool-strategy-radio" aria-hidden="true" />
                <span className="rt-pool-strategy-copy">
                  <span className="rt-pool-strategy-title">{opt.title}</span>
                  <span className="rt-pool-strategy-desc">{opt.desc}</span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="rt-pool-toggle-row">
          <div className="rt-pool-toggle-copy">
            <span className="rt-path-modal-label">{tr("同会话保持槽位粘性（推荐）", "Sticky Slot per Active Session (Recommended)")}</span>
            <span className="rt-slot-hint">
              {tr("同一对话或任务的连续多轮留在当前健康槽位，完整保留本地会话续接与 Prompt Cache；仅在限流或故障时自动切换。", "Keeps consecutive turns of the same conversation/task on the current healthy slot to preserve CLI resume & prompt caching; switches automatically on rate limit.")}
            </span>
          </div>
          <SettingsSwitch
            aria-label={tr("同会话保持槽位粘性", "Sticky slot per session")}
            checked={stickySession}
            disabled={saving || strategy === "off"}
            onChange={(e) => setStickySession(e.target.checked)}
          />
        </div>

        <div className="rt-slot-two-col">
          <div className="rt-slot-field">
            <label className="rt-path-modal-label" htmlFor="rt-pool-threshold">
              {tr("低额度提前避让阈值（%）", "Low-Quota Avoidance Threshold (%)")}
            </label>
            <input
              id="rt-pool-threshold"
              type="number"
              min={0}
              max={50}
              className="rt-path-modal-input"
              value={lowQuotaThresholdPct}
              disabled={saving || strategy === "off"}
              onChange={(e) => setLowQuotaThresholdPct(e.target.value)}
            />
            <span className="rt-slot-hint">{tr("剩余额度 ≤ 该百分比时，新任务优先分派给其他槽位（0 表示关闭）。", "Prefer other slots when remaining quota ≤ this % (0 disables).")}</span>
          </div>
          <div className="rt-slot-field">
            <label className="rt-path-modal-label" htmlFor="rt-pool-cooldown">
              {tr("默认限流冷却时长（分钟）", "Default Rate-Limit Cooldown (min)")}
            </label>
            <input
              id="rt-pool-cooldown"
              type="number"
              min={1}
              max={180}
              className="rt-path-modal-input"
              value={defaultCooldownMinutes}
              disabled={saving}
              onChange={(e) => setDefaultCooldownMinutes(e.target.value)}
            />
            <span className="rt-slot-hint">{tr("当限流报错未携带明确重置时间时，按此时长自动冷却。", "Used when a 429 error does not report an explicit reset timestamp.")}</span>
          </div>
        </div>

        {err && <div className="rt-path-modal-error" role="alert">{err}</div>}
      </form>
    </Modal>
  );
}
