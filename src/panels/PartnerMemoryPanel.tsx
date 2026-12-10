import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, Memory, MemoryKind } from "../../packages/agent/protocol.ts";

const MEMORY_KIND_LABELS: Record<MemoryKind, string> = {
  preference: "偏好",
  fact: "事实",
  rule: "规则",
  constraint: "约束",
  goal: "目标",
  situation: "情境",
};

type ScopeFilter = "all" | "partner" | "global" | "other";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function classifyScope(scope: string, agentId?: string): Exclude<ScopeFilter, "all"> {
  if (scope === "global") return "global";
  if (agentId && scope === `agent:${agentId}`) return "partner";
  return "other";
}

function scopeDisplayLabel(scope: string, agentId?: string, agentName?: string): string {
  if (scope === "global") return "全局共享";
  if (agentId && scope === `agent:${agentId}`) return `${agentName || "当前伙伴"}专属`;
  if (scope.startsWith("agent:")) return `伙伴 · ${scope.slice(6)}`;
  if (scope.startsWith("channel:")) return "对话约定";
  if (scope.startsWith("project:")) return `项目 · ${scope.slice(8)}`;
  return scope;
}

function formatMemoryTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (sameDay) return `今天 ${hh}:${mm}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

function autoMemoryKey(value: string): string {
  const clean = value
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, "")
    .slice(0, 18);
  const suffix = Math.random().toString(36).slice(2, 6);
  return clean ? `note_${clean}_${suffix}` : `note_${Date.now().toString(36)}`;
}

export function PartnerMemoryPanel({
  agent,
  compact = false,
  sidebar = false,
  refreshKey = 0,
}: {
  agent?: Pick<AgentProfile, "id" | "name" | "memoryMode"> | null;
  compact?: boolean;
  sidebar?: boolean;
  refreshKey?: number;
}) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ScopeFilter>("all");

  const [adding, setAdding] = useState(false);
  const [newScope, setNewScope] = useState<"partner" | "global">("partner");
  const [newKind, setNewKind] = useState<MemoryKind>("preference");
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [savingNew, setSavingNew] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const list = await workspaceRpc<Memory[]>("memory_list");
      setMemories(Array.isArray(list) ? list : []);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "读取长期记忆失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories, agent?.id, refreshKey]);

  // Filter to memories relevant to this partner (its own + global if readable, plus other scopes on demand)
  const scopedMemories = useMemo(() => {
    const q = query.trim().toLowerCase();
    return memories
      .filter((m) => {
        const cls = classifyScope(m.scope, agent?.id);
        if (filter !== "all" && cls !== filter) return false;
        // When scoped to a specific partner and filter === "all", prioritize this partner + global + channel/project
        if (filter === "all" && agent?.id && m.scope.startsWith("agent:") && m.scope !== `agent:${agent.id}`) {
          return false;
        }
        if (!q) return true;
        return (
          m.key.toLowerCase().includes(q)
          || m.value.toLowerCase().includes(q)
          || m.scope.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [agent?.id, filter, memories, query]);

  const counts = useMemo(() => {
    let partner = 0;
    let global = 0;
    let other = 0;
    for (const m of memories) {
      const cls = classifyScope(m.scope, agent?.id);
      if (cls === "partner") partner += 1;
      else if (cls === "global") global += 1;
      else if (!m.scope.startsWith("agent:")) other += 1;
    }
    return { all: partner + global + other, partner, global, other };
  }, [agent?.id, memories]);

  const handleCreate = async () => {
    const value = newValue.trim();
    if (!value || savingNew) return;
    setSavingNew(true);
    setError("");
    try {
      const targetScope = newScope === "partner" && agent?.id ? `agent:${agent.id}` : "global";
      const key = newKey.trim() || autoMemoryKey(value);
      await workspaceRpc("memory_update", { scope: targetScope, key, value, kind: newKind });
      setNewKey("");
      setNewValue("");
      setAdding(false);
      await loadMemories();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存记忆失败。");
    } finally {
      setSavingNew(false);
    }
  };

  const handleSaveEdit = async (memory: Memory) => {
    const value = editingValue.trim();
    if (!value || savingEdit) return;
    setSavingEdit(true);
    setError("");
    try {
      await workspaceRpc("memory_update", { scope: memory.scope, key: memory.key, value });
      setEditingId(null);
      setEditingValue("");
      await loadMemories();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新记忆失败。");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleForget = async (memory: Memory) => {
    setError("");
    try {
      await workspaceRpc("memory_delete", { scope: memory.scope, key: memory.key });
      setMemories((prev) => prev.filter((item) => !(item.scope === memory.scope && item.key === memory.key)));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "遗忘记忆失败。");
    }
  };

  return (
    <div
      className="pp-memory-panel"
      data-compact={compact || undefined}
      data-sidebar={sidebar || undefined}
    >
      <div className="pp-memory-toolbar">
        <div className="pp-memory-filters" role="tablist" aria-label="按记忆范围筛选">
          {([
            ["all", "全部", counts.all],
            ...(agent?.id ? [["partner", "伙伴专属", counts.partner] as const] : []),
            ["global", "全局共享", counts.global],
            ...(counts.other > 0 ? [["other", "其他约定", counts.other] as const] : []),
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className="pp-memory-filter-pill"
              onClick={() => setFilter(key)}
            >
              <span>{label}</span>
              {count > 0 && <span className="pp-memory-filter-count">{count}</span>}
            </button>
          ))}
        </div>

        <div className="pp-memory-toolbar-right">
          <input
            type="text"
            className="pp-memory-search"
            value={query}
            placeholder="搜索记忆…"
            aria-label="搜索记忆"
            onChange={(e) => setQuery(e.target.value)}
          />
          <Tooltip content={adding ? "取消" : "新增记忆"} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-memory-add-icon-btn"
              data-active={adding || undefined}
              aria-label={adding ? "取消新增记忆" : "新增记忆"}
              aria-expanded={adding}
              onClick={() => {
                setAdding((v) => !v);
                setNewScope(agent?.id ? "partner" : "global");
              }}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M8 3.2v9.6M3.2 8h9.6" />
              </svg>
            </button>
          )} />
        </div>
      </div>

      {adding && (
        <div className="pp-memory-add-card">
          <div className="pp-memory-add-head">
            <div className="pp-set-pills" role="group" aria-label="记忆作用范围">
              {agent?.id && (
                <button
                  type="button"
                  className="pp-set-pill"
                  aria-pressed={newScope === "partner"}
                  onClick={() => setNewScope("partner")}
                >
                  仅「{agent.name}」记住
                </button>
              )}
              <button
                type="button"
                className="pp-set-pill"
                aria-pressed={newScope === "global"}
                onClick={() => setNewScope("global")}
              >
                所有伙伴共享（全局）
              </button>
            </div>
            <div className="pp-set-pills" role="group" aria-label="记忆类型">
              {(["preference", "rule", "fact", "constraint"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className="pp-set-pill"
                  aria-pressed={newKind === k}
                  onClick={() => setNewKind(k)}
                >
                  {MEMORY_KIND_LABELS[k]}
                </button>
              ))}
            </div>
            <input
              type="text"
              className="pp-memory-key-input"
              value={newKey}
              placeholder="简短标签（可选，自动生成）"
              maxLength={48}
              onChange={(e) => setNewKey(e.target.value)}
            />
          </div>
          <textarea
            className="keyline-input pp-memory-textarea"
            rows={2}
            value={newValue}
            autoFocus
            placeholder="例如：代码审查结果统一用中文、按 P0/P1/P2 分级，绝不自动合入代码"
            onChange={(e) => setNewValue(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleCreate();
              }
            }}
          />
          <div className="pp-memory-add-actions">
            <span className="pp-memory-hint">记住后会在后续对话与任务中自动生效 · 已存 {memories.length} / 1024</span>
            <Button
              variant="filled"
              size="small"
              disabled={!newValue.trim() || savingNew}
              onClick={() => { void handleCreate(); }}
            >
              {savingNew ? "保存中…" : "记住"}
            </Button>
          </div>
        </div>
      )}

      {error && <p className="pp-field-error" role="alert">{error}</p>}

      {loading ? (
        <div className="pp-memory-empty">读取中…</div>
      ) : scopedMemories.length === 0 ? (
        <div className="pp-memory-empty">
          {query.trim() ? "无匹配记忆" : "暂无记忆"}
        </div>
      ) : (
        <div className="pp-memory-list">
          {scopedMemories.map((memory) => {
            const id = `${memory.scope}::${memory.key}`;
            const isEditing = editingId === id;
            const cls = classifyScope(memory.scope, agent?.id);
            return (
              <div key={id} className="pp-memory-card">
                <div className="pp-memory-card-head">
                  <span className="pp-memory-scope-badge" data-scope={cls}>
                    {scopeDisplayLabel(memory.scope, agent?.id, agent?.name)}
                  </span>
                  {memory.kind && (
                    <span className="pp-memory-scope-badge" data-scope="other">
                      {MEMORY_KIND_LABELS[memory.kind] ?? memory.kind}
                    </span>
                  )}
                  <span className="pp-memory-key-label">{memory.key}</span>
                  {memory.validUntil != null && (
                    <span className="pp-memory-time" title={`有效期至 ${new Date(memory.validUntil).toLocaleString()}`}>
                      有效至 {formatMemoryTime(memory.validUntil)}
                    </span>
                  )}
                  <span className="pp-memory-time">{formatMemoryTime(memory.updatedAt)}</span>
                </div>

                {isEditing ? (
                  <div className="pp-memory-edit-wrap">
                    <textarea
                      className="keyline-input pp-memory-textarea"
                      rows={3}
                      value={editingValue}
                      autoFocus
                      onChange={(e) => setEditingValue(e.target.value)}
                    />
                    <div className="pp-memory-card-actions">
                      <Button
                        variant="text"
                        size="small"
                        disabled={savingEdit}
                        onClick={() => {
                          setEditingId(null);
                          setEditingValue("");
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={!editingValue.trim() || savingEdit}
                        onClick={() => { void handleSaveEdit(memory); }}
                      >
                        {savingEdit ? "保存中…" : "保存"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="pp-memory-value">{memory.value}</p>
                    {memory.quote && (
                      <p className="pp-memory-hint" style={{ margin: "2px 0 6px", fontSize: 11.5 }} title="记忆来源摘录">
                        来源：「{memory.quote.slice(0, 88)}{memory.quote.length > 88 ? "…" : ""}」
                      </p>
                    )}
                    <div className="pp-memory-card-actions">
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          setEditingId(id);
                          setEditingValue(memory.value);
                        }}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="pp-text-link"
                        data-destructive="true"
                        onClick={() => { void handleForget(memory); }}
                      >
                        忘掉
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
