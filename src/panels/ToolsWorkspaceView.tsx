import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import type { ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import { Button, Switch } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { DeskHeader } from "./DeskHeader";
import { VibeMicroToolCreateModal } from "./MicroToolModals";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";
import "./tools-workspace.css";

const SELECTED_TOOL_STORAGE_KEY = "keyline.tools.selectedId.v1";

function readStoredToolId(): string {
  try {
    return window.localStorage.getItem(SELECTED_TOOL_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function writeStoredToolId(id: string) {
  try {
    if (id) window.localStorage.setItem(SELECTED_TOOL_STORAGE_KEY, id);
  } catch {
    // ignore storage quota errors
  }
}

function ToolGlyph({ tool, size = 14 }: { tool: ToolRegistryRecord; size?: number }) {
  const builtin = findBuiltinTool(tool.id);
  if (builtin?.icon === "clipboard") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
        <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
        <path d="M5.8 7h4.4M5.8 10h3" />
      </svg>
    );
  }
  if (builtin?.icon === "json") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
        <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
      </svg>
    );
  }
  if (builtin?.icon === "qr") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
        <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
      </svg>
    );
  }
  if (builtin?.icon === "diff") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
        <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
    </svg>
  );
}

export interface ToolsWorkspaceLaunchRequest {
  toolId: string;
  initialInput?: Record<string, unknown>;
  nonce: number;
}

export function ToolsWorkspaceView({
  tools: externalTools,
  launchRequest,
  onToolsChanged,
  onOpenLink,
}: {
  tools?: ToolRegistryRecord[];
  launchRequest?: ToolsWorkspaceLaunchRequest | null;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
}) {
  const [localTools, setLocalTools] = useState<ToolRegistryRecord[]>(() => externalTools ?? []);
  const [loading, setLoading] = useState(!externalTools || externalTools.length === 0);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>(() => launchRequest?.toolId || readStoredToolId());
  const [handoffState, setHandoffState] = useState<{
    toolId: string;
    initialInput?: Record<string, unknown>;
    nonce: number;
  } | null>(() => (launchRequest ? { ...launchRequest } : null));
  const [busyMeta, setBusyMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [schemaRunning, setSchemaRunning] = useState(false);
  const [schemaResult, setSchemaResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (externalTools && externalTools.length > 0) {
      setLocalTools(externalTools);
      setLoading(false);
    }
  }, [externalTools]);

  const loadTools = useCallback(async () => {
    try {
      const list = await invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
        method: "tools_list",
        args: {},
      });
      if (Array.isArray(list)) setLocalTools(list);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法读取微工具列表。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  useEffect(() => {
    if (!launchRequest?.toolId) return;
    setSelectedId(launchRequest.toolId);
    writeStoredToolId(launchRequest.toolId);
    setHandoffState({ ...launchRequest });
  }, [launchRequest]);

  const tools = localTools;

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter((tool) => {
      const builtinKeywords = (findBuiltinTool(tool.id)?.keywords ?? []).join(" ");
      return `${tool.title} ${tool.slug} ${tool.description} ${tool.id} ${builtinKeywords}`.toLowerCase().includes(q);
    });
  }, [query, tools]);

  const builtinTools = useMemo(
    () => filteredTools.filter((t) => t.sourceKind === "builtin"),
    [filteredTools],
  );
  const customTools = useMemo(
    () => filteredTools.filter((t) => t.sourceKind !== "builtin"),
    [filteredTools],
  );

  // Resolve currently selected tool gracefully (fallback to first enabled or first tool)
  const selectedTool = useMemo(() => {
    if (tools.length === 0) return null;
    const direct = tools.find((t) => t.id === selectedId);
    if (direct) return direct;
    return tools.find((t) => t.enabled) ?? tools[0] ?? null;
  }, [selectedId, tools]);

  useEffect(() => {
    if (selectedTool && selectedTool.id !== selectedId) {
      setSelectedId(selectedTool.id);
      writeStoredToolId(selectedTool.id);
    }
  }, [selectedId, selectedTool]);

  useEffect(() => {
    setConfirmDelete(false);
    setSchemaRunning(false);
    setSchemaResult(null);
    setSchemaError(null);
  }, [selectedTool?.id]);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((prev) => (prev === text ? "" : prev)), 2400);
  }, []);

  const selectTool = useCallback((toolId: string, initialInput?: Record<string, unknown>) => {
    setSelectedId(toolId);
    writeStoredToolId(toolId);
    setError("");
    if (initialInput) {
      setHandoffState({ toolId, initialInput, nonce: Date.now() });
    } else {
      setHandoffState(null);
    }
  }, []);

  const handleToggleEnabled = async (tool: ToolRegistryRecord, enabled: boolean) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_enabled",
        args: { id: tool.id, enabled },
      });
      await loadTools();
      onToolsChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新启停状态失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleToggleLauncher = async (tool: ToolRegistryRecord, showInLauncher: boolean) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_launcher",
        args: { id: tool.id, showInLauncher },
      });
      await loadTools();
      onToolsChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新闪派展示失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleExportKltool = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      const res = await invoke<{ filename: string; json: string }>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      const blob = new Blob([res.json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = res.filename || `${tool.slug}.kltool.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showNotice(`已导出 ${res.filename}`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出 .kltool 工具包失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleDelete = async (tool: ToolRegistryRecord) => {
    setBusyMeta(true);
    setError("");
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_delete",
        args: { id: tool.id },
      });
      setConfirmDelete(false);
      await loadTools();
      onToolsChanged?.();
      showNotice(`已删除「${tool.title}」`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "删除微工具失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleImportKltool = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    try {
      const rawJson = await file.text();
      const saved = await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
        method: "tool_import_kltool",
        args: { rawJson },
      });
      await loadTools();
      onToolsChanged?.();
      selectTool(saved.id);
      showNotice(`已导入微工具「${saved.title}」`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导入 .kltool 工具包失败。");
    }
  };

  const handlePopOut = async (tool: ToolRegistryRecord) => {
    setError("");
    try {
      const initialInput = handoffState?.toolId === tool.id ? handoffState.initialInput : undefined;
      await openPinnedToolWindow({ toolId: tool.id, title: tool.title, initialInput });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "打开独立工具窗口失败。");
    }
  };

  const handleSchemaRun = async (args: Record<string, unknown>) => {
    if (!selectedTool || schemaRunning) return;
    setSchemaRunning(true);
    setSchemaError(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: selectedTool.id,
          input: args,
          actor: "human",
        },
      });
      setSchemaResult({
        output: res.output,
        artifacts: res.artifacts,
        ...(res.a2ui ? { a2ui: res.a2ui } : {}),
        ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
        durationMs: res.durationMs,
      });
      void loadTools();
      onToolsChanged?.();
    } catch (failure) {
      setSchemaError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "运行微工具失败。");
    } finally {
      setSchemaRunning(false);
    }
  };

  const handleOpenToolFromA2UI = useCallback((nextToolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => {
    const target = tools.find((t) => t.id === nextToolId);
    if (pinned || !target) {
      void openPinnedToolWindow({ toolId: nextToolId, title: target?.title, initialInput }).catch(() => {});
      return;
    }
    selectTool(target.id, initialInput);
  }, [selectTool, tools]);

  const activeInitialInput = selectedTool && handoffState?.toolId === selectedTool.id
    ? handoffState.initialInput
    : undefined;
  const activeHostKey = selectedTool
    ? `${selectedTool.id}:${handoffState?.toolId === selectedTool.id ? handoffState.nonce : 0}`
    : "none";
  const supportsA2UI = selectedTool ? toolSupportsA2UIPanel(selectedTool) : false;

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="工具"
        actions={(
          <div className="pp-header-action-group">
            <input
              ref={importRef}
              type="file"
              accept=".kltool,.kltool.json,.json"
              className="tools-ws-hidden-file"
              onChange={(e) => { void handleImportKltool(e); }}
            />
            <Button variant="text" size="small" onClick={() => importRef.current?.click()}>
              导入 .kltool
            </Button>
            <Button variant="glass" size="small" onClick={() => setCreateOpen(true)}>
              + 新建微工具
            </Button>
          </div>
        )}
      />

      <div className="tools-ws-layout">
        <aside className="tools-ws-rail" aria-label="微工具列表">
          <div className="tools-ws-rail-search">
            <input
              type="search"
              className="tools-ws-search-input"
              value={query}
              placeholder="搜索工具或关键词…"
              aria-label="搜索微工具"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <nav className="tools-ws-rail-scroll">
            {loading && tools.length === 0 ? (
              <div className="tools-ws-rail-empty">正在读取工具…</div>
            ) : filteredTools.length === 0 ? (
              <div className="tools-ws-rail-empty">未找到匹配工具</div>
            ) : (
              <>
                {builtinTools.length > 0 && (
                  <div className="tools-ws-group">
                    <div className="tools-ws-group-title">
                      <span>官方内置</span>
                      <span>{builtinTools.length}</span>
                    </div>
                    {builtinTools.map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        className="tools-ws-nav-item"
                        aria-current={selectedTool?.id === tool.id ? "page" : undefined}
                        data-disabled={!tool.enabled || undefined}
                        onClick={() => selectTool(tool.id)}
                      >
                        <span className="tools-ws-nav-glyph">
                          <ToolGlyph tool={tool} />
                        </span>
                        <span className="tools-ws-nav-text">{tool.title}</span>
                        {!tool.enabled && <span className="tools-ws-nav-off">已停用</span>}
                      </button>
                    ))}
                  </div>
                )}

                <div className="tools-ws-group">
                  <div className="tools-ws-group-title">
                    <span>我的微工具</span>
                    <span>{customTools.length}</span>
                  </div>
                  {customTools.map((tool) => (
                    <button
                      key={tool.id}
                      type="button"
                      className="tools-ws-nav-item"
                      aria-current={selectedTool?.id === tool.id ? "page" : undefined}
                      data-disabled={!tool.enabled || undefined}
                      onClick={() => selectTool(tool.id)}
                    >
                      <span className="tools-ws-nav-glyph">
                        <ToolGlyph tool={tool} />
                      </span>
                      <span className="tools-ws-nav-text">{tool.title}</span>
                      {!tool.enabled && <span className="tools-ws-nav-off">已停用</span>}
                    </button>
                  ))}
                  {!query.trim() && (
                    <button
                      type="button"
                      className="tools-ws-rail-cta"
                      onClick={() => setCreateOpen(true)}
                    >
                      + 一句话创建 0-Token 小工具
                    </button>
                  )}
                </div>
              </>
            )}
          </nav>
        </aside>

        <section className="tools-ws-stage" aria-label={selectedTool?.title || "工具舞台"}>
          {selectedTool ? (
            <>
              <header className="tools-ws-stage-head">
                <div className="tools-ws-stage-lead">
                  <span className="tools-ws-stage-glyph">
                    <ToolGlyph tool={selectedTool} size={16} />
                  </span>
                  <div className="tools-ws-stage-meta">
                    <div className="tools-ws-stage-title-row">
                      <h2 className="tools-ws-stage-title">{selectedTool.title}</h2>
                      <span className="tools-ws-pill">
                        {supportsA2UI ? "0 Token · A2UI" : "0 Token · 表单"}
                      </span>
                    </div>
                    {selectedTool.description && (
                      <p className="tools-ws-stage-desc" title={selectedTool.description}>
                        {selectedTool.description}
                      </p>
                    )}
                  </div>
                </div>

                <div className="tools-ws-stage-controls">
                  <label className="tools-ws-toggle-inline" title="允许在闪派输入关键词直达">
                    <span>闪派</span>
                    <Switch
                      checked={selectedTool.showInLauncher}
                      disabled={busyMeta || !selectedTool.enabled}
                      aria-label={`在闪派中展示 ${selectedTool.title}`}
                      onChange={(e) => { void handleToggleLauncher(selectedTool, e.target.checked); }}
                    />
                  </label>
                  <label className="tools-ws-toggle-inline" title="启停当前微工具">
                    <span>启用</span>
                    <Switch
                      checked={selectedTool.enabled}
                      disabled={busyMeta}
                      aria-label={`启停 ${selectedTool.title}`}
                      onChange={(e) => { void handleToggleEnabled(selectedTool, e.target.checked); }}
                    />
                  </label>

                  {selectedTool.sourceKind !== "builtin" && (
                    <>
                      <span className="tools-ws-sep" aria-hidden="true" />
                      <Button
                        variant="text"
                        size="small"
                        disabled={busyMeta}
                        onClick={() => { void handleExportKltool(selectedTool); }}
                      >
                        导出
                      </Button>
                      {confirmDelete ? (
                        <>
                          <Button
                            variant="text"
                            size="small"
                            disabled={busyMeta}
                            onClick={() => { void handleDelete(selectedTool); }}
                          >
                            确认删除
                          </Button>
                          <Button
                            variant="text"
                            size="small"
                            onClick={() => setConfirmDelete(false)}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="text"
                          size="small"
                          disabled={busyMeta}
                          onClick={() => setConfirmDelete(true)}
                        >
                          删除
                        </Button>
                      )}
                    </>
                  )}

                  {supportsA2UI && selectedTool.enabled && (
                    <>
                      <span className="tools-ws-sep" aria-hidden="true" />
                      <Button
                        variant="glass"
                        size="small"
                        title="弹出置顶独立小窗"
                        onClick={() => { void handlePopOut(selectedTool); }}
                      >
                        独立窗 ↗
                      </Button>
                    </>
                  )}
                </div>
              </header>

              {notice && <div className="tools-ws-banner" data-tone="ok" role="status">{notice}</div>}
              {error && <div className="tools-ws-banner" data-tone="error" role="alert">{error}</div>}

              <div className="tools-ws-stage-body">
                {!selectedTool.enabled ? (
                  <div className="tools-ws-empty-stage">
                    <div className="tools-ws-empty-title">「{selectedTool.title}」已停用</div>
                    <div className="tools-ws-empty-desc">
                      停用后不会出现在闪派和随境推荐中，也不会被伙伴调用。
                    </div>
                    <Button
                      variant="filled"
                      size="small"
                      disabled={busyMeta}
                      onClick={() => { void handleToggleEnabled(selectedTool, true); }}
                    >
                      重新启用
                    </Button>
                  </div>
                ) : supportsA2UI ? (
                  <div className="tools-ws-a2ui-frame">
                    <ToolPanelHost
                      key={activeHostKey}
                      toolId={selectedTool.id}
                      title={selectedTool.title}
                      initialInput={activeInitialInput}
                      onOpenTool={handleOpenToolFromA2UI}
                      onUsageChanged={() => {
                        void loadTools();
                        onToolsChanged?.();
                      }}
                    />
                  </div>
                ) : (
                  <div className="tools-ws-schema-scroll">
                    <div className="tools-ws-schema-inner">
                      <ToolSchemaForm
                        schema={selectedTool.inputSchema}
                        submitLabel="立即运行（0 Token）"
                        running={schemaRunning}
                        disabled={!selectedTool.enabled}
                        result={schemaResult}
                        error={schemaError}
                        onRun={handleSchemaRun}
                        onOpenLink={onOpenLink}
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="tools-ws-empty-stage">
              <div className="tools-ws-empty-title">还没有可用的微工具</div>
              <div className="tools-ws-empty-desc">
                用一句话描述重复性的格式化、统计或转换逻辑，一次生成、永久 0-Token 本地运行。
              </div>
              <Button variant="filled" size="small" onClick={() => setCreateOpen(true)}>
                + 新建微工具
              </Button>
            </div>
          )}
        </section>
      </div>

      <VibeMicroToolCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onPublished={(saved) => {
          setCreateOpen(false);
          void loadTools();
          onToolsChanged?.();
          selectTool(saved.id);
          showNotice(`已创建「${saved.title}」`);
        }}
      />
    </div>
  );
}
