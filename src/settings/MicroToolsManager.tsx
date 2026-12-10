import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { Button, SegmentedCapsule, Switch } from "../../packages/ui/index.js";
import { MicroToolRunnerModal, VibeMicroToolCreateModal } from "../panels/MicroToolModals";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { SettingsHeading } from "./controls";
import "./micro-tools-manager.css";

type FilterKind = "all" | "builtin" | "custom";

function ToolGlyph({ tool }: { tool: ToolRegistryRecord }) {
  const builtin = findBuiltinTool(tool.id);
  if (builtin?.icon === "clipboard") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
        <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
        <path d="M5.8 7h4.4M5.8 10h3" />
      </svg>
    );
  }
  if (builtin?.icon === "json") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
        <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
      </svg>
    );
  }
  if (builtin?.icon === "qr") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
        <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
        <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
      </svg>
    );
  }
  if (builtin?.icon === "diff") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
        <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
    </svg>
  );
}

export function MicroToolsManager({
  onToolsChanged,
  onOpenLink,
}: {
  onToolsChanged?: () => void;
  onOpenLink?: (url: string) => void;
}) {
  const [tools, setTools] = useState<ToolRegistryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [activeTool, setActiveTool] = useState<ToolRegistryRecord | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  const loadTools = useCallback(async () => {
    setError("");
    try {
      const list = await invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
        method: "tools_list",
        args: {},
      });
      setTools(Array.isArray(list) ? list : []);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法读取微工具列表。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  const builtinCount = useMemo(() => tools.filter((t) => t.sourceKind === "builtin").length, [tools]);
  const customCount = useMemo(() => tools.filter((t) => t.sourceKind !== "builtin").length, [tools]);
  const filteredTools = useMemo(() => {
    if (filter === "builtin") return tools.filter((t) => t.sourceKind === "builtin");
    if (filter === "custom") return tools.filter((t) => t.sourceKind !== "builtin");
    return tools;
  }, [filter, tools]);

  const notify = (text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((prev) => (prev === text ? "" : prev)), 2600);
  };

  const handleToggleEnabled = async (tool: ToolRegistryRecord, enabled: boolean) => {
    setBusyId(tool.id);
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
      setBusyId(null);
    }
  };

  const handleToggleLauncher = async (tool: ToolRegistryRecord, showInLauncher: boolean) => {
    setBusyId(tool.id);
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
      setBusyId(null);
    }
  };

  const handleImportKltool = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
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
      notify(`已导入微工具「${saved.title}」`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导入 .kltool 文件失败。");
    }
  };

  const handlePopOut = async (tool: ToolRegistryRecord) => {
    try {
      await openPinnedToolWindow({ toolId: tool.id, title: tool.title });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法打开独立工具窗口。");
    }
  };

  return (
    <section className="settings-page micro-tools-page" aria-labelledby="micro-tools-heading">
      <SettingsHeading
        id="micro-tools-heading"
        title="微工具"
        description="统一管理 0-Token 本地微工具与 A2UI 交互面板：可从闪派、⌘K、产物预览及智能体能力直接调用，样式与 Keyline 保持完全一致。"
      />

      <div className="micro-tools-bar">
        <SegmentedCapsule aria-label="微工具分类">
          <Button variant="capsule" size="small" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            全部（{tools.length}）
          </Button>
          <Button variant="capsule" size="small" aria-pressed={filter === "builtin"} onClick={() => setFilter("builtin")}>
            官方内置（{builtinCount}）
          </Button>
          <Button variant="capsule" size="small" aria-pressed={filter === "custom"} onClick={() => setFilter("custom")}>
            伙伴与自定义（{customCount}）
          </Button>
        </SegmentedCapsule>

        <div className="micro-tools-bar-actions">
          <input
            ref={importRef}
            type="file"
            accept=".json,.kltool"
            style={{ display: "none" }}
            onChange={(e) => { void handleImportKltool(e); }}
          />
          <Button variant="glass" size="small" onClick={() => importRef.current?.click()}>
            导入 .kltool
          </Button>
          <Button variant="filled" size="small" onClick={() => setCreateOpen(true)}>
            新建微工具
          </Button>
        </div>
      </div>

      {notice && <p className="settings-saved" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

      {loading ? (
        <p className="settings-note" role="status">正在读取微工具…</p>
      ) : filteredTools.length === 0 ? (
        <div className="micro-tools-list">
          <div className="micro-tools-empty">
            <div>{filter === "custom" ? "还没有自建或导入的微工具" : "暂无可用微工具"}</div>
            <Button variant="capsule" size="small" onClick={() => setCreateOpen(true)}>
              一句话沉淀一个 0-Token 小工具
            </Button>
          </div>
        </div>
      ) : (
        <div className="micro-tools-list">
          {filteredTools.map((tool) => {
            const isBuiltin = tool.sourceKind === "builtin";
            const supportsA2UI = toolSupportsA2UIPanel(tool);
            const isBusy = busyId === tool.id;
            return (
              <div key={tool.id} className="micro-tools-row" data-disabled={!tool.enabled || undefined}>
                <div className="micro-tools-lead">
                  <span className="micro-tools-glyph" data-builtin={isBuiltin || undefined} aria-hidden="true">
                    <ToolGlyph tool={tool} />
                  </span>
                  <div className="micro-tools-copy">
                    <div className="micro-tools-title-line">
                      <span className="micro-tools-title">{tool.title}</span>
                      <span className="a2ui-badge" data-tone={isBuiltin ? "accent" : "neutral"}>
                        {isBuiltin ? "官方内置" : tool.sourceKind === "agent_authored" ? "伙伴自产" : "社区包"}
                      </span>
                      {supportsA2UI && (
                        <span className="a2ui-badge" data-tone="ok">A2UI 面板</span>
                      )}
                    </div>
                    <div className="micro-tools-desc">{tool.description || tool.slug}</div>
                    <div className="micro-tools-meta">
                      <span>{tool.id}</span>
                      <span>·</span>
                      <span>手动 {tool.humanRunCount} 次</span>
                      {tool.agentRunCount > 0 && (
                        <>
                          <span>·</span>
                          <span>伙伴调用 {tool.agentRunCount} 次</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="micro-tools-trail">
                  <Button
                    variant="capsule"
                    size="small"
                    disabled={!tool.enabled}
                    onClick={() => setActiveTool(tool)}
                  >
                    打开
                  </Button>
                  {supportsA2UI && (
                    <Button
                      variant="glass"
                      size="small"
                      disabled={!tool.enabled}
                      title="以置顶独立小窗打开"
                      onClick={() => { void handlePopOut(tool); }}
                    >
                      独立窗 ↗
                    </Button>
                  )}
                  <label className="micro-tools-switch-col" title="在闪派中搜关键词快速直达">
                    <span>闪派</span>
                    <Switch
                      checked={tool.showInLauncher}
                      disabled={isBusy || !tool.enabled}
                      aria-label={`在闪派中展示 ${tool.title}`}
                      onChange={(e) => { void handleToggleLauncher(tool, e.target.checked); }}
                    />
                  </label>
                  <Switch
                    checked={tool.enabled}
                    disabled={isBusy}
                    aria-label={`启停 ${tool.title}`}
                    onChange={(e) => { void handleToggleEnabled(tool, e.target.checked); }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <VibeMicroToolCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onPublished={(saved) => {
          setCreateOpen(false);
          void loadTools();
          onToolsChanged?.();
          setActiveTool(saved);
        }}
      />

      <MicroToolRunnerModal
        tool={activeTool}
        onClose={() => setActiveTool(null)}
        onChanged={() => {
          void loadTools();
          onToolsChanged?.();
        }}
        onOpenTool={(nextToolId, initialInput) => {
          const found = tools.find((t) => t.id === nextToolId);
          if (found) {
            setActiveTool({ ...found });
            void openPinnedToolWindow({ toolId: nextToolId, title: found.title, initialInput });
          } else {
            void openPinnedToolWindow({ toolId: nextToolId, initialInput });
          }
        }}
        onOpenLink={onOpenLink}
      />
    </section>
  );
}
