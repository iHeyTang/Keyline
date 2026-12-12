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
  onOpenWiki,
  onToggleArchived,
  onDelete,
}: {
  open: boolean;
  project: TaskProject | null;
  agents: AgentProfile[];
  onClose: () => void;
  onSave: (input: TaskProjectInput) => Promise<void> | void;
  onOpenWiki?: (project: TaskProject) => void;
  onToggleArchived?: (project: TaskProject) => Promise<void> | void;
  onDelete?: (project: TaskProject) => Promise<void> | void;
}) {
  const isEditing = Boolean(project);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [wikiDir, setWikiDir] = useState("");
  const [referencePathsText, setReferencePathsText] = useState("");
  const [color, setColor] = useState<string>(ORG_COLORS[2].hex);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [defaultAgentId, setDefaultAgentId] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pickingDir, setPickingDir] = useState<null | "cwd" | "wiki">(null);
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
      setWikiDir(project.wikiDir ?? "");
      setReferencePathsText((project.referencePaths ?? []).join("\n"));
      setColor(project.color || ORG_COLORS[2].hex);
      setDefaultCwd(project.defaultCwd ?? "");
      setDefaultAgentId(project.defaultAgentId ?? "");
      setShowAdvanced(Boolean(project.wikiDir?.trim() || (project.referencePaths?.length ?? 0) > 0));
    } else {
      setName("");
      setDescription("");
      setWikiDir("");
      setReferencePathsText("");
      setColor(ORG_COLORS[2].hex);
      setDefaultCwd("");
      setDefaultAgentId("");
      setShowAdvanced(false);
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

  const handlePickDirectory = async (kind: "cwd" | "wiki") => {
    if (pickingDir) return;
    setPickingDir(kind);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: kind === "cwd" ? "选择项目默认工作目录" : "选择项目 Wiki 根目录",
      });
      if (picked && picked.trim()) {
        if (kind === "cwd") setDefaultCwd(picked.trim());
        else setWikiDir(picked.trim());
      }
    } catch {
      // Ignore cancelled picker
    } finally {
      setPickingDir(null);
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
        wikiDir: wikiDir.trim() || null,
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
            项目简介
            <span className="pp-onboard-optional">
              {isEditing ? "选填 · 简短描述项目边界" : "选填 · 创建后自动生成初始 AGENTS.md"}
            </span>
          </label>
          <textarea
            id="pp-project-desc"
            className="pp-onboard-textarea"
            rows={2}
            value={description}
            maxLength={2000}
            placeholder="例如：Keyline 桌面工作台，聚焦异步任务交付、伙伴协同与本地微工具…"
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && name.trim() && !saving) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
        </div>

        {isEditing && project && onOpenWiki && (
          <div className="pp-project-wiki-callout">
            <div className="pp-project-wiki-callout-copy">
              <span className="pp-project-wiki-callout-title">常驻规范与项目资料库</span>
              <span className="pp-project-wiki-callout-sub">
                项目规范统一维护在标准 AGENTS.md 与 Wiki Markdown 文档中，支持伙伴按需检索与共写。
              </span>
            </div>
            <button
              type="button"
              className="pp-org-ghost-btn"
              onClick={() => {
                onClose();
                onOpenWiki(project);
              }}
            >
              打开资料库 →
            </button>
          </div>
        )}

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-cwd">
            默认工作目录
            <span className="pp-onboard-optional">选填 · 代码仓库或工作目录，不污染原仓库</span>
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
              disabled={pickingDir !== null || saving}
              onClick={() => { void handlePickDirectory("cwd"); }}
            >
              {pickingDir === "cwd" ? "选择中…" : "选择目录"}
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

        <div className="pp-project-advanced-wrap">
          <button
            type="button"
            className="pp-project-advanced-toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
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
              style={{ transform: showAdvanced ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
              aria-hidden="true"
            >
              <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
            </svg>
            <span>高级：Wiki 存放目录与参考路径</span>
          </button>

          {showAdvanced && (
            <div className="pp-project-advanced-body">
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-wiki-dir">
                  自定义 Wiki 根目录
                  <span className="pp-onboard-optional">留空默认由 Keyline 独立托管，不污染业务仓库</span>
                </label>
                <div className="pp-project-dir-row">
                  <input
                    id="pp-project-wiki-dir"
                    type="text"
                    className="pp-onboard-input"
                    value={wikiDir}
                    placeholder="默认：组织工作空间/projects/<项目名>/"
                    onChange={(e) => setWikiDir(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pp-org-ghost-btn pp-project-dir-btn"
                    disabled={pickingDir !== null || saving}
                    onClick={() => { void handlePickDirectory("wiki"); }}
                  >
                    {pickingDir === "wiki" ? "选择中…" : "选择目录"}
                  </button>
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-ref-paths">
                  常驻参考目录 / 文档路径
                  <span className="pp-onboard-optional">选填 · 每行一个只读挂载路径</span>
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
            </div>
          )}
        </div>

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
