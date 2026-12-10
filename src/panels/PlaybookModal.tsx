import { useEffect, useMemo, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, CapsuleSelect, Modal, Switch, TextField } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  QuickAction,
  QuickActionRunMode,
} from "../../packages/agent/protocol.ts";
import {
  applyPlaybookVariables,
  extractPlaybookVariables,
  playbookSlashLabel,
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
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return ascii;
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
  const [title, setTitle] = useState("");
  const [slashSlug, setSlashSlug] = useState("");
  const [description, setDescription] = useState("");
  const [agentId, setAgentId] = useState("");
  const [defaultMode, setDefaultMode] = useState<QuickActionRunMode>("chat");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [showInContext, setShowInContext] = useState(true);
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
    setError("");
  }, [open, initial, agents]);

  const detectedVars = useMemo(
    () => extractPlaybookVariables(promptTemplate),
    [promptTemplate],
  );

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const selectedAgent = activeAgents.find((a) => a.id === agentId);

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || !promptTemplate.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await workspaceRpc<QuickAction>("quick_action_upsert", {
        ...(initial?.id ? { id: initial.id } : {}),
        title: title.trim(),
        description: description.trim() || `通过 /${(slashSlug.trim() || suggestSlug(title.trim()) || "flow")} 快速复用的常用流程`,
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
      setError(typeof failure === "string" ? failure : "保存常用流程失败。");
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
      title={initial?.id ? "编辑常用流程" : "存为常用流程（/指令）"}
      onCancel={onClose}
      className="pp-playbook-modal"
      actions={(
        <div className="pp-playbook-modal-actions">
          {initial?.id && (
            <Button
              variant="text"
              data-destructive=""
              disabled={deleting || saving}
              onClick={() => { void handleDelete(); }}
            >
              {deleting ? "删除中…" : "删除"}
            </Button>
          )}
          <div className="pp-playbook-modal-actions-right">
            <Button variant="text" onClick={onClose}>取消</Button>
            <Button
              variant="filled"
              disabled={!title.trim() || !promptTemplate.trim() || saving}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? "保存中…" : "保存流程"}
            </Button>
          </div>
        </div>
      )}
    >
      <form className="agent-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="agent-modal-grid">
          <div className="agent-modal-field">
            <label htmlFor="pb-title">流程名称</label>
            <TextField
              id="pb-title"
              required
              autoFocus
              value={title}
              placeholder="例如：MR 深度审查 / 周报整理"
              onChange={(e) => {
                const next = e.target.value;
                setTitle(next);
                if (!initial?.id && (!slashSlug || slashSlug === suggestSlug(title))) {
                  setSlashSlug(suggestSlug(next));
                }
              }}
            />
          </div>
          <div className="agent-modal-field">
            <label htmlFor="pb-slug">快捷指令（输入 / 触发）</label>
            <TextField
              id="pb-slug"
              value={slashSlug}
              placeholder="例如：mr-review"
              onChange={(e) => setSlashSlug(e.target.value.replace(/^\/+/, ""))}
            />
          </div>
        </div>

        <div className="agent-modal-grid">
          <div className="agent-modal-field">
            <label htmlFor="pb-agent">默认负责伙伴</label>
            <CapsuleSelect
              id="pb-agent"
              className="agent-modal-select"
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
          <div className="agent-modal-field">
            <label htmlFor="pb-mode">默认执行方式</label>
            <CapsuleSelect
              id="pb-mode"
              className="agent-modal-select"
              variant="compact"
              selectedLabel={defaultMode === "task" ? "派发后台任务" : "当前对话发送"}
              value={defaultMode}
              onChange={(e) => setDefaultMode(e.target.value as QuickActionRunMode)}
            >
              <option value="chat">当前对话发送</option>
              <option value="task">派发后台任务</option>
            </CapsuleSelect>
          </div>
        </div>

        <div className="agent-modal-field">
          <label htmlFor="pb-template">指令模板（支持用 {"{{参数名}}"} 声明可填项）</label>
          <textarea
            id="pb-template"
            className="keyline-input agent-modal-textarea"
            rows={5}
            required
            value={promptTemplate}
            placeholder={"例如：请对 {{MR链接}} 进行只读代码审查，重点关注 {{关注点}}，按 P0/P1/P2 分级给出证据与修复建议。"}
            onChange={(e) => setPromptTemplate(e.target.value)}
          />
          {detectedVars.length > 0 && (
            <div className="pp-playbook-vars-preview">
              <span className="pp-playbook-vars-label">检测到参数：</span>
              {detectedVars.map((v) => (
                <span key={v} className="pp-playbook-var-chip">{`{{${v}}}`}</span>
              ))}
            </div>
          )}
        </div>

        <div className="agent-modal-field">
          <label htmlFor="pb-desc">一句话说明（可选）</label>
          <TextField
            id="pb-desc"
            value={description}
            placeholder="便于在 / 菜单和 ⌘K 命令面板里快速识别"
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div className="pp-playbook-switch-row">
          <span className="pp-playbook-switch-label">同时加入系统右键快办与快速启动器</span>
          <Switch
            checked={showInContext}
            onChange={(e) => setShowInContext(e.target.checked)}
          />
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

  const handleRun = (e?: FormEvent) => {
    e?.preventDefault();
    const rendered = applyPlaybookVariables(
      playbook.promptTemplate ?? "",
      values,
      vars.length === 1 ? "" : trailingBody,
    );
    if (!rendered.trim()) return;
    onRun(rendered, mode, playbook);
  };

  return (
    <Modal
      open
      title={`${playbook.title} (${playbookSlashLabel(playbook)})`}
      onCancel={onCancel}
      className="pp-playbook-modal"
      actions={(
        <>
          <Button variant="text" onClick={onCancel}>取消</Button>
          <Button
            variant="glass"
            onClick={() => {
              const rendered = applyPlaybookVariables(
                playbook.promptTemplate ?? "",
                values,
                vars.length === 1 ? "" : trailingBody,
              );
              if (rendered.trim()) onRun(rendered, mode === "task" ? "chat" : "task", playbook);
            }}
          >
            {mode === "task" ? "改为对话发送" : "派发后台任务"}
          </Button>
          <Button variant="filled" onClick={() => handleRun()}>
            {mode === "task" ? "启动任务" : "发送指令"}
          </Button>
        </>
      )}
    >
      <form className="agent-modal-form" onSubmit={handleRun}>
        {playbook.description && (
          <p className="pp-playbook-run-desc">{playbook.description}</p>
        )}
        {vars.map((varName, idx) => (
          <div key={varName} className="agent-modal-field">
            <label htmlFor={`pb-var-${idx}`}>{varName}</label>
            <TextField
              id={`pb-var-${idx}`}
              autoFocus={idx === 0}
              value={values[varName] ?? ""}
              placeholder={`输入 ${varName}…`}
              onChange={(e) => setValues((prev) => ({ ...prev, [varName]: e.target.value }))}
            />
          </div>
        ))}
      </form>
    </Modal>
  );
}
