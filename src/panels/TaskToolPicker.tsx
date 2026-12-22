import { useMemo, useState } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { ToolGlyph } from "./ToolGlyph";
import { filterTools } from "./tool-search";
import "./task-tool-picker.css";

function TaskToolIcon({ tool }: { tool: ToolRegistryRecord }) {
  return <span className="pp-task-tool-icon"><ToolGlyph tool={tool} /></span>;
}

export function TaskToolPicker({ tools, current, onBack, onSelect }: {
  tools: readonly ToolRegistryRecord[];
  current: ToolRegistryRecord | null;
  onBack: () => void;
  onSelect: (toolId: string) => void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const ime = useImeCompositionGuard();
  const matches = useMemo(() => filterTools(tools, query)
    .sort((a, b) => b.humanRunCount - a.humanRunCount), [tools, query]);

  if (!tools.length) {
    return (
      <div className="pp-ws-empty">
        <strong className="pp-ws-empty-title">{tr("暂无已启用的工具", "No enabled tools")}</strong>
        <span className="pp-ws-empty-desc">{tr("在「工具」中安装或启用工具后，就可以在这里使用。", "Install or enable a tool in Tools to use it here.")}</span>
      </div>
    );
  }
  return (
    <div className="pp-task-tool-picker">
      <div className="pp-task-tool-find">
        {current && (
          <button type="button" className="pp-ws-icon-btn" onClick={onBack}
            aria-label={tr("返回当前工具", "Back to current tool")} title={tr("返回当前工具", "Back to current tool")}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M13 8H3m5-5L3 8l5 5" />
            </svg>
          </button>
        )}
        <label className="pp-chat-search">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <circle cx="7.2" cy="7.2" r="4.6" />
            <path d="m10.7 10.7 2.8 2.8" />
          </svg>
          <input
            type="text"
            value={query}
            aria-label={tr("搜索工具", "Search tools")}
            placeholder={tr("搜索工具…", "Search tools…")}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            onKeyDown={(event) => {
              if (ime.shouldIgnoreKeyDown(event)) return;
              if (event.key === "Escape") {
                if (query) setQuery("");
                else if (current) onBack();
              } else if (event.key === "Enter" && matches.length === 1) {
                event.preventDefault();
                onSelect(matches[0].id);
              }
            }}
          />
          {query && (
            <button type="button" className="pp-chat-search-clear" aria-label={tr("清空搜索", "Clear search")} onClick={() => setQuery("")}>
              ×
            </button>
          )}
        </label>
      </div>
      <div className="pp-task-tool-matches">
        <div className="pp-task-tool-heading">
          {query.trim() ? tr("搜索结果", "Search results") : tr("常用工具", "Frequently used tools")}
        </div>
        {matches.map((tool) => {
          const selected = tool.id === current?.id;
          return (
            <button type="button" className="pp-task-tool-row" key={tool.id} aria-current={selected || undefined}
              title={tool.description || tool.title} onClick={() => onSelect(tool.id)}>
              <TaskToolIcon tool={tool} />
              <span className="pp-task-tool-summary">
                <b>{tool.title}</b>
                {tool.description && <small>{tool.description}</small>}
              </span>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={selected ? "M3 8l3 3L13 4" : "M6 3l5 5-5 5"} />
              </svg>
            </button>
          );
        })}
        {!matches.length && <div role="status" className="pp-task-tool-heading">{tr("未找到匹配的工具", "No matching tools found")}</div>}
      </div>
    </div>
  );
}

export function TaskToolBar({ tool, onChoose, onOpen }: {
  tool: ToolRegistryRecord;
  onChoose: () => void;
  onOpen?: () => void;
}) {
  const { tr } = useI18n();
  return (
    <div className="pp-task-tool-bar">
      <button type="button" className="pp-task-tool-switch" onClick={onChoose}
        title={tr("切换工具", "Switch tool")} aria-label={tr("切换工具，当前为 {name}", "Switch tool, current tool is {name}", { name: tool.title })}>
        <TaskToolIcon tool={tool} />
        <span>{tool.title}</span>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      {onOpen && (
        <button type="button" className="pp-task-tool-promote" onMouseDown={(e) => e.preventDefault()} onClick={onOpen}
          title={tr("在工具工作台打开，保留当前对话", "Open in the tool workspace and keep this conversation")}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 12l8-8M4 4h8v8" />
          </svg>
          <span>{tr("在工具工作台打开", "Open in tool workspace")}</span>
        </button>
      )}
    </div>
  );
}
