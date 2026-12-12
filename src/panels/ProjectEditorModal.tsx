import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, CapsuleSelect, Modal, Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, TaskProject, TaskProjectInput } from "../../packages/agent/protocol.ts";
import { ORG_COLORS } from "./OnboardingFlow";

const PROJECT_INSPIRATIONS = [
  {
    label: "产品研发",
    name: "产品研发",
    description: "围绕版本需求、架构设计、代码实现与测试发布推进，任务默认遵循本仓库代码规范与验证标准。",
    color: "#2563eb",
  },
  {
    label: "客户交付",
    name: "客户交付",
    description: "统筹客户需求对接、定制方案产出、里程碑跟进与交付文档沉淀，对外输出保持专业严谨。",
    color: "#0f766e",
  },
  {
    label: "内容与增长",
    name: "内容与增长",
    description: "聚焦选题策划、文案视频制作、渠道分发与数据复盘，保持统一的品牌语气与视觉风格。",
    color: "#6d28d9",
  },
  {
    label: "日常运营",
    name: "日常运营",
    description: "汇总周期例行检查、周报月报、资料整理与杂项跟进，让日常事务与核心项目互不干扰。",
    color: "#b45309",
  },
] as const;

export function ProjectEditorModal({
  open,
  project,
  agents,
  onClose,
  onSave,
  onToggleArchived,
  onDelete,
}: {
  open: boolean;
  project: TaskProject | null;
  agents: AgentProfile[];
  onClose: () => void;
  onSave: (input: TaskProjectInput) => Promise<void> | void;
  onToggleArchived?: (project: TaskProject) => Promise<void> | void;
  onDelete?: (project: TaskProject) => Promise<void> | void;
}) {
  const isEditing = Boolean(project);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [referencePathsText, setReferencePathsText] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[2].hex);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [defaultAgentId, setDefaultAgentId] = useState("");
  const [pickingDir, setPickingDir] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const selectedAgent = useMemo(
    () => (defaultAgentId ? activeAgents.find((a) => a.id === defaultAgentId) : undefined),
    [activeAgents, defaultAgentId],
  );

  useEffect(() => {
    if (!open) return;
    if (project) {
      setName(project.name);
      setDescription(project.description);
      setInstructions(project.instructions ?? "");
      setReferencePathsText((project.referencePaths ?? []).join("\n"));
      setColor(project.color || ORG_COLORS[2].hex);
      setDefaultCwd(project.defaultCwd ?? "");
      setDefaultAgentId(project.defaultAgentId ?? "");
    } else {
      setName("");
      setDescription("");
      setInstructions("");
      setReferencePathsText("");
      setColor(ORG_COLORS[2].hex);
      setDefaultCwd("");
      setDefaultAgentId("");
    }
    setConfirmDelete(false);
    setSaving(false);
    requestAnimationFrame(() => nameRef.current?.focus());
  }, [open, project]);

  if (!open) return null;

  const applyInspiration = (preset: (typeof PROJECT_INSPIRATIONS)[number]) => {
    setName(preset.name);
    setDescription(preset.description);
    setColor(preset.color);
    requestAnimationFrame(() => nameRef.current?.focus());
  };

  const handlePickDirectory = async () => {
    if (pickingDir) return;
    setPickingDir(true);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: "选择项目默认工作目录",
      });
      if (picked && picked.trim()) {
        setDefaultCwd(picked.trim());
      }
    } catch {
      // Ignore cancelled picker
    } finally {
      setPickingDir(false);
    }
  };

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      const referencePaths = referencePathsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await onSave({
        ...(project ? { id: project.id } : {}),
        name: name.trim(),
        description: description.trim(),
        instructions: instructions.trim() || null,
        referencePaths,
        color,
        defaultCwd: defaultCwd.trim() || null,
        defaultAgentId: defaultAgentId || null,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveToggle = async () => {
    if (!project || !onToggleArchived || saving) return;
    setSaving(true);
    try {
      await onToggleArchived(project);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!project || !onDelete || saving) return;
    setSaving(true);
    try {
      await onDelete(project);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      className="pp-org-modal pp-project-modal"
      title={isEditing ? "项目与场景设置" : "新建项目 / 场景"}
      description={isEditing
        ? "调整项目名称、背景约束或默认目录；同一组织下的所有伙伴均可在此协同推进。"
        : "用来归拢同一项目或场景下的多个任务与自动化；只需填名称即可创建，其余均可按需补充。"}
      onCancel={() => {
        if (!saving) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
      actions={(
        <div className="pp-org-modal-footer">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={saving}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={!name.trim() || saving}
            onClick={() => { void handleSubmit(); }}
          >
            {saving ? "保存中…" : isEditing ? "保存修改" : "创建项目"}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {!isEditing && (
          <div className="pp-project-presets" role="group" aria-label="常见场景模板">
            <span className="pp-onboard-presets-label">快速参考</span>
            <div className="pp-onboard-chip-row">
              {PROJECT_INSPIRATIONS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="pp-onboard-chip"
                  data-selected={name.trim() === item.name || undefined}
                  onClick={() => applyInspiration(item)}
                >
                  <span className="pp-project-dot-sm" style={{ background: item.color }} aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-name">
            名称
          </label>
          <div className="pp-project-name-row">
            <span className="pp-project-color-preview" style={{ background: color }} aria-hidden="true" />
            <input
              id="pp-project-name"
              ref={nameRef}
              type="text"
              className="pp-onboard-input"
              value={name}
              maxLength={80}
              placeholder="例如：Keyline 2.0 研发、客户 A 交付、Q4 营销…"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="pp-onboard-swatches" role="radiogroup" aria-label="项目色标">
            {ORG_COLORS.map((swatch) => (
              <Tooltip key={swatch.hex} content={swatch.label} placement="up" delay="instant" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  role="radio"
                  aria-checked={color === swatch.hex}
                  aria-label={swatch.label}
                  className="pp-swatch-dot"
                  data-selected={color === swatch.hex || undefined}
                  onClick={() => setColor(swatch.hex)}
                >
                  <span className="pp-swatch-dot-fill" style={{ background: swatch.hex }} />
                </button>
              )} />
            ))}
          </div>
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-desc">
            背景说明与约束
            <span className="pp-onboard-optional">选填 · 自动注入给执行伙伴</span>
          </label>
          <textarea
            id="pp-project-desc"
            className="pp-onboard-textarea"
            rows={3}
            value={description}
            maxLength={2000}
            placeholder="例如：目标、背景资料、技术栈约定或输出风格；该项目下的所有任务会自动带入这段上下文…"
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && name.trim() && !saving) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-instructions">
            项目常驻规范
            <span className="pp-onboard-optional">选填 · 类似项目级 AGENTS.md，每条任务自动继承</span>
          </label>
          <textarea
            id="pp-project-instructions"
            className="pp-onboard-textarea"
            rows={4}
            value={instructions}
            maxLength={16384}
            placeholder="例如：代码提交前必须跑单测；对外文档保持简洁直白；默认改动放独立分支…"
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-ref-paths">
            常驻参考目录 / 文档路径
            <span className="pp-onboard-optional">选填 · 每行一个路径{project?.pinnedDocIds?.length ? ` · 已沉淀 ${project.pinnedDocIds.length} 份参考文档` : ""}</span>
          </label>
          <textarea
            id="pp-project-ref-paths"
            className="pp-onboard-textarea"
            rows={2}
            value={referencePathsText}
            placeholder="每行填写一个本地文档或知识目录路径，例如：/Users/.../docs/architecture.md"
            onChange={(e) => setReferencePathsText(e.target.value)}
          />
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-cwd">
            默认工作目录
            <span className="pp-onboard-optional">选填 · 项目下任务优先继承</span>
          </label>
          <div className="pp-project-dir-row">
            <input
              id="pp-project-cwd"
              type="text"
              className="pp-onboard-input"
              value={defaultCwd}
              placeholder="例如 ~/Documents/CodeRepo/MyProject"
              onChange={(e) => setDefaultCwd(e.target.value)}
            />
            <button
              type="button"
              className="pp-org-ghost-btn pp-project-dir-btn"
              disabled={pickingDir || saving}
              onClick={() => { void handlePickDirectory(); }}
            >
              {pickingDir ? "选择中…" : "选择目录"}
            </button>
          </div>
        </div>

        {activeAgents.length > 0 && (
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pp-project-agent">
              默认负责伙伴
              <span className="pp-onboard-optional">选填 · 新建任务时默认指派</span>
            </label>
            <CapsuleSelect
              id="pp-project-agent"
              className="pp-onboard-select"
              variant="compact"
              selectedLabel={selectedAgent ? selectedAgent.name : "不指定（自动指派）"}
              value={selectedAgent ? defaultAgentId : ""}
              onChange={(e) => setDefaultAgentId(e.target.value)}
            >
              <option value="">不指定（自动指派）</option>
              {activeAgents.map((ag) => (
                <option key={ag.id} value={ag.id}>{ag.name}</option>
              ))}
            </CapsuleSelect>
          </div>
        )}

        {isEditing && project && (onToggleArchived || onDelete) && (
          <div className="pp-org-danger-zone">
            {onToggleArchived && (
              <div className="pp-org-danger-row">
                <div className="pp-org-danger-copy">
                  <span className="pp-org-danger-title">
                    {project.archived ? "恢复此项目" : "归档此项目"}
                  </span>
                  <span className="pp-org-danger-sub">
                    {project.archived
                      ? "移回活跃项目列表，相关已完成任务重新纳入全部任务视图"
                      : "项目结项后收起至「已归档」，保留全部历史任务与交付记录"}
                  </span>
                </div>
                <button
                  type="button"
                  className="pp-project-archive-btn"
                  disabled={saving}
                  onClick={() => { void handleArchiveToggle(); }}
                >
                  {project.archived ? "取消归档" : "归档项目"}
                </button>
              </div>
            )}

            {onDelete && (
              <div className="pp-org-danger-row pp-project-delete-row">
                <div className="pp-org-danger-copy">
                  <span className="pp-org-danger-title">删除此项目</span>
                  <span className="pp-org-danger-sub">
                    仅移除项目分类本身，名下所有任务、定时计划与监听规则将保留并移至「未分类」
                  </span>
                </div>
                {confirmDelete ? (
                  <div className="pp-project-delete-confirm">
                    <Button
                      variant="text"
                      type="button"
                      size="small"
                      disabled={saving}
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </Button>
                    <button
                      type="button"
                      className="pp-org-danger-btn"
                      disabled={saving}
                      onClick={() => { void handleConfirmDelete(); }}
                    >
                      {saving ? "删除中…" : "确认删除"}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="pp-org-danger-outline-btn"
                    disabled={saving}
                    onClick={() => setConfirmDelete(true)}
                  >
                    删除项目
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}
