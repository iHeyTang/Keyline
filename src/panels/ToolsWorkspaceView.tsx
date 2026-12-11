import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import type { ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import { Button } from "../../packages/ui/index.js";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { DeskHeader } from "./DeskHeader";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";
import "./tools-workspace.css";

const SELECTED_TOOL_STORAGE_KEY = "keyline.tools.selectedId.v1";
const PINNED_TOOLS_STORAGE_KEY = "keyline.tools.pinnedIds.v1";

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

function readPinnedToolIds(): string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_TOOLS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
}

function writePinnedToolIds(ids: string[]) {
  try {
    window.localStorage.setItem(PINNED_TOOLS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage quota errors
  }
}

function PinGlyph({ filled }: { filled: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.8 2.6 13.4 6.2l-1.4 1.4-.9-.2-2.2 2.2.2 1.8-1 1-2.5-2.5-2.7 2.7-.6-.6 2.7-2.7-2.5-2.5 1-1 1.8.2 2.2-2.2-.2-.9 1.4-1.4Z" />
    </svg>
  );
}

function ToolGlyph({ tool }: { tool: ToolRegistryRecord }) {
  const builtin = findBuiltinTool(tool.id);
  if (builtin?.icon === "clipboard") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
        <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
        <path d="M5.8 7h4.4M5.8 10h3" />
      </svg>
    );
  }
  if (builtin?.icon === "json") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
        <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
      </svg>
    );
  }
  if (builtin?.icon === "qr") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
        <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
      </svg>
    );
  }
  if (builtin?.icon === "diff") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
        <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
  onCreateMicroTool,
  onToolsChanged,
  onOpenLink,
}: {
  tools?: ToolRegistryRecord[];
  launchRequest?: ToolsWorkspaceLaunchRequest | null;
  onCreateMicroTool: () => void;
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
}) {
  const [localTools, setLocalTools] = useState<ToolRegistryRecord[]>(() => externalTools ?? []);
  const [loading, setLoading] = useState(!externalTools || externalTools.length === 0);
  const [query, setQuery] = useState("");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedToolIds());
  const [selectedId, setSelectedId] = useState<string>(() => launchRequest?.toolId || readStoredToolId());
  const [handoffState, setHandoffState] = useState<{
    toolId: string;
    initialInput?: Record<string, unknown>;
    nonce: number;
  } | null>(() => (launchRequest ? { ...launchRequest } : null));
  const [menuOpen, setMenuOpen] = useState(false);
  const [busyMeta, setBusyMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [schemaRunning, setSchemaRunning] = useState(false);
  const [schemaResult, setSchemaResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const tools = localTools;

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter((tool) => {
      const builtinKeywords = (findBuiltinTool(tool.id)?.keywords ?? []).join(" ");
      return `${tool.title} ${tool.slug} ${tool.description} ${tool.id} ${builtinKeywords}`.toLowerCase().includes(q);
    });
  }, [query, tools]);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  const togglePin = useCallback((toolId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(toolId)
        ? prev.filter((id) => id !== toolId)
        : [toolId, ...prev];
      writePinnedToolIds(next);
      return next;
    });
  }, []);

  const pinnedEnabledTools = useMemo(() => {
    const byId = new Map(filteredTools.filter((t) => t.enabled).map((t) => [t.id, t]));
    return pinnedIds
      .map((id) => byId.get(id))
      .filter((tool): tool is ToolRegistryRecord => Boolean(tool));
  }, [filteredTools, pinnedIds]);

  const otherEnabledTools = useMemo(
    () => filteredTools.filter((t) => t.enabled && !pinnedSet.has(t.id)),
    [filteredTools, pinnedSet],
  );

  const disabledTools = useMemo(
    () => filteredTools.filter((t) => !t.enabled),
    [filteredTools],
  );

  const selectedTool = useMemo(() => {
    if (tools.length === 0) return null;
    const direct = tools.find((t) => t.id === selectedId);
    if (direct) return direct;
    const firstPinned = pinnedIds
      .map((id) => tools.find((t) => t.id === id && t.enabled))
      .find((t): t is ToolRegistryRecord => Boolean(t));
    return firstPinned ?? tools.find((t) => t.enabled) ?? tools[0] ?? null;
  }, [pinnedIds, selectedId, tools]);

  useEffect(() => {
    if (selectedTool && selectedTool.id !== selectedId) {
      setSelectedId(selectedTool.id);
      writeStoredToolId(selectedTool.id);
    }
  }, [selectedId, selectedTool]);

  useEffect(() => {
    setMenuOpen(false);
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
      setMenuOpen(false);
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
      setMenuOpen(false);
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
      setMenuOpen(false);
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
      showNotice(`已导入「${saved.title}」`);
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
      <input
        ref={importRef}
        type="file"
        accept=".kltool,.kltool.json,.json"
        className="tools-ws-hidden-file"
        onChange={(e) => { void handleImportKltool(e); }}
      />

      <DeskHeader
        title={selectedTool ? selectedTool.title : "工具"}
        actions={(
          <div className="pp-header-action-group">
            {selectedTool && supportsA2UI && selectedTool.enabled && (
              <Button
                variant="text"
                size="small"
                title="弹出置顶独立小窗"
                onClick={() => { void handlePopOut(selectedTool); }}
              >
                独立窗 ↗
              </Button>
            )}
            <Button variant="glass" size="small" onClick={onCreateMicroTool}>
              + 新建微工具
            </Button>
            <div className="pp-header-more" ref={menuWrapRef}>
              <button
                type="button"
                className="pp-topbar-icon-btn"
                data-active={menuOpen || undefined}
                aria-label="更多工具操作"
                aria-expanded={menuOpen}
                onClick={() => {
                  setMenuOpen((open) => !open);
                  setConfirmDelete(false);
                }}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3.5" cy="8" r="1.2" />
                  <circle cx="8" cy="8" r="1.2" />
                  <circle cx="12.5" cy="8" r="1.2" />
                </svg>
              </button>

              {menuOpen && (
                <div className="tools-ws-menu" role="menu">
                  {selectedTool && (
                    <>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={pinnedSet.has(selectedTool.id)}
                        className="tools-ws-menu-item"
                        disabled={busyMeta || !selectedTool.enabled}
                        onClick={() => {
                          togglePin(selectedTool.id);
                          setMenuOpen(false);
                        }}
                      >
                        <span>置顶到顶部</span>
                        <span className="tools-ws-menu-check">{pinnedSet.has(selectedTool.id) ? "✓" : ""}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={selectedTool.showInLauncher}
                        className="tools-ws-menu-item"
                        disabled={busyMeta || !selectedTool.enabled}
                        onClick={() => { void handleToggleLauncher(selectedTool, !selectedTool.showInLauncher); }}
                      >
                        <span>在闪派中显示</span>
                        <span className="tools-ws-menu-check">{selectedTool.showInLauncher ? "✓" : ""}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="tools-ws-menu-item"
                        disabled={busyMeta}
                        onClick={() => { void handleToggleEnabled(selectedTool, !selectedTool.enabled); }}
                      >
                        <span>{selectedTool.enabled ? "停用工具" : "启用工具"}</span>
                      </button>

                      {selectedTool.sourceKind !== "builtin" && (
                        <>
                          <div className="tools-ws-menu-sep" role="separator" />
                          <button
                            type="button"
                            role="menuitem"
                            className="tools-ws-menu-item"
                            disabled={busyMeta}
                            onClick={() => { void handleExportKltool(selectedTool); }}
                          >
                            <span>导出 .kltool</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="tools-ws-menu-item"
                            data-destructive="true"
                            disabled={busyMeta}
                            onClick={() => {
                              if (confirmDelete) {
                                void handleDelete(selectedTool);
                              } else {
                                setConfirmDelete(true);
                              }
                            }}
                          >
                            <span>{confirmDelete ? "再次点击确认删除" : "删除工具"}</span>
                          </button>
                        </>
                      )}
                      <div className="tools-ws-menu-sep" role="separator" />
                    </>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="tools-ws-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      importRef.current?.click();
                    }}
                  >
                    <span>导入 .kltool…</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      />

      <div className="tools-ws-layout">
        <aside className="tools-ws-rail" aria-label="微工具列表">
          {tools.length > 6 && (
            <div className="tools-ws-rail-search">
              <input
                type="search"
                className="tools-ws-search-input"
                value={query}
                placeholder="搜索工具…"
                aria-label="搜索微工具"
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          <nav className="tools-ws-rail-scroll">
            {loading && tools.length === 0 ? (
              <div className="tools-ws-rail-muted">正在读取…</div>
            ) : filteredTools.length === 0 ? (
              <div className="tools-ws-rail-muted">
                {query.trim() ? "未找到匹配工具" : "暂无工具"}
              </div>
            ) : (
              <>
                {(pinnedEnabledTools.length > 0 || otherEnabledTools.length > 0) && (
                  <div className="tools-ws-group">
                    {pinnedEnabledTools.map((tool) => {
                      const active = selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                          data-pinned="true"
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                          <button
                            type="button"
                            className="tools-ws-pin-btn"
                            aria-label="取消置顶"
                            aria-pressed="true"
                            title="取消置顶"
                            onClick={() => togglePin(tool.id)}
                          >
                            <PinGlyph filled />
                          </button>
                        </div>
                      );
                    })}

                    {pinnedEnabledTools.length > 0 && otherEnabledTools.length > 0 && (
                      <div className="tools-ws-rail-sep" role="separator" />
                    )}

                    {otherEnabledTools.map((tool) => {
                      const active = selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                          <button
                            type="button"
                            className="tools-ws-pin-btn"
                            aria-label="置顶"
                            aria-pressed="false"
                            title="置顶"
                            onClick={() => togglePin(tool.id)}
                          >
                            <PinGlyph filled={false} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {disabledTools.length > 0 && (
                  <div className="tools-ws-group">
                    <div className="tools-ws-group-title">
                      <span>已停用</span>
                    </div>
                    {disabledTools.map((tool) => {
                      const active = selectedTool?.id === tool.id;
                      return (
                        <div
                          key={tool.id}
                          className="tools-ws-nav-row"
                          data-selected={active || undefined}
                          data-disabled="true"
                        >
                          <button
                            type="button"
                            className="tools-ws-nav-item"
                            aria-current={active ? "page" : undefined}
                            onClick={() => selectTool(tool.id)}
                          >
                            <span className="tools-ws-nav-icon">
                              <ToolGlyph tool={tool} />
                            </span>
                            <span className="tools-ws-nav-text">{tool.title}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </nav>
        </aside>

        <section className="tools-ws-stage" aria-label={selectedTool?.title || "工具舞台"}>
          {selectedTool ? (
            <>
              {notice && <div className="tools-ws-banner" data-tone="ok" role="status">{notice}</div>}
              {error && <div className="tools-ws-banner" data-tone="error" role="alert">{error}</div>}

              <div className="tools-ws-stage-body">
                {!selectedTool.enabled ? (
                  <div className="tools-ws-empty-stage">
                    <div className="tools-ws-empty-title">「{selectedTool.title}」已停用</div>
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
                        submitLabel="运行"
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
              <div className="tools-ws-empty-title">暂无微工具</div>
              <Button variant="filled" size="small" onClick={onCreateMicroTool}>
                + 新建微工具
              </Button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
