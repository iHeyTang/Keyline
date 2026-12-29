import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, Memory, MemoryKind } from "../../packages/agent/protocol.ts";
import { getIntlLocale, tr as trLive, useI18n } from "../shared/i18n";

function getMemoryKindLabel(kind: MemoryKind): string {
  switch (kind) {
    case "preference": return trLive("偏好", "Preference");
    case "fact": return trLive("事实", "Fact");
    case "rule": return trLive("规则", "Rule");
    case "constraint": return trLive("约束", "Constraint");
    case "goal": return trLive("目标", "Goal");
    case "situation": return trLive("情境", "Situation");
    default: return kind;
  }
}

export type MemoryScopeFilter = "all" | "partner" | "global" | "device" | "other";
type KindFilter = "all" | "preference" | "rule" | "fact" | "constraint" | "other";
type ScopeTab = "all" | "device";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function classifyKindFilter(memory: Memory): Exclude<KindFilter, "all"> {
  if (
    memory.kind === "preference"
    || memory.kind === "rule"
    || memory.kind === "fact"
    || memory.kind === "constraint"
  ) {
    return memory.kind;
  }
  return "other";
}

function isDeviceScope(scope: string): boolean {
  return scope.trim().toLowerCase().startsWith("device:");
}

function subtleScopeBadge(scope: string): { label: string; scopeTone: "device" | "other" } | null {
  if (isDeviceScope(scope)) {
    return {
      label: trLive("本机环境 · 仅本机不同步", "This device · Not synced"),
      scopeTone: "device",
    };
  }
  if (scope.startsWith("channel:")) {
    return { label: trLive("会话约定", "Chat note"), scopeTone: "other" };
  }
  if (scope.startsWith("project:")) {
    return { label: trLive("空间记忆", "Space memory"), scopeTone: "other" };
  }
  return null;
}

function formatMemoryTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (sameDay) return trLive("今天 {time}", "Today {time}", { time: `${hh}:${mm}` });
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
  initialFilter,
}: {
  agent?: Pick<AgentProfile, "id" | "name" | "memoryMode"> | null;
  compact?: boolean;
  sidebar?: boolean;
  refreshKey?: number;
  initialFilter?: MemoryScopeFilter;
}) {
  const { tr } = useI18n();
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [scopeTab, setScopeTab] = useState<ScopeTab>(() => (initialFilter === "device" ? "device" : "all"));
  const [kindFilter, setKindFilter] = useState<KindFilter>(() => (initialFilter === "other" ? "other" : "all"));

  useEffect(() => {
    if (initialFilter === "device") {
      setScopeTab("device");
      setKindFilter("all");
    } else if (initialFilter === "other") {
      setScopeTab("all");
      setKindFilter("other");
    } else if (initialFilter) {
      setScopeTab("all");
      setKindFilter("all");
    }
  }, [initialFilter, agent?.id]);

  const [adding, setAdding] = useState(false);
  const [newScope, setNewScope] = useState<"global" | "device">("global");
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
      setError(typeof failure === "string" ? failure : trLive("读取长期记忆失败。", "Failed to load long-term memory."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories, agent?.id, refreshKey]);

  // Unified long-term memory for the single workspace partner (excludes unrelated retired agent:* entries)
  const relevantMemories = useMemo(
    () => memories.filter((m) => (
      !agent?.id
      || !m.scope.startsWith("agent:")
      || m.scope === `agent:${agent.id}`
    )),
    [agent?.id, memories],
  );

  const filteredMemories = useMemo(() => {
    const q = query.trim().toLowerCase();
    return relevantMemories
      .filter((m) => {
        if (scopeTab === "device" && !isDeviceScope(m.scope)) return false;
        if (kindFilter !== "all" && classifyKindFilter(m) !== kindFilter) return false;
        if (!q) return true;
        return (
          m.key.toLowerCase().includes(q)
          || m.value.toLowerCase().includes(q)
          || (m.kind?.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [kindFilter, query, relevantMemories, scopeTab]);

  const counts = useMemo(() => {
    const out = { all: relevantMemories.length, device: 0, preference: 0, rule: 0, fact: 0, constraint: 0, other: 0 };
    for (const m of relevantMemories) {
      if (isDeviceScope(m.scope)) out.device += 1;
      out[classifyKindFilter(m)] += 1;
    }
    return out;
  }, [relevantMemories]);

  const handleCreate = async () => {
    const value = newValue.trim();
    if (!value || savingNew) return;
    setSavingNew(true);
    setError("");
    try {
      const key = newKey.trim() || autoMemoryKey(value);
      await workspaceRpc("memory_update", { scope: newScope, key, value, kind: newKind });
      setNewKey("");
      setNewValue("");
      setAdding(false);
      await loadMemories();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("保存记忆失败。", "Failed to save memory."));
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
      setError(typeof failure === "string" ? failure : tr("更新记忆失败。", "Failed to update memory."));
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
      setError(typeof failure === "string" ? failure : tr("遗忘记忆失败。", "Failed to forget memory."));
    }
  };

  const activeKindTabs: readonly (readonly [KindFilter, string, number])[] = [
    ...(counts.preference > 0 ? [["preference", getMemoryKindLabel("preference"), counts.preference] as const] : []),
    ...(counts.rule > 0 ? [["rule", getMemoryKindLabel("rule"), counts.rule] as const] : []),
    ...(counts.fact > 0 ? [["fact", getMemoryKindLabel("fact"), counts.fact] as const] : []),
    ...(counts.constraint > 0 ? [["constraint", getMemoryKindLabel("constraint"), counts.constraint] as const] : []),
    ...(counts.other > 0 ? [["other", tr("其他", "Other"), counts.other] as const] : []),
  ];
  const filterTabs: readonly (readonly [KindFilter, string, number])[] = [
    ["all", tr("全部", "All"), counts.all],
    ...(activeKindTabs.length > 1 ? activeKindTabs : []),
  ];

  return (
    <div
      className="pp-memory-panel"
      data-compact={compact || undefined}
      data-sidebar={sidebar || undefined}
    >
      <div className="pp-memory-toolbar">
        <div className="pp-memory-filters" role="tablist" aria-label={tr("按记忆类型筛选", "Filter memories by type")}>
          {filterTabs.map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={scopeTab === "all" && kindFilter === key}
              className="pp-memory-filter-pill"
              onClick={() => {
                setScopeTab("all");
                setKindFilter(key);
              }}
            >
              <span>{label}</span>
              {count > 0 && <span className="pp-memory-filter-count">{count}</span>}
            </button>
          ))}
          <button
            type="button"
            role="tab"
            aria-selected={scopeTab === "device"}
            className="pp-memory-filter-pill"
            data-scope-filter="device"
            title={tr("仅保存在当前设备，绝不跨设备同步", "Stored on this device only, never synced across devices")}
            onClick={() => {
              setScopeTab("device");
              setKindFilter("all");
            }}
          >
            <span>{tr("本机环境", "This device")}</span>
            {counts.device > 0 && <span className="pp-memory-filter-count">{counts.device}</span>}
          </button>
        </div>

        <div className="pp-memory-toolbar-right">
          <input
            type="text"
            className="pp-memory-search"
            value={query}
            placeholder={tr("搜索记忆…", "Search memory…")}
            aria-label={tr("搜索记忆", "Search memory")}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Tooltip content={adding ? tr("取消", "Cancel") : tr("新增记忆", "Add memory")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-memory-add-icon-btn"
              data-active={adding || undefined}
              aria-label={adding ? tr("取消新增记忆", "Cancel adding memory") : tr("新增记忆", "Add memory")}
              aria-expanded={adding}
              onClick={() => setAdding((v) => !v)}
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
            <div className="pp-set-pills" role="group" aria-label={tr("记忆类型", "Memory type")}>
              {(["preference", "rule", "fact", "constraint"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className="pp-set-pill"
                  aria-pressed={newKind === k}
                  onClick={() => setNewKind(k)}
                >
                  {getMemoryKindLabel(k)}
                </button>
              ))}
            </div>
            <input
              type="text"
              className="pp-memory-key-input"
              value={newKey}
              placeholder={tr("简短标签（可选，自动生成）", "Short label (optional, auto-generated)")}
              maxLength={48}
              onChange={(e) => setNewKey(e.target.value)}
            />
          </div>
          <div className="pp-memory-scope-row">
            <span className="pp-memory-scope-row-label">{tr("保存范围", "Scope")}</span>
            <div className="pp-set-pills" role="group" aria-label={tr("保存范围", "Memory scope")}>
              <button
                type="button"
                className="pp-set-pill"
                aria-pressed={newScope === "global"}
                onClick={() => setNewScope("global")}
              >
                {tr("全局共享", "Global")}
              </button>
              <button
                type="button"
                className="pp-set-pill"
                aria-pressed={newScope === "device"}
                onClick={() => setNewScope("device")}
              >
                {tr("本机环境（不同步）", "This device (local only)")}
              </button>
            </div>
          </div>
          <textarea
            className="keyline-input pp-memory-textarea"
            rows={2}
            value={newValue}
            autoFocus
            placeholder={tr("例如：代码审查结果统一用中文、按 P0/P1/P2 分级，绝不自动合入代码", "e.g., Grade code reviews as P0/P1/P2 in English; never auto-merge code")}
            onChange={(e) => setNewValue(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleCreate();
              }
            }}
          />
          <div className="pp-memory-add-actions">
            <span className="pp-memory-hint">
              {tr("记住后会在后续对话与任务中自动生效 · 已存 {count} / 1024", "Applies automatically in future chats & tasks · {count} / 1024 saved", { count: relevantMemories.length })}
            </span>
            <Button
              variant="filled"
              size="small"
              disabled={!newValue.trim() || savingNew}
              onClick={() => { void handleCreate(); }}
            >
              {savingNew ? tr("保存中…", "Saving…") : tr("记住", "Remember")}
            </Button>
          </div>
        </div>
      )}

      {error && <p className="pp-field-error" role="alert">{error}</p>}

      {loading ? (
        <div className="pp-memory-empty">{tr("读取中…", "Loading…")}</div>
      ) : filteredMemories.length === 0 ? (
        <div className="pp-memory-empty">
          {query.trim()
            ? tr("无匹配记忆", "No matching memories")
            : scopeTab === "device"
              ? tr("暂无本机环境记忆（路径、本地 CLI 与钥匙串位置等仅本机生效的信息会归类于此，绝不同步）", "No device-only memories yet (machine-local paths, CLI paths, and keychain items stay here and never sync)")
              : tr("暂无记忆", "No memories yet")}
        </div>
      ) : (
        <div className="pp-memory-list">
          {filteredMemories.map((memory) => {
            const id = `${memory.scope}::${memory.key}`;
            const isEditing = editingId === id;
            const extraScope = subtleScopeBadge(memory.scope);
            return (
              <div key={id} className="pp-memory-card">
                <div className="pp-memory-card-head">
                  {memory.kind ? (
                    <span className="pp-memory-scope-badge" data-scope={isDeviceScope(memory.scope) ? "device" : "global"}>
                      {getMemoryKindLabel(memory.kind)}
                    </span>
                  ) : (
                    <span className="pp-memory-scope-badge" data-scope={isDeviceScope(memory.scope) ? "device" : "global"}>
                      {tr("记忆", "Memory")}
                    </span>
                  )}
                  {extraScope && (
                    <span className="pp-memory-scope-badge" data-scope={extraScope.scopeTone}>
                      {extraScope.label}
                    </span>
                  )}
                  <span className="pp-memory-key-label">{memory.key}</span>
                  {memory.validUntil != null && (
                    <span
                      className="pp-memory-time"
                      title={tr("有效期至 {time}", "Valid until {time}", {
                        time: new Date(memory.validUntil).toLocaleString(getIntlLocale()),
                      })}
                    >
                      {tr("有效至 {time}", "Until {time}", { time: formatMemoryTime(memory.validUntil) })}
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
                        {tr("取消", "Cancel")}
                      </Button>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={!editingValue.trim() || savingEdit}
                        onClick={() => { void handleSaveEdit(memory); }}
                      >
                        {savingEdit ? tr("保存中…", "Saving…") : tr("保存", "Save")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="pp-memory-value">{memory.value}</p>
                    {memory.quote && (
                      <p className="pp-memory-hint" style={{ margin: "2px 0 6px", fontSize: 11.5 }} title={tr("记忆来源摘录", "Memory source excerpt")}>
                        {tr("来源：「{quote}」", "Source: \"{quote}\"", {
                          quote: `${memory.quote.slice(0, 88)}${memory.quote.length > 88 ? "…" : ""}`,
                        })}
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
                        {tr("编辑", "Edit")}
                      </button>
                      <button
                        type="button"
                        className="pp-text-link"
                        data-destructive="true"
                        onClick={() => { void handleForget(memory); }}
                      >
                        {tr("忘掉", "Forget")}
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
