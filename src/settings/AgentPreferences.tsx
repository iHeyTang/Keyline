import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsInput, SettingsRow, SettingsSwitch } from "./controls";
import { errorMessage, providers, type Provider } from "./Preferences";

const AgentSkills = lazy(() => import("./AgentSkills"));
const AgentRuntimeSettings = lazy(() => import("./AgentRuntimeSettings"));

interface AgentSettings {
  gatewayId: string;
  provider: Provider;
  defaultModel: string;
  model: string | null;
  deepseekWebSearch: boolean;
}

interface Editor {
  settings: AgentSettings;
  model: string;
  deepseekWebSearch: boolean;
  saved: boolean;
}

function createEditor(settings: AgentSettings): Editor {
  return { settings, model: settings.model ?? "", deepseekWebSearch: settings.deepseekWebSearch, saved: false };
}

export type AgentSettingsSection = "model" | "runtimes" | "skills";

export function AgentPreferences({
  onOpenAi,
  fixedSection,
}: {
  onOpenAi: () => void;
  fixedSection?: AgentSettingsSection;
}) {
  const [section, setSection] = useState<AgentSettingsSection>(fixedSection ?? "model");
  const activeSection = fixedSection ?? section;
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const readVersion = useRef(0);

  const load = useCallback(() => {
    const version = ++readVersion.current;
    void invoke<AgentSettings>("agent_settings").then((settings) => {
      if (version !== readVersion.current) return;
      setError("");
      setEditor((current) => {
        const next = createEditor(settings);
        if (current?.settings.gatewayId !== settings.gatewayId) return next;
        return {
          ...next,
          model: current.model.trim() === (current.settings.model ?? "") ? next.model : current.model,
          deepseekWebSearch: current.deepseekWebSearch === current.settings.deepseekWebSearch
            ? next.deepseekWebSearch
            : current.deepseekWebSearch,
          saved: current.saved,
        };
      });
    }).catch((failure: unknown) => {
      if (version === readVersion.current) setError(errorMessage(failure));
    });
  }, []);

  useEffect(() => {
    let open = true;
    let dispose: UnlistenFn | undefined;
    load();
    void listen("ai-config-changed", load).then((unlisten) => {
      if (open) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      open = false;
      readVersion.current++;
      dispose?.();
    };
  }, [load]);

  const model = editor?.model.trim() || null;
  const isDirty = Boolean(editor && (
    model !== editor.settings.model || editor.deepseekWebSearch !== editor.settings.deepseekWebSearch
  ));

  function update(changes: Partial<Pick<Editor, "model" | "deepseekWebSearch">>) {
    setEditor((current) => current && { ...current, ...changes, saved: false });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || !isDirty || busy) return;
    setBusy(true);
    setError("");
    const version = readVersion.current;
    try {
      const settings = await invoke<AgentSettings>("save_agent_settings", {
        settings: { gatewayId: editor.settings.gatewayId, model, deepseekWebSearch: editor.deepseekWebSearch },
      });
      setEditor((current) => current?.settings.gatewayId === settings.gatewayId
        ? { ...createEditor(settings), saved: true }
        : current);
      if (version !== readVersion.current) load();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-page" aria-labelledby={fixedSection ? undefined : "agent-settings-heading"}>
      {!fixedSection && (
        <SettingsHeading id="agent-settings-heading" title="Agent 设置" actions={
          <SegmentedCapsule aria-label="Agent 设置分类">
            <Button variant="capsule" aria-pressed={activeSection === "model"} onClick={() => setSection("model")}>模型</Button>
            <Button variant="capsule" aria-pressed={activeSection === "runtimes"} onClick={() => setSection("runtimes")}>执行器与轻脑</Button>
            <Button variant="capsule" aria-pressed={activeSection === "skills"} onClick={() => setSection("skills")}>技能</Button>
          </SegmentedCapsule>
        } />
      )}
      {activeSection === "runtimes" ? (
        <Suspense fallback={<p className="settings-note" role="status">正在读取执行器…</p>}><AgentRuntimeSettings /></Suspense>
      ) : activeSection === "skills" ? (
        <Suspense fallback={<p className="settings-note" role="status">正在读取技能…</p>}><AgentSkills /></Suspense>
      ) : editor ? (
        <form className="settings-form" onSubmit={(event) => { void save(event); }}>
          <fieldset disabled={busy}>
            <SettingsGroup>
              <SettingsRow label="AI 服务" description="Agent 与 Keyline 的其他 AI 功能共用服务连接。">
                <div className="settings-inline-controls agent-settings-gateway">
                  <span>{providers[editor.settings.provider].label}</span>
                  <Button variant="text" onClick={onOpenAi}>配置服务</Button>
                </div>
              </SettingsRow>
              <SettingsRow label="模型" htmlFor="agent-model"
                description={<span id="agent-model-description" className="agent-settings-model-description">
                  留空时使用 AI 服务的默认模型 {editor.settings.defaultModel}。
                </span>}>
                <SettingsInput id="agent-model" className="settings-control-wide" aria-describedby="agent-model-description"
                  value={editor.model} placeholder="跟随默认模型" spellCheck={false} autoComplete="off"
                  onChange={(event) => { update({ model: event.target.value }); }} />
              </SettingsRow>
              {editor.settings.provider === "deepseek" && (
                <SettingsRow label="联网搜索" htmlFor="agent-deepseek-web-search"
                  description={<span id="agent-deepseek-web-description">
                    Agent 可将搜索词或公开网页地址发给 DeepSeek，沿用此 API 密钥并按调用计费。
                  </span>}>
                  <SettingsSwitch id="agent-deepseek-web-search" aria-describedby="agent-deepseek-web-description"
                    checked={editor.deepseekWebSearch}
                    onChange={(event) => { update({ deepseekWebSearch: event.target.checked }); }} />
                </SettingsRow>
              )}
            </SettingsGroup>
          </fieldset>
          <div className="settings-form-actions">
            <span className="settings-saved" role="status">{editor.saved ? "已保存" : ""}</span>
            <Button variant="capsule" type="submit" disabled={!isDirty || busy}>
              {busy ? "正在保存…" : "保存设置"}
            </Button>
          </div>
        </form>
      ) : error ? (
        <Button variant="text" onClick={load}>重新读取</Button>
      ) : <p className="settings-note" role="status">正在读取设置…</p>}
      {activeSection === "model" && error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
