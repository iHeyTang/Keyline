import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import type { LightBrainConfig, RuntimeKind, RuntimePreset, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { RUNTIME_ENGINE_CATALOG, type RuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";
import "./agent-runtime-settings.css";

const RUNTIME_KIND_LABELS: Record<Exclude<RuntimeKind, "builtin_api">, string> = {
  cli_process: "CLI 进程",
  acp_local: "ACP 协议",
};

const OUTPUT_MODE_LABELS = {
  jsonl: "JSONL 结构化流式",
  plain_text: "纯文本输出",
} as const;

const PROMPT_MODE_LABELS = {
  stdin: "标准输入（stdin）",
  arg: "命令行参数（{{prompt}}）",
} as const;

type ExternalRuntimeKind = Exclude<RuntimeKind, "builtin_api">;
type CatalogRegionFilter = "all" | "china" | "global";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export default function AgentRuntimeSettings() {
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [lightBrain, setLightBrain] = useState<LightBrainConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  // Catalog browsing
  const [catalogRegion, setCatalogRegion] = useState<CatalogRegionFilter>("all");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string>("");

  // Custom CLI / preset override form
  const customFormRef = useRef<HTMLFormElement>(null);
  const [customPreset, setCustomPreset] = useState<RuntimePreset>("custom");
  const [customName, setCustomName] = useState("");
  const [customKind, setCustomKind] = useState<ExternalRuntimeKind>("cli_process");
  const [customCommand, setCustomCommand] = useState("");
  const [customArgs, setCustomArgs] = useState("");
  const [customOutputMode, setCustomOutputMode] = useState<"jsonl" | "plain_text">("plain_text");
  const [customPromptMode, setCustomPromptMode] = useState<"stdin" | "arg">("stdin");

  const load = useCallback(async () => {
    try {
      const [list, lb] = await Promise.all([
        workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list"),
        workspaceRpc<LightBrainConfig>("workspace_light_brain_get"),
      ]);
      setProviders(list.filter((p) => p.kind !== "builtin_api"));
      setLightBrain(lb);
      setError("");
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const readyById = useMemo(() => {
    const map = new Map<string, RuntimeProviderRecord>();
    for (const p of providers) {
      if (p.available) map.set(p.id, p);
      if (p.preset && p.available) map.set(`preset:${p.preset}`, p);
    }
    return map;
  }, [providers]);

  const chinaCount = useMemo(
    () => RUNTIME_ENGINE_CATALOG.filter((e) => e.region === "china").length,
    [],
  );
  const globalCount = useMemo(
    () => RUNTIME_ENGINE_CATALOG.filter((e) => e.region === "global").length,
    [],
  );

  const visibleCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return RUNTIME_ENGINE_CATALOG.filter((entry) => {
      if (catalogRegion !== "all" && entry.region !== catalogRegion) return false;
      if (!q) return true;
      return [
        entry.name,
        entry.shortName,
        entry.vendor,
        entry.command,
        entry.preset,
        entry.description,
      ].join(" ").toLowerCase().includes(q);
    });
  }, [catalogRegion, catalogQuery]);

  async function discover() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const list = (await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover"))
        .filter((p) => p.kind !== "builtin_api");
      setProviders(list);
      setStatus(`已扫描 ${RUNTIME_ENGINE_CATALOG.length} 款主流引擎，本机可用 ${list.filter((p) => p.available).length} 个。`);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  function applyCatalogPresetToForm(entry: RuntimeCatalogEntry) {
    setCustomPreset(entry.preset);
    setCustomName(entry.name);
    setCustomKind(entry.kind);
    setCustomCommand(entry.command);
    setCustomArgs("");
    setCustomOutputMode("jsonl");
    setCustomPromptMode("stdin");
    setStatus(`已载入「${entry.shortName}」预设：可直接填写绝对路径（留空参数则沿用内置预设参数）后点击添加。`);
    customFormRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function handlePresetSelect(next: RuntimePreset) {
    setCustomPreset(next);
    if (next === "custom") {
      setCustomKind("cli_process");
      return;
    }
    if (next === "acp") {
      setCustomKind("acp_local");
      return;
    }
    const found = RUNTIME_ENGINE_CATALOG.find((e) => e.preset === next);
    if (found) {
      setCustomName(found.name);
      setCustomKind(found.kind);
      setCustomCommand(found.command);
      setCustomArgs("");
    }
  }

  function copyInstallHint(entry: RuntimeCatalogEntry) {
    void navigator.clipboard?.writeText(entry.installHint).then(() => {
      setCopiedId(entry.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === entry.id ? "" : cur));
      }, 1600);
    }).catch(() => {});
  }

  async function toggleAutomation(
    key: "enableAutoRouting" | "enableMemoryReview" | "enableContextSummary",
    enabled: boolean,
  ) {
    if (!lightBrain) return;
    const isActive = lightBrain.mode !== "disabled";
    const next = {
      enableAutoRouting: isActive && lightBrain.enableAutoRouting,
      enableMemoryReview: isActive && lightBrain.enableMemoryReview,
      enableContextSummary: isActive && lightBrain.enableContextSummary,
      [key]: enabled,
    };
    const anyEnabled = next.enableAutoRouting || next.enableMemoryReview || next.enableContextSummary;
    setBusy(true);
    setError("");
    try {
      const updated = await workspaceRpc<LightBrainConfig>("workspace_light_brain_set", {
        ...next,
        mode: anyEnabled ? "auto" : "disabled",
      });
      setLightBrain(updated);
      setStatus("后台辅助设置已保存。");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function addCustomProvider(event: FormEvent) {
    event.preventDefault();
    if (!customName.trim() || !customCommand.trim()) return;
    setBusy(true);
    setError("");
    try {
      const argsList = customArgs.trim() ? customArgs.trim().split(/\s+/) : [];
      const isNamedPreset = customPreset !== "custom" && customPreset !== "acp";
      const catalogMatch = isNamedPreset
        ? RUNTIME_ENGINE_CATALOG.find((e) => e.preset === customPreset)
        : undefined;
      const effectiveKind: ExternalRuntimeKind = catalogMatch ? catalogMatch.kind : customKind;
      const effectivePreset: RuntimePreset = catalogMatch
        ? catalogMatch.preset
        : (effectiveKind === "acp_local" ? "acp" : "custom");

      const config = effectiveKind === "acp_local"
        ? (argsList.length > 0 ? { args: argsList } : {})
        : isNamedPreset && argsList.length === 0
          ? {}
          : {
            argsTemplate: argsList,
            promptMode: customPromptMode,
            outputMode: customOutputMode,
          };

      await workspaceRpc("runtime_provider_upsert", {
        ...(catalogMatch ? { id: catalogMatch.id } : {}),
        name: customName.trim(),
        kind: effectiveKind,
        preset: effectivePreset,
        command: customCommand.trim(),
        config,
      });
      await workspaceRpc("runtime_probe");
      setCustomPreset("custom");
      setCustomName("");
      setCustomCommand("");
      setCustomArgs("");
      await load();
      setStatus("已添加并校验执行引擎。");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function removeProvider(id: string) {
    setBusy(true);
    setError("");
    try {
      await workspaceRpc("runtime_provider_delete", { id });
      await load();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const presetSelectLabel = customPreset === "custom"
    ? "自定义 CLI 进程"
    : customPreset === "acp"
      ? "通用 ACP 协议代理"
      : (RUNTIME_ENGINE_CATALOG.find((e) => e.preset === customPreset)?.shortName ?? customPreset);

  return (
    <div className="settings-form">
      <SettingsGroup title="已接入的本地引擎">
        <SettingsRow
          label="自动探测本机引擎"
          description={`自动扫描 ${RUNTIME_ENGINE_CATALOG.length} 款国内外主流 Agent CLI 与 ACP 引擎（Codex、Claude Code、Gemini、Cursor、Copilot、OpenCode、DeepSeek、Qwen、Kimi、CodeBuddy、Trae、Qoder、iFlow 等），免额外 API Key。`}
        >
          <div className="settings-inline-controls">
            <Button variant="capsule" disabled={busy} onClick={() => { void discover(); }}>
              {busy ? "扫描中…" : "扫描本机引擎"}
            </Button>
            <Button variant="text" onClick={() => { void invoke("agent_workspace_open").catch(() => {}); }}>
              在独立窗口打开
            </Button>
          </div>
        </SettingsRow>
        {providers.length === 0 ? (
          <SettingsRow
            label="尚未检测到本地执行引擎"
            description="点击上方「扫描本机引擎」自动探测，或在下方目录查看安装命令 / 手动指定命令路径。"
          >
            <span style={{ color: "var(--settings-muted)" }}>空</span>
          </SettingsRow>
        ) : providers.map((provider) => (
          <SettingsRow
            key={provider.id}
            label={(
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    display: "inline-flex",
                    color: provider.available ? undefined : "var(--settings-muted)",
                  }}
                >
                  <RuntimeEngineIcon provider={provider} size={15} monochrome={!provider.available} />
                </span>
                <span>
                  {provider.name}
                  {provider.kind !== "builtin_api" ? ` · ${RUNTIME_KIND_LABELS[provider.kind]}` : ""}
                </span>
              </span>
            )}
            description={provider.command ? `${provider.command}${provider.detectedVersion ? ` · ${provider.detectedVersion}` : ""}` : "本地 CLI 执行引擎"}
          >
            <div className="settings-inline-controls">
              <span style={{ color: provider.available ? "var(--settings-positive)" : "var(--settings-muted)" }}>
                {provider.available ? "可用" : "未检测到"}
              </span>
              <Button variant="text" disabled={busy} onClick={() => { void removeProvider(provider.id); }}>删除</Button>
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>

      <SettingsGroup title={`支持的国内外引擎目录（${RUNTIME_ENGINE_CATALOG.length}）`}>
        <div className="rt-catalog-toolbar">
          <div className="rt-catalog-tabs" role="tablist" aria-label="筛选引擎地区">
            {([
              ["all", `全部 ${RUNTIME_ENGINE_CATALOG.length}`],
              ["china", `国内主流 ${chinaCount}`],
              ["global", `国际主流 ${globalCount}`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className="rt-catalog-tab"
                aria-selected={catalogRegion === key}
                onClick={() => setCatalogRegion(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <input
            type="search"
            className="rt-catalog-search"
            value={catalogQuery}
            placeholder="搜索引擎名称或命令…"
            aria-label="搜索引擎"
            onChange={(e) => setCatalogQuery(e.target.value)}
          />
        </div>
        <div className="rt-catalog-grid">
          {visibleCatalog.map((entry) => {
            const installed = readyById.get(entry.id) ?? readyById.get(`preset:${entry.preset}`);
            const isReady = Boolean(installed?.available);
            return (
              <div key={entry.id} className="rt-catalog-item" data-ready={isReady || undefined}>
                <div className="rt-catalog-item-head">
                  <RuntimeEngineIcon
                    provider={{ id: entry.id, preset: entry.preset, kind: entry.kind, name: entry.name, command: entry.command }}
                    size={18}
                    monochrome={!isReady}
                  />
                  <div className="rt-catalog-item-title-col">
                    <span className="rt-catalog-item-name">{entry.shortName}</span>
                    <span className="rt-catalog-item-vendor">{entry.vendor} · {entry.command}</span>
                  </div>
                  {isReady ? (
                    <span className="rt-catalog-badge" data-tone="ready">已就绪</span>
                  ) : (
                    <span className="rt-catalog-badge" data-tone={entry.kind === "acp_local" ? "acp" : "cli"}>
                      {entry.kind === "acp_local" ? "ACP" : "CLI"}
                    </span>
                  )}
                </div>
                <p className="rt-catalog-item-desc">{entry.description}</p>
                <div className="rt-catalog-item-caps">
                  {entry.supportsMcp && <span className="rt-catalog-cap">MCP 注入</span>}
                  {entry.supportsResume && <span className="rt-catalog-cap">多轮续接</span>}
                  <span className="rt-catalog-cap">{entry.region === "china" ? "国内" : "国际"}</span>
                </div>
                <div className="rt-catalog-item-foot">
                  <span className="rt-catalog-cmd" title={entry.installHint}>
                    {isReady && installed?.detectedVersion ? installed.detectedVersion : entry.installHint}
                  </span>
                  <div className="rt-catalog-actions">
                    {!isReady && (
                      <button
                        type="button"
                        className="rt-catalog-mini-btn"
                        onClick={() => copyInstallHint(entry)}
                      >
                        {copiedId === entry.id ? "已复制" : "复制安装"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="rt-catalog-mini-btn"
                      onClick={() => applyCatalogPresetToForm(entry)}
                    >
                      指定路径
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SettingsGroup>

      <form ref={customFormRef} onSubmit={(event) => { void addCustomProvider(event); }}>
        <SettingsGroup title="手动添加 / 指定引擎路径">
          <SettingsRow label="引擎预设" htmlFor="custom-cli-preset" description="选择内置预设可直接复用该引擎的参数、流式解析与 MCP 注入；或选自定义 CLI / ACP 接入任意新工具。">
            <SettingsSelect
              id="custom-cli-preset"
              selectedLabel={presetSelectLabel}
              value={customPreset}
              onChange={(e) => handlePresetSelect(e.target.value as RuntimePreset)}
            >
              <option value="custom">自定义 CLI 进程</option>
              <option value="acp">通用 ACP 协议代理</option>
              {RUNTIME_ENGINE_CATALOG.map((entry) => (
                <option key={entry.id} value={entry.preset}>
                  {entry.shortName}（{entry.vendor} · {entry.command}）
                </option>
              ))}
            </SettingsSelect>
          </SettingsRow>
          <SettingsRow label="名称" htmlFor="custom-cli-name" description="在伙伴配置中显示的引擎名称。">
            <SettingsInput id="custom-cli-name" value={customName} placeholder="例如：Qwen Code / Kimi CLI / 自研 Agent"
              onChange={(e) => setCustomName(e.target.value)} />
          </SettingsRow>
          {customPreset === "custom" && (
            <>
              <SettingsRow label="协议类型" htmlFor="custom-cli-kind">
                <SettingsSelect id="custom-cli-kind"
                  selectedLabel={RUNTIME_KIND_LABELS[customKind]}
                  value={customKind}
                  onChange={(e) => setCustomKind(e.target.value as ExternalRuntimeKind)}>
                  <option value="cli_process">{RUNTIME_KIND_LABELS.cli_process}</option>
                  <option value="acp_local">{RUNTIME_KIND_LABELS.acp_local}</option>
                </SettingsSelect>
              </SettingsRow>
              {customKind === "cli_process" && (
                <>
                  <SettingsRow label="输入方式" htmlFor="custom-cli-prompt-mode">
                    <SettingsSelect
                      id="custom-cli-prompt-mode"
                      selectedLabel={PROMPT_MODE_LABELS[customPromptMode]}
                      value={customPromptMode}
                      onChange={(e) => setCustomPromptMode(e.target.value as "stdin" | "arg")}
                    >
                      <option value="stdin">{PROMPT_MODE_LABELS.stdin}</option>
                      <option value="arg">{PROMPT_MODE_LABELS.arg}</option>
                    </SettingsSelect>
                  </SettingsRow>
                  <SettingsRow label="输出格式" htmlFor="custom-cli-output-mode">
                    <SettingsSelect
                      id="custom-cli-output-mode"
                      selectedLabel={OUTPUT_MODE_LABELS[customOutputMode]}
                      value={customOutputMode}
                      onChange={(e) => setCustomOutputMode(e.target.value as "jsonl" | "plain_text")}
                    >
                      <option value="jsonl">{OUTPUT_MODE_LABELS.jsonl}</option>
                      <option value="plain_text">{OUTPUT_MODE_LABELS.plain_text}</option>
                    </SettingsSelect>
                  </SettingsRow>
                </>
              )}
            </>
          )}
          <SettingsRow label="命令或绝对路径" htmlFor="custom-cli-cmd" description="可执行文件名（需在 PATH 中）或绝对路径。">
            <SettingsInput id="custom-cli-cmd" value={customCommand} placeholder="例如：qwen 或 /usr/local/bin/kimi"
              onChange={(e) => setCustomCommand(e.target.value)} />
          </SettingsRow>
          <SettingsRow
            label="参数模板（可选）"
            htmlFor="custom-cli-args"
            description={customPreset !== "custom" && customPreset !== "acp"
              ? "留空将自动使用该内置预设的标准参数；仅在需要覆盖默认参数时填写。"
              : "空格分隔，支持 {{prompt}} / {{cwd}} / {{sessionId}} 占位符。"}
          >
            <div className="settings-inline-controls">
              <SettingsInput id="custom-cli-args" value={customArgs} placeholder={customKind === "acp_local" ? "例如：acp 或 --acp" : "例如：-p --output-format stream-json"}
                onChange={(e) => setCustomArgs(e.target.value)} />
              <Button variant="capsule" type="submit" disabled={busy || !customName.trim() || !customCommand.trim()}>
                添加
              </Button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      </form>

      {lightBrain && (
        <SettingsGroup title="后台智能辅助">
          <SettingsRow
            label="自动分派与后台转任务"
            htmlFor="lb-auto-routing"
            description="未指定伙伴时自动匹配负责人，并将复杂耗时请求拆为后台任务。"
          >
            <SettingsSwitch
              id="lb-auto-routing"
              checked={lightBrain.mode !== "disabled" && lightBrain.enableAutoRouting}
              disabled={busy}
              onChange={(e) => { void toggleAutomation("enableAutoRouting", e.target.checked); }}
            />
          </SettingsRow>
          <SettingsRow
            label="自动整理长期记忆"
            htmlFor="lb-memory-review"
            description="每轮回复后自动提炼你的偏好与约束（纯本地 CLI 场景可关闭以减少额外调用）。"
          >
            <SettingsSwitch
              id="lb-memory-review"
              checked={lightBrain.mode !== "disabled" && lightBrain.enableMemoryReview}
              disabled={busy}
              onChange={(e) => { void toggleAutomation("enableMemoryReview", e.target.checked); }}
            />
          </SettingsRow>
          <SettingsRow
            label="长对话自动摘要"
            htmlFor="lb-context-summary"
            description="对话接近上下文上限时自动压缩早期轮次。"
          >
            <SettingsSwitch
              id="lb-context-summary"
              checked={lightBrain.mode !== "disabled" && lightBrain.enableContextSummary}
              disabled={busy}
              onChange={(e) => { void toggleAutomation("enableContextSummary", e.target.checked); }}
            />
          </SettingsRow>
        </SettingsGroup>
      )}

      {status && <p className="settings-saved" role="status">{status}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </div>
  );
}
