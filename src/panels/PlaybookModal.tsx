import { useEffect, useMemo, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  QuickAction,
  QuickActionRunMode,
} from "../../packages/agent/protocol.ts";
import {
  applyPlaybookVariables,
  extractPlaybookVariables,
} from "../../packages/agent/composer-commands.ts";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface PlaybookInitialDraft {
  id?: string;
  title?: string;
  description?: string;
  slashSlug?: string;
  agentId?: string;
  defaultMode?: QuickActionRunMode;
  promptTemplate?: string;
  showInContext?: boolean;
}

function suggestSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
}

function displayVarLabel(varName: string): string {
  const normalized = varName.trim().toLowerCase();
  if (normalized === "input" || normalized === "content" || normalized === "text") {
    return "输入内容";
  }
  return varName;
}

export function PlaybookEditorModal({
  open,
  initial,
  agents,
  onClose,
  onSaved,
  onDeleted,
}: {
  open: boolean;
  initial?: PlaybookInitialDraft | null;
  agents: AgentProfile[];
  onClose: () => void;
  onSaved: (saved: QuickAction) => void;
  onDeleted?: (id: string) => void;
}) {
  const isEditing = Boolean(initial?.id);
  const [title, setTitle] = useState("");
  const [slashSlug, setSlashSlug] = useState("");
  const [description, setDescription] = useState("");
  const [agentId, setAgentId] = useState("");
  const [defaultMode, setDefaultMode] = useState<QuickActionRunMode>("chat");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [showInContext, setShowInContext] = useState(true);
  const [showMore, setShowMore] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setTitle(initial?.title ?? "");
    setSlashSlug(initial?.slashSlug ?? (initial?.title ? suggestSlug(initial.title) : ""));
    setDescription(initial?.description ?? "");
    const initialAgentValid = Boolean(
      initial?.agentId && agents.some((a) => !a.archived && a.id === initial.agentId),
    );
    setAgentId(initialAgentValid ? (initial?.agentId ?? "") : "");
    setDefaultMode(initial?.defaultMode ?? "chat");
    setPromptTemplate(initial?.promptTemplate ?? "");
    setShowInContext(initial?.showInContext ?? true);
    setShowMore(false);
    setConfirmDelete(false);
    setError("");
  }, [open, initial, agents]);

  const detectedVars = useMemo(
    () => extractPlaybookVariables(promptTemplate),
    [promptTemplate],
  );

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const selectedAgent = activeAgents.find((a) => a.id === agentId);

  const advancedCount = useMemo(() => {
    let count = 0;
    const autoSlug = suggestSlug(title.trim());
    if (slashSlug.trim() && slashSlug.trim() !== autoSlug) count += 1;
    if (description.trim()) count += 1;
    if (agentId) count += 1;
    if (defaultMode === "task") count += 1;
    if (!showInContext) count += 1;
    return count;
  }, [title, slashSlug, description, agentId, defaultMode, showInContext]);

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || !promptTemplate.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await workspaceRpc<QuickAction>("quick_action_upsert", {
        ...(initial?.id ? { id: initial.id } : {}),
        title: title.trim(),
        description: description.trim(),
        kind: "agent_prompt",
        slashSlug: (slashSlug.trim() || suggestSlug(title.trim())).replace(/^\/+/, ""),
        defaultMode,
        ...(agentId ? { agentId } : {}),
        promptTemplate: promptTemplate.trim(),
        autoSend: true,
        showInLauncher: true,
        showInContext,
        acceptsInput: "any",
        pinned: true,
      });
      onSaved(saved);
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存快捷指令失败。");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initial?.id || deleting) return;
    setDeleting(true);
    setError("");
    try {
      await workspaceRpc("quick_action_delete", { id: initial.id });
      onDeleted?.(initial.id);
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "删除失败。");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={isEditing ? "编辑快捷指令" : "新建快捷指令"}
      onCancel={() => {
        if (!saving && !deleting) onClose();
      }}
      className="pp-org-modal pp-playbook-modal"
      actions={(
        <div className="pp-playbook-modal-actions">
          {isEditing && (
            confirmDelete ? (
              <div className="pp-playbook-delete-inline">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={deleting || saving}
                  onClick={() => setConfirmDelete(false)}
                >
                  取消删除
                </button>
                <button
                  type="button"
                  className="pp-org-danger-btn"
                  disabled={deleting || saving}
                  onClick={() => { void handleDelete(); }}
                >
                  {deleting ? "删除中…" : "确认删除"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="pp-text-link"
                data-destructive="true"
                disabled={deleting || saving}
                onClick={() => setConfirmDelete(true)}
              >
                删除
              </button>
            )
          )}
          <div className="pp-playbook-modal-actions-right">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={saving || deleting}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="pp-onboard-primary-btn pp-org-save-btn"
              disabled={!title.trim() || !promptTemplate.trim() || saving || deleting}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? "保存中…" : isEditing ? "保存" : "创建"}
            </button>
          </div>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pb-title">名称</label>
          <input
            id="pb-title"
            type="text"
            required
            autoFocus
            className="pp-onboard-input"
            value={title}
            placeholder="例如：3 句话提炼要点、翻译并润色"
            onChange={(e) => {
              const next = e.target.value;
              setTitle(next);
              if (!isEditing && (!slashSlug || slashSlug === suggestSlug(title))) {
                setSlashSlug(suggestSlug(next));
              }
            }}
          />
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pb-template">指令内容</label>
          <textarea
            id="pb-template"
            className="pp-onboard-textarea"
            rows={5}
            required
            value={promptTemplate}
            placeholder="写清楚每次调用时想让伙伴做什么；如需每次临时填入内容，可用 {{input}} 占位"
            onChange={(e) => setPromptTemplate(e.target.value)}
          />
          {detectedVars.length > 0 && (
            <span className="pp-playbook-var-hint">
              运行时会提示填写：{detectedVars.map(displayVarLabel).join("、")}
            </span>
          )}
        </div>

        <div className="pp-project-advanced-wrap">
          <button
            type="button"
            className="pp-project-advanced-toggle"
            aria-expanded={showMore}
            onClick={() => setShowMore((v) => !v)}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ transform: showMore ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
              aria-hidden="true"
            >
              <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
            </svg>
            <span>更多设置</span>
            {!showMore && advancedCount > 0 && (
              <span className="pp-auto-advanced-badge">已设 {advancedCount} 项</span>
            )}
          </button>

          {showMore && (
            <div className="pp-project-advanced-body">
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pb-desc">
                  一句话说明
                  <span className="pp-onboard-optional">选填</span>
                </label>
                <input
                  id="pb-desc"
                  type="text"
                  className="pp-onboard-input"
                  value={description}
                  placeholder="方便在列表里一眼看懂这条指令的用途"
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pb-slug">
                  触发词
                  <span className="pp-onboard-optional">对话中输入 / 唤起</span>
                </label>
                <div className="pp-onboard-prefix-wrap">
                  <span className="pp-onboard-prefix" aria-hidden="true">/</span>
                  <input
                    id="pb-slug"
                    type="text"
                    className="pp-onboard-input pp-onboard-input-prefix"
                    value={slashSlug}
                    placeholder="留空按名称自动生成"
                    onChange={(e) => setSlashSlug(e.target.value.replace(/^\/+/, ""))}
                  />
                </div>
              </div>

              <div className="pp-auto-modal-grid">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-agent">负责伙伴</label>
                  <CapsuleSelect
                    id="pb-agent"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedAgent ? selectedAgent.name : "跟随当前伙伴"}
                    value={agentId}
                    onChange={(e) => setAgentId(e.target.value)}
                  >
                    <option value="">跟随当前伙伴</option>
                    {activeAgents.map((a) => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </CapsuleSelect>
                </div>

                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-mode">执行方式</label>
                  <CapsuleSelect
                    id="pb-mode"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={defaultMode === "task" ? "后台任务" : "当前对话发送"}
                    value={defaultMode}
                    onChange={(e) => setDefaultMode(e.target.value as QuickActionRunMode)}
                  >
                    <option value="chat">当前对话发送</option>
                    <option value="task">后台任务</option>
                  </CapsuleSelect>
                </div>
              </div>

              <div className="pp-auto-flat-switch">
                <div className="pp-auto-flat-switch-copy">
                  <span className="pp-auto-flat-switch-title">加入系统右键与启动器</span>
                  <span className="pp-auto-flat-switch-sub">在任意应用选中文字右键或按快捷键可直接调用</span>
                </div>
                <Switch
                  checked={showInContext}
                  aria-label="加入系统右键与启动器"
                  onChange={(e) => setShowInContext(e.target.checked)}
                />
              </div>
            </div>
          )}
        </div>

        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

export function PlaybookRunParamsModal({
  playbook,
  trailingBody = "",
  onCancel,
  onRun,
}: {
  playbook: QuickAction | null;
  trailingBody?: string;
  onCancel: () => void;
  onRun: (renderedText: string, mode: QuickActionRunMode, playbook: QuickAction) => void;
}) {
  const vars = useMemo(
    () => (playbook?.promptTemplate ? extractPlaybookVariables(playbook.promptTemplate) : []),
    [playbook?.promptTemplate],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<QuickActionRunMode>("chat");

  useEffect(() => {
    if (!playbook) return;
    const init: Record<string, string> = {};
    if (vars.length === 1 && trailingBody.trim()) {
      init[vars[0]!] = trailingBody.trim();
    }
    setValues(init);
    setMode(playbook.defaultMode === "task" ? "task" : "chat");
  }, [playbook, vars, trailingBody]);

  if (!playbook) return null;

  const submitWithMode = (targetMode: QuickActionRunMode) => {
    const rendered = applyPlaybookVariables(
      playbook.promptTemplate ?? "",
      values,
      vars.length === 1 ? "" : trailingBody,
    );
    if (!rendered.trim()) return;
    onRun(rendered, targetMode, playbook);
  };

  const handleRun = (e?: FormEvent) => {
    e?.preventDefault();
    submitWithMode(mode);
  };

  const useMultiline = vars.length === 1;

  return (
    <Modal
      open
      title={playbook.title}
      onCancel={onCancel}
      className="pp-org-modal pp-playbook-modal"
      actions={(
        <div className="pp-org-modal-footer">
          <button type="button" className="pp-org-ghost-btn" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="pp-org-ghost-btn"
            onClick={() => submitWithMode(mode === "task" ? "chat" : "task")}
          >
            {mode === "task" ? "对话发送" : "后台运行"}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            onClick={() => handleRun()}
          >
            {mode === "task" ? "启动任务" : "发送"}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={handleRun}>
        {playbook.description && (
          <p className="pp-playbook-run-desc">{playbook.description}</p>
        )}
        {vars.map((varName, idx) => {
          const label = displayVarLabel(varName);
          return (
            <div key={varName} className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor={`pb-var-${idx}`}>{label}</label>
              {useMultiline ? (
                <textarea
                  id={`pb-var-${idx}`}
                  autoFocus={idx === 0}
                  rows={4}
                  className="pp-onboard-textarea"
                  value={values[varName] ?? ""}
                  placeholder="粘贴或输入要处理的内容…"
                  onChange={(e) => setValues((prev) => ({ ...prev, [varName]: e.target.value }))}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      handleRun();
                    }
                  }}
                />
              ) : (
                <input
                  id={`pb-var-${idx}`}
                  type="text"
                  autoFocus={idx === 0}
                  className="pp-onboard-input"
                  value={values[varName] ?? ""}
                  placeholder={`输入${label}…`}
                  onChange={(e) => setValues((prev) => ({ ...prev, [varName]: e.target.value }))}
                />
              )}
            </div>
          );
        })}
      </form>
    </Modal>
  );
}
