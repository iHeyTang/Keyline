import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type { LightBrainConfig, RuntimeKind, RuntimePreset, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { RUNTIME_ENGINE_CATALOG, type RuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";
import "../../packages/ui/modal.css";
import "./agent-runtime-settings.css";

const RUNTIME_KIND_LABELS: Record<Exclude<RuntimeKind, "builtin_api">, string> = {
  cli_process: "CLI 进程",
  acp_local: "ACP 协议",
};

type ExternalRuntimeKind = Exclude<RuntimeKind, "builtin_api">;
type CatalogKindFilter = "all" | "cli_process" | "acp_local";

interface PathModalTarget {
  id?: string;
  name: string;
  shortName: string;
  vendor?: string;
  kind: ExternalRuntimeKind;
  preset: RuntimePreset;
  defaultCommand: string;
  existing?: RuntimeProviderRecord;
}

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function findCatalogForProvider(provider: RuntimeProviderRecord): RuntimeCatalogEntry | undefined {
  return RUNTIME_ENGINE_CATALOG.find(
    (entry) => entry.id === provider.id || (provider.preset && entry.preset === provider.preset),
  );
}

export default function AgentRuntimeSettings() {
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [lightBrain, setLightBrain] = useState<LightBrainConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  // Catalog browsing
  const [catalogKind, setCatalogKind] = useState<CatalogKindFilter>("all");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string>("");

  // Compact modal for specifying / overriding an engine's executable path
  const [pathTarget, setPathTarget] = useState<PathModalTarget | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [pathSaving, setPathSaving] = useState(false);
  const [pathPicking, setPathPicking] = useState(false);
  const [pathError, setPathError] = useState("");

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

  const configuredByKey = useMemo(() => {
    const map = new Map<string, RuntimeProviderRecord>();
    for (const p of providers) {
      map.set(p.id, p);
      if (p.preset) map.set(`preset:${p.preset}`, p);
    }
    return map;
  }, [providers]);

  const cliCount = useMemo(
    () => RUNTIME_ENGINE_CATALOG.filter((e) => e.kind === "cli_process").length,
    [],
  );
  const acpCount = useMemo(
    () => RUNTIME_ENGINE_CATALOG.filter((e) => e.kind === "acp_local").length,
    [],
  );

  const visibleCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return RUNTIME_ENGINE_CATALOG.filter((entry) => {
      if (catalogKind !== "all" && entry.kind !== catalogKind) return false;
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
  }, [catalogKind, catalogQuery]);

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

  function openCatalogPathModal(entry: RuntimeCatalogEntry, existing?: RuntimeProviderRecord) {
    setPathTarget({
      id: existing?.id ?? entry.id,
      name: existing?.name ?? entry.name,
      shortName: entry.shortName,
      vendor: entry.vendor,
      kind: entry.kind,
      preset: entry.preset,
      defaultCommand: entry.command,
      existing,
    });
    setPathInput(existing?.command || entry.command);
    setPathError("");
  }

  function openProviderPathModal(provider: RuntimeProviderRecord) {
    const matched = findCatalogForProvider(provider);
    if (matched) {
      openCatalogPathModal(matched, provider);
      return;
    }
    if (provider.kind === "builtin_api") return;
    setPathTarget({
      id: provider.id,
      name: provider.name,
      shortName: provider.name,
      kind: provider.kind,
      preset: provider.preset ?? "custom",
      defaultCommand: provider.command ?? "",
      existing: provider,
    });
    setPathInput(provider.command ?? "");
    setPathError("");
  }

  function closePathModal() {
    if (pathSaving || pathPicking) return;
    setPathTarget(null);
    setPathInput("");
    setPathError("");
  }

  async function pickExecutableFile() {
    if (!pathTarget || pathPicking || pathSaving) return;
    setPathPicking(true);
    setPathError("");
    try {
      const picked = await invoke<string | null>("agent_runtime_pick_executable", {
        title: `选择 ${pathTarget.shortName} 可执行文件`,
      });
      if (picked) {
        setPathInput(picked);
      }
    } catch (failure) {
      setPathError(errorMessage(failure));
    } finally {
      setPathPicking(false);
    }
  }

  async function saveEnginePath(event: FormEvent) {
    event.preventDefault();
    if (!pathTarget) return;
    const nextCommand = pathInput.trim();
    if (!nextCommand) {
      setPathError("请输入可执行文件路径或命令名。");
      return;
    }
    setPathSaving(true);
    setPathError("");
    setError("");
    const previous = pathTarget.existing;
    try {
      const saved = await workspaceRpc<RuntimeProviderRecord>("runtime_provider_upsert", {
        ...(pathTarget.id ? { id: pathTarget.id } : {}),
        name: pathTarget.name,
        kind: pathTarget.kind,
        preset: pathTarget.preset,
        command: nextCommand,
        config: previous?.config ?? {},
      });
      const probed = await workspaceRpc<RuntimeProviderRecord[]>("runtime_probe", {
        providerId: saved.id,
      });
      const checked = probed.find((item) => item.id === saved.id) ?? probed[0];

      if (!checked?.available) {
        // Avoid leaving behind a broken record or overwriting a previously working path.
        if (!previous) {
          await workspaceRpc("runtime_provider_delete", { id: saved.id }).catch(() => {});
        } else if (previous.available && previous.command && previous.command !== nextCommand) {
          await workspaceRpc("runtime_provider_upsert", {
            id: previous.id,
            name: previous.name,
            kind: previous.kind,
            preset: previous.preset,
            command: previous.command,
            config: previous.config ?? {},
          }).catch(() => {});
          await workspaceRpc("runtime_probe", { providerId: previous.id }).catch(() => {});
        }
        await load();
        setPathError("未能在该路径检测到可执行文件，请检查路径、执行权限或点击「浏览…」重新选择。");
        return;
      }

      await load();
      setStatus(
        `已更新「${pathTarget.shortName}」路径并校验通过${checked.detectedVersion ? `（${checked.detectedVersion}）` : ""}。`,
      );
      setPathTarget(null);
      setPathInput("");
      setPathError("");
    } catch (failure) {
      setPathError(errorMessage(failure));
    } finally {
      setPathSaving(false);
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

  const canResetDefault = Boolean(
    pathTarget?.defaultCommand && pathInput.trim() !== pathTarget.defaultCommand,
  );

  return (
    <div className="settings-form">
      <SettingsGroup title="已接入的本地引擎">
        <SettingsRow
          label="自动探测本机引擎"
          tooltip={`自动扫描 ${RUNTIME_ENGINE_CATALOG.length} 款主流 Agent CLI 与 ACP 引擎（Codex、Claude Code、Gemini、Cursor、Copilot、OpenCode、DeepSeek、Qwen、Kimi、CodeBuddy、Trae、Qoder、iFlow 等），免额外 API Key。`}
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
            description="点击上方「扫描本机引擎」自动探测；若已安装但不在默认 PATH 中，可在下方目录点「指定路径」。"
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
              <Button variant="text" disabled={busy} onClick={() => openProviderPathModal(provider)}>
                修改路径
              </Button>
              <Button variant="text" disabled={busy} onClick={() => { void removeProvider(provider.id); }}>
                删除
              </Button>
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>

      <SettingsGroup title={`支持的引擎目录（${RUNTIME_ENGINE_CATALOG.length}）`}>
        <div className="rt-catalog-toolbar">
          <div className="rt-catalog-tabs" role="tablist" aria-label="按协议筛选引擎">
            {([
              ["all", `全部 ${RUNTIME_ENGINE_CATALOG.length}`],
              ["cli_process", `CLI ${cliCount}`],
              ["acp_local", `ACP ${acpCount}`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className="rt-catalog-tab"
                aria-selected={catalogKind === key}
                onClick={() => setCatalogKind(key)}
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
            const installed = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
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
                </div>
                <div className="rt-catalog-item-foot">
                  <span className="rt-catalog-cmd" title={isReady && installed?.command ? installed.command : entry.installHint}>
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
                      onClick={() => openCatalogPathModal(entry, installed)}
                    >
                      {isReady ? "修改路径" : "指定路径"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SettingsGroup>

      {lightBrain && (
        <SettingsGroup title="后台智能辅助">
          <SettingsRow
            label="自动分派与后台转任务"
            htmlFor="lb-auto-routing"
            tooltip="未指定伙伴时自动匹配负责人，并将复杂耗时请求拆为后台任务。"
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
            tooltip="每轮回复后自动提炼你的偏好与约束（纯本地 CLI 场景可关闭以减少额外调用）。"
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
            tooltip="对话接近上下文上限时自动压缩早期轮次。"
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

      {status && <div className="settings-note">{status}</div>}
      {error && <div className="settings-error" role="alert">{error}</div>}

      <Modal
        open={Boolean(pathTarget)}
        title={pathTarget ? (
          <span className="rt-path-modal-title">
            <RuntimeEngineIcon
              provider={{
                id: pathTarget.id ?? pathTarget.preset,
                preset: pathTarget.preset,
                kind: pathTarget.kind,
                name: pathTarget.name,
                command: pathTarget.defaultCommand,
              }}
              size={18}
            />
            <span>{pathTarget.existing ? `修改 ${pathTarget.shortName} 路径` : `指定 ${pathTarget.shortName} 路径`}</span>
          </span>
        ) : ""}
        description={pathTarget
          ? `${pathTarget.vendor ? `${pathTarget.vendor} · ` : ""}默认命令 ${pathTarget.defaultCommand || "自定义"}，将完整保留官方预设参数与 MCP 能力。`
          : undefined}
        onCancel={closePathModal}
        actions={pathTarget ? (
          <>
            {canResetDefault && (
              <Button
                variant="text"
                disabled={pathSaving || pathPicking}
                onClick={() => {
                  setPathInput(pathTarget.defaultCommand);
                  setPathError("");
                }}
              >
                恢复默认命令
              </Button>
            )}
            <div className="rt-path-modal-spacer" />
            <Button variant="text" disabled={pathSaving || pathPicking} onClick={closePathModal}>
              取消
            </Button>
            <Button
              variant="filled"
              type="submit"
              form="rt-engine-path-form"
              disabled={pathSaving || pathPicking || !pathInput.trim()}
            >
              {pathSaving ? "校验中…" : "保存并校验"}
            </Button>
          </>
        ) : undefined}
      >
        {pathTarget && (
          <form
            id="rt-engine-path-form"
            className="rt-path-modal-form"
            onSubmit={(event) => { void saveEnginePath(event); }}
          >
            <label className="rt-path-modal-label" htmlFor="rt-engine-path-input">
              可执行文件路径或命令
            </label>
            <div className="rt-path-modal-row">
              <input
                id="rt-engine-path-input"
                type="text"
                className="rt-path-modal-input"
                value={pathInput}
                placeholder={`例如：/opt/homebrew/bin/${pathTarget.defaultCommand || "cli"}`}
                autoFocus
                disabled={pathSaving || pathPicking}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  if (pathError) setPathError("");
                }}
              />
              <Button
                variant="capsule"
                type="button"
                disabled={pathSaving || pathPicking}
                onClick={() => { void pickExecutableFile(); }}
              >
                {pathPicking ? "选择中…" : "浏览…"}
              </Button>
            </div>
            <p className="rt-path-modal-hint">
              适用于安装在 nvm、conda、uv 等自定义环境目录中、自动扫描未命中的本机程序。
            </p>
            {pathError && (
              <div className="rt-path-modal-error" role="alert">
                {pathError}
              </div>
            )}
          </form>
        )}
      </Modal>
    </div>
  );
}
