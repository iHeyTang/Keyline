import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { primaryLanguages } from "../shared/languages";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import "./preferences.css";

export const providers = {
  openai: { label: "OpenAI", model: "gpt-5.4-mini" },
  anthropic: { label: "Anthropic", model: "claude-haiku-4-5-20251001" },
  google: { label: "Google", model: "gemini-3.5-flash-lite" },
  deepseek: { label: "DeepSeek", model: "deepseek-flash" },
  compatible: { label: "OpenAI 兼容服务", model: "" },
} as const;

export type Provider = keyof typeof providers;
interface AiSettings {
  provider: Provider;
  model: string;
  baseUrl: string;
  primaryLanguage: string;
  hasApiKey: boolean;
}

interface AgentWebSearchSettings {
  gatewayId: string;
  provider: Provider;
  model: string | null;
  deepseekWebSearch: boolean;
}

export function errorMessage(error: unknown) {
  return typeof error === "string" ? error : "操作失败，请重试。";
}

export function AiPreferences() {
  const [saved, setSaved] = useState<AiSettings | null>(null);
  const [form, setForm] = useState<AiSettings | null>(null);
  const [savedWebSearch, setSavedWebSearch] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [key, setKey] = useState<string>();
  const [editingKey, setEditingKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [savedMessage, setSavedMessage] = useState("");
  const keyEditButton = useRef<HTMLButtonElement>(null);
  const restoreKeyFocus = useRef(false);

  const formBaseUrl = form?.baseUrl.trim().replace(/\/+$/, "") ?? "";
  const hasApiKey = Boolean(saved?.hasApiKey && form?.provider === saved.provider
    && (form.provider !== "compatible" || formBaseUrl === saved.baseUrl));
  const draftKey = key === "" ? "" : key?.trim() || undefined;
  const removalPending = hasApiKey && draftKey === "";
  const showKeyInput = !hasApiKey || editingKey;
  const aiFieldsDirty = Boolean(form && saved && (
    form.provider !== saved.provider
    || form.model.trim() !== saved.model
    || (form.provider === "compatible" && formBaseUrl !== saved.baseUrl)
    || form.primaryLanguage !== saved.primaryLanguage
    || draftKey !== undefined
  ));
  const webSearchDirty = Boolean(form?.provider === "deepseek" && webSearch !== savedWebSearch);
  const isDirty = aiFieldsDirty || webSearchDirty;

  function load() {
    setError("");
    void Promise.all([
      invoke<AiSettings>("ai_settings"),
      invoke<AgentWebSearchSettings>("agent_settings").catch(() => null),
    ]).then(([value, agentValue]) => {
      setSaved(value);
      setForm(value);
      const ws = Boolean(agentValue?.provider === "deepseek" && agentValue.deepseekWebSearch);
      setSavedWebSearch(ws);
      setWebSearch(ws);
    }).catch((failure: unknown) => { setError(errorMessage(failure)); });
  }

  useEffect(load, []);

  useEffect(() => {
    if (!restoreKeyFocus.current || showKeyInput || removalPending) return;
    restoreKeyFocus.current = false;
    keyEditButton.current?.focus({ preventScroll: true });
  }, [showKeyInput, removalPending]);

  function update(changes: Partial<AiSettings>) {
    setForm((current) => current && { ...current, ...changes });
    setSavedMessage("");
  }

  function resetKey(restoreFocus = false) {
    restoreKeyFocus.current = restoreFocus;
    setKey(undefined);
    setEditingKey(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || !isDirty || busy) return;
    setBusy(true);
    setError("");
    setSavedMessage("");
    const { provider, model, baseUrl, primaryLanguage } = form;
    try {
      let nextSettings = saved!;
      if (aiFieldsDirty) {
        nextSettings = await invoke<AiSettings>("save_ai_settings", {
          settings: { provider, model, baseUrl, primaryLanguage, apiKey: draftKey },
        });
        setSaved(nextSettings);
        setForm(nextSettings);
        resetKey();
      }
      if (nextSettings.provider === "deepseek" && (webSearchDirty || (aiFieldsDirty && saved?.provider !== "deepseek"))) {
        const currentAgent = await invoke<AgentWebSearchSettings>("agent_settings");
        const updatedAgent = await invoke<AgentWebSearchSettings>("save_agent_settings", {
          settings: {
            gatewayId: currentAgent.gatewayId,
            model: currentAgent.model,
            deepseekWebSearch: webSearch,
          },
        });
        setSavedWebSearch(updatedAgent.deepseekWebSearch);
        setWebSearch(updatedAgent.deepseekWebSearch);
      } else if (nextSettings.provider !== "deepseek") {
        setSavedWebSearch(false);
        setWebSearch(false);
      }
      setSavedMessage("已保存");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-page ai-settings-page" aria-labelledby="ai-settings-heading">
      <SettingsHeading id="ai-settings-heading" title="AI 服务" />
      {form ? (
        <form className="settings-form" onSubmit={(event) => { void save(event); }}>
          <div className="ai-settings-fields">
            <fieldset disabled={busy}>
              <SettingsGroup title="连接">
                <SettingsRow label="服务商" htmlFor="ai-provider">
                  <SettingsSelect id="ai-provider" value={form.provider} selectedLabel={providers[form.provider].label} onChange={(event) => {
                    const provider = event.target.value as Provider;
                    resetKey();
                    update({
                      provider,
                      model: saved?.provider === provider ? saved.model : providers[provider].model,
                      baseUrl: saved?.provider === provider ? saved.baseUrl : "",
                    });
                  }}>
                    {Object.entries(providers).map(([id, option]) => <option value={id} key={id}>{option.label}</option>)}
                  </SettingsSelect>
                </SettingsRow>
                {form.provider === "compatible" && (
                  <SettingsRow label="API 地址" htmlFor="ai-base-url">
                    <SettingsInput id="ai-base-url" className="settings-control-wide" type="url" value={form.baseUrl} required
                      placeholder="https://example.com/v1" onChange={(event) => {
                        resetKey();
                        update({ baseUrl: event.target.value });
                      }} />
                  </SettingsRow>
                )}
                <SettingsRow label="默认模型" htmlFor="ai-model" description="供 Keyline 的 AI 功能使用。">
                  <SettingsInput id="ai-model" className="settings-control-wide" value={form.model} required spellCheck={false}
                    autoComplete="off" onChange={(event) => { update({ model: event.target.value }); }} />
                </SettingsRow>
                <SettingsRow label="API 密钥" htmlFor={showKeyInput ? "ai-key" : undefined}>
                  {showKeyInput ? (
                    <div className="settings-inline-controls settings-control-wide ai-settings-secret">
                      <SettingsInput id="ai-key" type="password" value={key ?? ""} autoComplete="new-password"
                        autoFocus={editingKey} placeholder={hasApiKey ? "输入新密钥" : "输入 API 密钥"}
                        onChange={(event) => {
                          setKey(event.target.value || undefined);
                          setSavedMessage("");
                        }} />
                      {editingKey && (
                        <Button variant="text" onClick={() => { resetKey(true); }}>取消</Button>
                      )}
                    </div>
                  ) : (
                    <div className="settings-inline-controls ai-settings-key-actions">
                      <span className="ai-settings-key-status" role="status"
                        title={removalPending ? "保存设置后移除密钥" : "已存入系统凭据库"}>
                        {removalPending ? "待移除" : "已保存"}
                      </span>
                      {removalPending ? (
                        <Button variant="capsule" autoFocus aria-label="撤销移除 API 密钥"
                          onClick={() => { resetKey(true); }}>撤销移除</Button>
                      ) : (
                        <>
                          <Button variant="capsule" ref={keyEditButton} aria-label="修改 API 密钥"
                            onClick={() => { setEditingKey(true); }}>修改</Button>
                          <Button variant="capsule" aria-label="移除 API 密钥" onClick={() => {
                            setKey("");
                            setSavedMessage("");
                          }}>移除</Button>
                        </>
                      )}
                    </div>
                  )}
                </SettingsRow>
                {form.provider === "deepseek" && (
                  <SettingsRow
                    label="联网搜索"
                    htmlFor="ai-deepseek-web-search"
                    description="允许使用 DeepSeek 时调用内置联网搜索，沿用当前 API 密钥并按调用计费。"
                  >
                    <SettingsSwitch
                      id="ai-deepseek-web-search"
                      checked={webSearch}
                      onChange={(event) => {
                        setWebSearch(event.target.checked);
                        setSavedMessage("");
                      }}
                    />
                  </SettingsRow>
                )}
              </SettingsGroup>
              <SettingsGroup title="语言">
                <SettingsRow label="主语言" htmlFor="ai-language">
                  <SettingsSelect id="ai-language" value={form.primaryLanguage}
                    selectedLabel={primaryLanguages.find(([code]) => code === form.primaryLanguage)?.[1] ?? form.primaryLanguage}
                    onChange={(event) => { update({ primaryLanguage: event.target.value }); }}>
                    {primaryLanguages.map(([code, label]) => <option value={code} key={code}>{label}</option>)}
                  </SettingsSelect>
                </SettingsRow>
              </SettingsGroup>
            </fieldset>
            <p className="settings-note">运行 AI 操作时，需要处理的内容会发送到配置的服务。</p>
          </div>
          <div className="settings-form-actions">
            <span className="settings-saved" role="status">{savedMessage}</span>
            <Button variant="capsule" type="submit" disabled={!isDirty || busy}>
              {busy ? "正在保存…" : "保存设置"}
            </Button>
          </div>
        </form>
      ) : error ? (
        <Button variant="text" onClick={load}>重新读取</Button>
      ) : <p className="settings-note" role="status">正在读取设置…</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}

interface ContextPermissionStatus {
  supported: boolean;
  configured: boolean;
  enabled: boolean;
  holdDurationMs: number;
  accessibility: boolean;
  inputMonitoring: boolean;
}

function ContextStatus({ active, children }: { active: boolean; children: string }) {
  return <span className="context-settings-status" data-active={active}>{children}</span>;
}

export function ContextPreferences() {
  const [permissions, setPermissions] = useState<ContextPermissionStatus | null>(null);
  const [holdDraft, setHoldDraft] = useState<string>();
  const statusRevision = useRef(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    const refresh = () => {
      const revision = ++statusRevision.current;
      void invoke<ContextPermissionStatus>("context_permission_status").then((value) => {
        if (current && revision === statusRevision.current) { setPermissions(value); setError(""); }
      }).catch((failure: unknown) => {
        if (current && revision === statusRevision.current) setError(errorMessage(failure));
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { current = false; window.removeEventListener("focus", refresh); };
  }, []);

  async function updateGesture(change: { enabled: boolean } | { holdDurationMs: number }) {
    setBusy(true);
    setError("");
    try {
      const command = "enabled" in change ? "set_context_enabled" : "set_context_hold_duration";
      const updated = await invoke<ContextPermissionStatus>(command, change);
      statusRevision.current++;
      setPermissions(updated);
      if ("holdDurationMs" in change) setHoldDraft(undefined);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const isMac = navigator.platform.toLowerCase().includes("mac");
  return (
    <section className="settings-page" aria-labelledby="context-settings-heading">
      <SettingsHeading id="context-settings-heading" title="随境面板" />
      {permissions ? (
        <>
          <SettingsGroup title="唤出手势">
            <SettingsRow label="启用右键长按" htmlFor="context-enabled"
              description="按住鼠标右键，打开与所在应用、区域或所选文字相关的操作。">
              <SettingsSwitch id="context-enabled" disabled={busy || !permissions.supported}
                checked={permissions.configured} onChange={(event) => { void updateGesture({ enabled: event.target.checked }); }} />
            </SettingsRow>
            <SettingsRow label="长按时长" htmlFor="context-hold-duration"
              description="按住右键多久后打开面板。默认 200 毫秒。">
              <form className="settings-inline-controls" onSubmit={(event) => {
                event.preventDefault();
                if (!busy && holdDraft !== undefined) void updateGesture({ holdDurationMs: Number(holdDraft) });
              }}>
                <SettingsInput id="context-hold-duration" type="number" min={1} max={60000} step={1} required
                  aria-describedby="context-hold-unit" className="context-hold-input"
                  disabled={busy || !permissions.supported} value={holdDraft ?? permissions.holdDurationMs}
                  onChange={(event) => {
                    const value = event.target.value;
                    setHoldDraft(value === String(permissions.holdDurationMs) ? undefined : value);
                  }} />
                <span className="context-settings-status" id="context-hold-unit">毫秒</span>
                {holdDraft !== undefined && (
                  <Button variant="capsule" type="submit" disabled={busy}>保存</Button>
                )}
              </form>
            </SettingsRow>
            <SettingsRow label="手势状态">
              <ContextStatus active={permissions.enabled}>{permissions.supported
                ? permissions.enabled ? "已就绪" : permissions.configured ? "未就绪" : "已关闭"
                : "当前平台不可用"}</ContextStatus>
            </SettingsRow>
          </SettingsGroup>
          {isMac && (
            <>
              <SettingsGroup title="系统权限">
                <SettingsRow label="辅助功能" description="读取其他应用中的选区。">
                  <ContextStatus active={permissions.accessibility}>{permissions.accessibility ? "已授权" : "未授权"}</ContextStatus>
                </SettingsRow>
                <SettingsRow label="输入监控">
                  <ContextStatus active={permissions.inputMonitoring}>{permissions.inputMonitoring ? "已授权" : "未授权"}</ContextStatus>
                </SettingsRow>
              </SettingsGroup>
              {permissions.configured && (!permissions.accessibility || !permissions.inputMonitoring || !permissions.enabled) && (
                <div className="settings-form-actions">
                  <Button variant="capsule" onClick={() => {
                    void invoke("open_context_permissions").catch((failure: unknown) => { setError(errorMessage(failure)); });
                  }}>打开系统权限设置</Button>
                </div>
              )}
            </>
          )}
        </>
      ) : !error && <p className="settings-note" role="status">正在读取手势状态…</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
