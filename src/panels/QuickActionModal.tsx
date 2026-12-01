import { useState, type FormEvent } from "react";
import { Button, CapsuleSelect, Modal, TextField } from "../../packages/ui/index.js";
import type {
  AgentProfile, QuickAction, QuickActionAcceptsInput, QuickActionInput, QuickActionKind, QuickActionTransform,
} from "../../packages/agent/protocol.ts";
import type { RegisteredExtension } from "../extensions/registry";
import { TRANSFORM_LABELS } from "../shared/quick-tools";
import "./quick-action-modal.css";

const KIND_LABELS: Record<QuickActionKind, string> = {
  agent_prompt: "工具 × AI 组合动作",
  transform_copy: "本地秒执行转换（0 延迟）",
  extension: "打开指定小工具",
};

const ACCEPTS_LABELS: Record<QuickActionAcceptsInput, string> = {
  text: "文本（剪贴板 / 划词）",
  any: "文本、图片或文件",
  image: "图片",
  none: "无需输入",
};

export interface QuickActionModalProps {
  initial?: QuickAction | null;
  agents: AgentProfile[];
  extensions: RegisteredExtension[];
  onCancel: () => void;
  onSave: (input: QuickActionInput) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
}

export function QuickActionModal({
  initial, agents, extensions, onCancel, onSave, onDelete,
}: QuickActionModalProps) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [kind, setKind] = useState<QuickActionKind>(initial?.kind ?? "agent_prompt");
  const [agentId, setAgentId] = useState(initial?.agentId ?? agents[0]?.id ?? "agent:general");
  const [promptTemplate, setPromptTemplate] = useState(
    initial?.promptTemplate ?? "请处理以下内容：\n\n{{input}}",
  );
  const [autoSend, setAutoSend] = useState(initial?.autoSend ?? true);
  const [extensionId, setExtensionId] = useState(
    initial?.extensionId ?? extensions[0]?.manifest.id ?? "",
  );
  const [openInWindow, setOpenInWindow] = useState(initial?.openInWindow ?? false);
  const [transform, setTransform] = useState<QuickActionTransform>(initial?.transform ?? "json_format");
  const [acceptsInput, setAcceptsInput] = useState<QuickActionAcceptsInput>(initial?.acceptsInput ?? "text");
  const [showInLauncher, setShowInLauncher] = useState(initial?.showInLauncher ?? true);
  const [showInContext, setShowInContext] = useState(initial?.showInContext ?? true);
  const [pinned, setPinned] = useState(initial?.pinned ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const selectedAgent = agents.find((a) => a.id === agentId);
  const selectedExtension = extensions.find((e) => e.manifest.id === extensionId);

  const canSubmit = Boolean(
    title.trim()
    && (kind !== "agent_prompt" || promptTemplate.trim())
    && (kind !== "extension" || extensionId),
  );

  async function handleSubmit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSubmit || saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave({
        ...(initial?.id ? { id: initial.id } : {}),
        title: title.trim(),
        description: description.trim(),
        kind,
        ...(kind === "agent_prompt" ? { agentId, promptTemplate: promptTemplate.trim(), autoSend } : {}),
        ...(kind === "extension" ? { extensionId, openInWindow } : {}),
        ...(kind === "transform_copy" ? { transform } : {}),
        acceptsInput: kind === "transform_copy" ? "text" : acceptsInput,
        showInLauncher,
        showInContext,
        pinned,
      });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "保存失败，请重试。");
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!initial?.id || !onDelete || saving) return;
    setSaving(true);
    setError("");
    try {
      await onDelete(initial.id);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "删除失败，请重试。");
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      className="qa-form-modal"
      title={initial ? `编辑快捷动作 · ${initial.title}` : "新建快捷动作"}
      description="把常用小工具或「剪贴板 / 划词 → 指定智能体」套路固化成一键卡片。"
      onCancel={onCancel}
      actions={(
        <div className="qa-modal-actions">
          {initial && !initial.isBuiltin && onDelete && (
            <Button variant="text" className="qa-modal-delete" disabled={saving}
              onClick={() => { void handleDelete(); }}>
              删除动作
            </Button>
          )}
          <div className="qa-modal-actions-right">
            <Button variant="text" disabled={saving} onClick={onCancel}>取消</Button>
            <Button variant="filled" className="qa-modal-primary" disabled={!canSubmit || saving}
              onClick={() => { void handleSubmit(); }}>
              {saving ? "保存中…" : initial ? "保存修改" : "创建动作"}
            </Button>
          </div>
        </div>
      )}
    >
      <form className="qa-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="qa-modal-grid">
          <div className="qa-modal-field">
            <label htmlFor="qa-title">动作名称</label>
            <TextField id="qa-title" required autoFocus value={title}
              placeholder="例如：整理周报亮点 / 格式化 JSON"
              onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="qa-modal-field">
            <label htmlFor="qa-kind">动作类型</label>
            <CapsuleSelect id="qa-kind" className="qa-modal-select" variant="compact"
              selectedLabel={KIND_LABELS[kind]}
              value={kind}
              onChange={(e) => setKind(e.target.value as QuickActionKind)}>
              <option value="agent_prompt">{KIND_LABELS.agent_prompt}</option>
              <option value="transform_copy">{KIND_LABELS.transform_copy}</option>
              <option value="extension">{KIND_LABELS.extension}</option>
            </CapsuleSelect>
          </div>
        </div>

        <div className="qa-modal-field">
          <label htmlFor="qa-desc">说明（可选）</label>
          <TextField id="qa-desc" value={description}
            placeholder="一句话说明这个动作帮你做什么"
            onChange={(e) => setDescription(e.target.value)} />
        </div>

        {kind === "agent_prompt" && (
          <>
            <div className="qa-modal-grid">
              <div className="qa-modal-field">
                <label htmlFor="qa-agent">目标智能体</label>
                <CapsuleSelect id="qa-agent" className="qa-modal-select" variant="compact"
                  selectedLabel={selectedAgent ? `${selectedAgent.name} (@${selectedAgent.slug})` : "通用助手"}
                  value={agentId}
                  onChange={(e) => setAgentId(e.target.value)}>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>
                  ))}
                </CapsuleSelect>
              </div>
              <div className="qa-modal-field">
                <label htmlFor="qa-accepts">适用输入</label>
                <CapsuleSelect id="qa-accepts" className="qa-modal-select" variant="compact"
                  selectedLabel={ACCEPTS_LABELS[acceptsInput]}
                  value={acceptsInput}
                  onChange={(e) => setAcceptsInput(e.target.value as QuickActionAcceptsInput)}>
                  <option value="text">{ACCEPTS_LABELS.text}</option>
                  <option value="any">{ACCEPTS_LABELS.any}</option>
                  <option value="image">{ACCEPTS_LABELS.image}</option>
                  <option value="none">{ACCEPTS_LABELS.none}</option>
                </CapsuleSelect>
              </div>
            </div>
            <div className="qa-modal-field">
              <label htmlFor="qa-template">提示词模板（用 {"{{input}}"} 代表剪贴板或划词内容）</label>
              <textarea id="qa-template" className="keyline-input qa-modal-textarea" rows={3}
                value={promptTemplate}
                placeholder="例如：请用 3 条要点提炼以下内容：\n\n{{input}}"
                onChange={(e) => setPromptTemplate(e.target.value)} />
            </div>
          </>
        )}

        {kind === "transform_copy" && (
          <div className="qa-modal-field">
            <label htmlFor="qa-transform">本地转换方式</label>
            <CapsuleSelect id="qa-transform" className="qa-modal-select" variant="compact"
              selectedLabel={TRANSFORM_LABELS[transform]}
              value={transform}
              onChange={(e) => setTransform(e.target.value as QuickActionTransform)}>
              {(Object.keys(TRANSFORM_LABELS) as QuickActionTransform[]).map((key) => (
                <option key={key} value={key}>{TRANSFORM_LABELS[key]}</option>
              ))}
            </CapsuleSelect>
          </div>
        )}

        {kind === "extension" && (
          <div className="qa-modal-grid">
            <div className="qa-modal-field">
              <label htmlFor="qa-ext">目标小工具</label>
              <CapsuleSelect id="qa-ext" className="qa-modal-select" variant="compact"
                selectedLabel={selectedExtension?.manifest.title ?? "选择小工具"}
                value={extensionId}
                onChange={(e) => setExtensionId(e.target.value)}>
                {extensions.map((ext) => (
                  <option key={ext.manifest.id} value={ext.manifest.id}>{ext.manifest.title}</option>
                ))}
              </CapsuleSelect>
            </div>
            <div className="qa-modal-field">
              <label htmlFor="qa-ext-accepts">适用输入</label>
              <CapsuleSelect id="qa-ext-accepts" className="qa-modal-select" variant="compact"
                selectedLabel={ACCEPTS_LABELS[acceptsInput]}
                value={acceptsInput}
                onChange={(e) => setAcceptsInput(e.target.value as QuickActionAcceptsInput)}>
                <option value="any">{ACCEPTS_LABELS.any}</option>
                <option value="text">{ACCEPTS_LABELS.text}</option>
                <option value="image">{ACCEPTS_LABELS.image}</option>
                <option value="none">{ACCEPTS_LABELS.none}</option>
              </CapsuleSelect>
            </div>
          </div>
        )}

        <div className="qa-modal-toggles">
          <label className="qa-toggle">
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
            <span>首页置顶卡片</span>
          </label>
          <label className="qa-toggle">
            <input type="checkbox" checked={showInLauncher} onChange={(e) => setShowInLauncher(e.target.checked)} />
            <span>Launcher 可搜</span>
          </label>
          <label className="qa-toggle">
            <input type="checkbox" checked={showInContext} onChange={(e) => setShowInContext(e.target.checked)} />
            <span>划词随境显示</span>
          </label>
          {kind === "agent_prompt" && (
            <label className="qa-toggle">
              <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} />
              <span>触发后立即发送</span>
            </label>
          )}
          {kind === "extension" && (
            <label className="qa-toggle">
              <input type="checkbox" checked={openInWindow} onChange={(e) => setOpenInWindow(e.target.checked)} />
              <span>在独立小窗打开</span>
            </label>
          )}
        </div>

        {error && <div className="keyline-error-text qa-modal-error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}
