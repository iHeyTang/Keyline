import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CapsuleSelect, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, TaskProject, TaskProjectInput } from "../../packages/agent/protocol.ts";
import type { ExecutionBackendDescriptor, ResolvedProjectSettingsSection } from "../../packages/agent/plugins/types.ts";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import {
  DEFAULT_PROJECT_COLOR,
  PROJECT_COLORS,
  isPresetProjectColor,
  isProjectDeleteNameMatched,
  normalizeProjectColor,
  pickNextProjectColor,
  resolveAutoProjectName,
  shortProjectDirLabel,
} from "./project-editor-model";

export function ProjectEditorModal({
  open,
  project,
  agents,
  existingProjectColors,
  onClose,
  onSave,
  onOpenWiki,
  onBootstrapProject,
  onToggleArchived,
  onDelete,
}: {
  open: boolean;
  project: TaskProject | null;
  agents: AgentProfile[];
  existingProjectColors?: readonly (string | null | undefined)[];
  onClose: () => void;
  onSave: (input: TaskProjectInput, options?: { runBootstrap?: boolean }) => Promise<void> | void;
  onOpenWiki?: (project: TaskProject) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onToggleArchived?: (project: TaskProject) => Promise<void> | void;
  onDelete?: (project: TaskProject) => Promise<void> | void;
}) {
  const isEditing = Boolean(project);
  const [name, setName] = useState("");
  const [wikiDir, setWikiDir] = useState("");
  const [referencePathsText, setReferencePathsText] = useState("");
  const [contextUrlsText, setContextUrlsText] = useState("");
  const [color, setColor] = useState<string>(DEFAULT_PROJECT_COLOR);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [defaultAgentId, setDefaultAgentId] = useState("");
  const [runBootstrap, setRunBootstrap] = useState(true);
  const [showMore, setShowMore] = useState(false);
  const [pickingDir, setPickingDir] = useState<null | "cwd" | "wiki">(null);
  const [saving, setSaving] = useState(false);
  const [confirmAction, setConfirmAction] = useState<null | "archive" | "delete">(null);
  const [deleteNameInput, setDeleteNameInput] = useState("");
  const [executionBackends, setExecutionBackends] = useState<ExecutionBackendDescriptor[]>([]);
  const [selectedBackendId, setSelectedBackendId] = useState<string>("local");
  const [backendConfig, setBackendConfig] = useState<Record<string, unknown>>({});
  const [backendProbeMsg, setBackendProbeMsg] = useState<string | null>(null);
  const [probingBackend, setProbingBackend] = useState(false);
  const [pluginSections, setPluginSections] = useState<ResolvedProjectSettingsSection[]>([]);
  const [pluginDrafts, setPluginDrafts] = useState<Record<string, Record<string, unknown>>>({});
  const [colorPopoverPos, setColorPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const deleteInputRef = useRef<HTMLInputElement | null>(null);
  const deleteIme = useImeCompositionGuard();
  const colorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const colorPopoverRef = useRef<HTMLDivElement | null>(null);
  const autoFilledNameRef = useRef<string | null>(null);
  const existingColorsRef = useRef(existingProjectColors);
  existingColorsRef.current = existingProjectColors;

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const selectedAgent = useMemo(
    () => (defaultAgentId ? activeAgents.find((a) => a.id === defaultAgentId) : undefined),
    [activeAgents, defaultAgentId],
  );

  useEffect(() => {
    if (!open) return;
    if (project) {
      setName(project.name);
      setWikiDir(project.wikiDir ?? "");
      setReferencePathsText((project.referencePaths ?? []).join("\n"));
      setContextUrlsText((project.contextUrls ?? []).join("\n"));
      setColor(normalizeProjectColor(project.color));
      setDefaultCwd(project.defaultCwd ?? "");
      setDefaultAgentId(project.defaultAgentId ?? "");
      setRunBootstrap(false);
      setShowMore(Boolean(
        project.wikiDir?.trim()
        || (project.referencePaths?.length ?? 0) > 0
        || (project.contextUrls?.length ?? 0) > 0,
      ));
    } else {
      setName("");
      setWikiDir("");
      setReferencePathsText("");
      setContextUrlsText("");
      setColor(pickNextProjectColor(existingColorsRef.current));
      setDefaultCwd("");
      setDefaultAgentId("");
      setRunBootstrap(activeAgents.length > 0);
      setShowMore(false);
    }
    setColorPickerOpen(false);
    setColorPopoverPos(null);
    autoFilledNameRef.current = null;
    setConfirmAction(null);
    setDeleteNameInput("");
    setBackendProbeMsg(null);
    setSaving(false);
    requestAnimationFrame(() => nameRef.current?.focus());

    // Load organic plugin project settings & installed ExecutionBackends (hidden if none installed)
    let cancelled = false;
    void Promise.all([
      invoke<ExecutionBackendDescriptor[]>("agent_workspace_rpc", { method: "execution_backends_list", args: {} }).catch(() => []),
      project?.id
        ? invoke<{ backendId: string; backendConfig: Record<string, unknown> }>("agent_workspace_rpc", {
            method: "execution_backend_binding_get",
            args: { projectId: project.id },
          }).catch(() => ({ backendId: "local", backendConfig: {} }))
        : Promise.resolve({ backendId: "local", backendConfig: {} }),
      invoke<ResolvedProjectSettingsSection[]>("agent_workspace_rpc", {
        method: "plugin_project_settings_list",
        args: project?.id ? { projectId: project.id } : {},
      }).catch(() => []),
    ]).then(([backends, binding, sections]) => {
      if (cancelled) return;
      setExecutionBackends(Array.isArray(backends) ? backends : []);
      setSelectedBackendId(binding?.backendId || "local");
      setBackendConfig(binding?.backendConfig ?? {});
      const list = Array.isArray(sections) ? sections : [];
      setPluginSections(list);
      const nextDrafts: Record<string, Record<string, unknown>> = {};
      for (const sec of list) {
        nextDrafts[`${sec.pluginSlug}:${sec.sectionId}`] = { ...sec.values };
      }
      setPluginDrafts(nextDrafts);
    });
    return () => { cancelled = true; };
  }, [open, project, activeAgents.length]);

  useEffect(() => {
    if (confirmAction !== "delete") return;
    setDeleteNameInput("");
    requestAnimationFrame(() => deleteInputRef.current?.focus());
  }, [confirmAction]);

  useEffect(() => {
    if (!colorPickerOpen) return;
    const syncPosition = () => {
      const rect = colorTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const popoverWidth = colorPopoverRef.current?.offsetWidth || 240;
      const popoverHeight = colorPopoverRef.current?.offsetHeight || 68;
      const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
      const fitsBelow = rect.bottom + 6 + popoverHeight <= window.innerHeight - 12;
      const top = fitsBelow
        ? Math.round(rect.bottom + 6)
        : Math.max(12, Math.round(rect.top - popoverHeight - 6));
      setColorPopoverPos({
        top,
        left: Math.max(12, Math.min(Math.round(rect.left), maxLeft)),
      });
    };
    syncPosition();
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (colorTriggerRef.current?.contains(target)) return;
      if (colorPopoverRef.current?.contains(target)) return;
      setColorPickerOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setColorPickerOpen(false);
        colorTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", syncPosition, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", syncPosition, true);
    };
  }, [colorPickerOpen]);

  if (!open) return null;

  const applyCwdChange = (nextPath: string, opts?: { fromPicker?: boolean }) => {
    setDefaultCwd(nextPath);
    const resolved = resolveAutoProjectName({
      currentName: name,
      lastAutoName: autoFilledNameRef.current,
      nextPath,
      isEditing,
      requireSeparator: !opts?.fromPicker,
    });
    autoFilledNameRef.current = resolved.nextAutoName;
    if (resolved.nextName !== name) {
      setName(resolved.nextName);
    }
    if (opts?.fromPicker && resolved.didAutoFill) {
      requestAnimationFrame(() => {
        nameRef.current?.focus();
        nameRef.current?.select();
      });
    }
  };

  const handlePickDirectory = async (kind: "cwd" | "wiki") => {
    if (pickingDir) return;
    setPickingDir(kind);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: kind === "cwd" ? "选择项目工作目录" : "选择项目 Wiki 目录",
      });
      if (picked && picked.trim()) {
        if (kind === "cwd") applyCwdChange(picked.trim(), { fromPicker: true });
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
      const contextUrls = contextUrlsText
        .split(/[\r\n,，]+/)
        .map((line) => line.trim())
        .filter(Boolean);
      await onSave(
        {
          ...(project ? { id: project.id } : {}),
          name: name.trim(),
          wikiDir: wikiDir.trim() || null,
          referencePaths,
          contextUrls,
          color,
          defaultCwd: defaultCwd.trim() || null,
          defaultAgentId: defaultAgentId || null,
        },
        { runBootstrap: !isEditing && runBootstrap && activeAgents.length > 0 },
      );
      if (project?.id) {
        if (executionBackends.length > 1) {
          await invoke("agent_workspace_rpc", {
            method: "execution_backend_binding_set",
            args: {
              scope: "project",
              targetId: project.id,
              backendId: selectedBackendId || "local",
              backendConfig,
            },
          }).catch(() => {});
        }
        for (const sec of pluginSections) {
          const key = `${sec.pluginSlug}:${sec.sectionId}`;
          const vals = pluginDrafts[key];
          if (!vals) continue;
          await invoke("agent_workspace_rpc", {
            method: "plugin_project_settings_set",
            args: {
              projectId: project.id,
              pluginSlug: sec.pluginSlug,
              sectionId: sec.sectionId,
              values: vals,
            },
          }).catch(() => {});
        }
      }
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const deleteNameMatched = Boolean(project && isProjectDeleteNameMatched(deleteNameInput, project.name));

  const handleArchiveToggle = async () => {
    if (!project || !onToggleArchived || saving) return;
    setSaving(true);
    try {
      await onToggleArchived(project);
      setConfirmAction(null);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!project || !onDelete || !deleteNameMatched || saving) return;
    setSaving(true);
    try {
      await onDelete(project);
      setConfirmAction(null);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const renderDefaultAgentField = () => (
    activeAgents.length > 0 ? (
      <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="pp-project-agent">
          默认负责伙伴
          <span className="pp-onboard-optional">选填</span>
        </label>
        <CapsuleSelect
          id="pp-project-agent"
          className="pp-onboard-select"
          variant="compact"
          selectedLabel={
            selectedAgent
              ? selectedAgent.name
              : !isEditing && runBootstrap
                ? "由 AI 初始化推荐"
                : "不指定"
          }
          value={selectedAgent ? defaultAgentId : ""}
          onChange={(e) => setDefaultAgentId(e.target.value)}
        >
          <option value="">
            {!isEditing && runBootstrap ? "由 AI 初始化推荐" : "不指定"}
          </option>
          {activeAgents.map((ag) => (
            <option key={ag.id} value={ag.id}>{ag.name}</option>
          ))}
        </CapsuleSelect>
      </div>
    ) : null
  );

  return (
    <>
      <Modal
        open={open}
        className="pp-org-modal pp-project-modal"
        title={isEditing ? "项目设置" : "新建项目"}
        onCancel={() => {
          if (!confirmAction && !saving) onClose();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && !confirmAction && !saving) onClose();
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
            {saving ? "保存中…" : isEditing ? "保存" : "创建"}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-cwd">
            工作目录
            <span className="pp-onboard-optional">选填</span>
          </label>
          <div className="pp-project-dir-row">
            <input
              id="pp-project-cwd"
              type="text"
              className="pp-onboard-input"
              value={defaultCwd}
              placeholder={isEditing ? "未绑定本地目录" : "选择本地文件夹，自动填入名称"}
              onChange={(e) => applyCwdChange(e.target.value, { fromPicker: false })}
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

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-name">
            名称
          </label>
          <div className="pp-project-name-row">
            <div className="pp-project-color-anchor">
              <Tooltip
                content="更换颜色"
                placement="up"
                delay="instant"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    ref={colorTriggerRef}
                    type="button"
                    className="pp-project-color-trigger"
                    aria-label="选择项目颜色"
                    aria-haspopup="menu"
                    aria-expanded={colorPickerOpen}
                    data-open={colorPickerOpen || undefined}
                    onClick={() => setColorPickerOpen((v) => !v)}
                  >
                    <span className="pp-project-color-preview" style={{ background: color }} aria-hidden="true" />
                  </button>
                )}
              />
              {colorPickerOpen && colorPopoverPos && (() => {
                const normalizedColor = normalizeProjectColor(color);
                const isCustomColor = !isPresetProjectColor(normalizedColor);
                return (
                  <div
                    ref={colorPopoverRef}
                    className="pp-project-swatches-popover"
                    role="dialog"
                    aria-label="选择项目颜色"
                    style={{ top: colorPopoverPos.top, left: colorPopoverPos.left }}
                  >
                    <div className="pp-project-swatches-grid" role="radiogroup" aria-label="预设项目色标">
                      {PROJECT_COLORS.map((swatch) => {
                        const selected = normalizedColor === swatch.hex;
                        return (
                          <Tooltip key={swatch.hex} content={swatch.label} placement="up" delay="instant" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              aria-label={swatch.label}
                              className="pp-swatch-dot"
                              data-selected={selected || undefined}
                              onClick={() => {
                                setColor(swatch.hex);
                                setColorPickerOpen(false);
                              }}
                            >
                              <span className="pp-swatch-dot-fill" style={{ background: swatch.hex }} />
                            </button>
                          )} />
                        );
                      })}
                      <Tooltip
                        content={isCustomColor ? `自定义颜色 (${normalizedColor.toUpperCase()})` : "自定义颜色"}
                        placement="up"
                        delay="instant"
                        renderAnchor={(props) => (
                          <label
                            {...props}
                            className="pp-swatch-dot pp-swatch-dot-custom"
                            data-selected={isCustomColor || undefined}
                            aria-haspopup="dialog"
                          >
                            <span className="pp-swatch-dot-fill pp-swatch-dot-custom-fill" aria-hidden="true" />
                            <input
                              type="color"
                              className="pp-swatch-custom-input"
                              value={normalizedColor}
                              aria-label="自定义项目颜色"
                              onChange={(e) => setColor(normalizeProjectColor(e.target.value))}
                            />
                          </label>
                        )}
                      />
                    </div>
                  </div>
                );
              })()}
            </div>
            <input
              id="pp-project-name"
              ref={nameRef}
              type="text"
              className="pp-onboard-input"
              value={name}
              maxLength={80}
              placeholder="例如：Keyline、superun"
              onChange={(e) => {
                autoFilledNameRef.current = null;
                setName(e.target.value);
              }}
            />
          </div>
        </div>

        {isEditing && renderDefaultAgentField()}

        {isEditing && project && (onOpenWiki || onBootstrapProject) && (
          <div className="pp-project-wiki-callout">
            <div className="pp-project-wiki-callout-copy">
              <span className="pp-project-wiki-callout-title">项目资料库</span>
              <span className="pp-project-wiki-callout-sub">AGENTS.md 规范与文档型 Wiki</span>
            </div>
            <div className="pp-project-wiki-callout-actions">
              {onBootstrapProject && activeAgents.length > 0 && (
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={saving}
                  onClick={() => {
                    onClose();
                    void onBootstrapProject(project);
                  }}
                >
                  AI 梳理
                </button>
              )}
              {onOpenWiki && (
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  onClick={() => {
                    onClose();
                    onOpenWiki(project);
                  }}
                >
                  打开 →
                </button>
              )}
            </div>
          </div>
        )}

        {!isEditing && activeAgents.length > 0 && (
          <div className="pp-project-bootstrap-card">
            <div className="pp-project-bootstrap-copy">
              <span className="pp-project-bootstrap-title">AI 自动初始化</span>
              <span className="pp-project-bootstrap-sub">
                自动了解项目内容、生成规范并推荐负责伙伴
              </span>
            </div>
            <Switch
              checked={runBootstrap}
              aria-label="AI 自动初始化"
              onChange={(e) => setRunBootstrap(e.target.checked)}
            />
          </div>
        )}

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
          </button>

          {showMore && (
            <div className="pp-project-advanced-body">
              {!isEditing && renderDefaultAgentField()}

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-wiki-dir">
                  Wiki 存放目录
                  <span className="pp-onboard-optional">默认独立托管，不污染原仓库</span>
                </label>
                <div className="pp-project-dir-row">
                  <input
                    id="pp-project-wiki-dir"
                    type="text"
                    className="pp-onboard-input"
                    value={wikiDir}
                    placeholder="留空使用 Keyline 托管目录"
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
                  参考目录 / 文档路径
                  <span className="pp-onboard-optional">选填 · 每行一个</span>
                </label>
                <textarea
                  id="pp-project-ref-paths"
                  className="pp-onboard-textarea"
                  rows={2}
                  value={referencePathsText}
                  placeholder="/Users/.../docs/architecture.md"
                  onChange={(e) => setReferencePathsText(e.target.value)}
                />
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-context-urls">
                  关联网址
                  <span className="pp-onboard-optional">选填 · 打开这些网页时，闪派会自动优先推荐本项目的工具与指令</span>
                </label>
                <textarea
                  id="pp-project-context-urls"
                  className="pp-onboard-textarea"
                  rows={2}
                  value={contextUrlsText}
                  placeholder={"github.com/your-org/your-repo\nfeishu.cn/base/..."}
                  onChange={(e) => setContextUrlsText(e.target.value)}
                />
              </div>
            </div>
          )}
        </div>

        {isEditing && project && executionBackends.length > 1 && (() => {
          const activeBackend = executionBackends.find((b) => b.id === selectedBackendId) ?? executionBackends[0];
          return (
            <div className="kl-project-plugin-block">
              <div className="kl-project-plugin-title">
                <span>执行后端（容器 / 远程 SSH）</span>
                {activeBackend && activeBackend.id !== "local" && (
                  <button
                    type="button"
                    className="kl-plugin-ctx-btn"
                    disabled={probingBackend}
                    onClick={() => {
                      setProbingBackend(true);
                      setBackendProbeMsg(null);
                      void invoke<{ available: boolean; message?: string }>("agent_workspace_rpc", {
                        method: "execution_backend_probe",
                        args: { backendId: activeBackend.id, config: backendConfig },
                      })
                        .then((res) => setBackendProbeMsg(res.message || (res.available ? "可用" : "不可用")))
                        .catch((err) => setBackendProbeMsg(err instanceof Error ? err.message : String(err)))
                        .finally(() => setProbingBackend(false));
                    }}
                  >
                    {probingBackend ? "探测中…" : "探测环境"}
                  </button>
                )}
              </div>
              <CapsuleSelect
                className="pp-onboard-select"
                variant="compact"
                selectedLabel={activeBackend?.label || "本机进程（默认）"}
                value={selectedBackendId}
                onChange={(e) => {
                  setSelectedBackendId(e.target.value);
                  setBackendProbeMsg(null);
                }}
              >
                {executionBackends.map((b) => (
                  <option key={b.id} value={b.id}>{b.label}</option>
                ))}
              </CapsuleSelect>
              {activeBackend?.description && (
                <p className="kl-project-plugin-desc">{activeBackend.description}</p>
              )}
              {backendProbeMsg && (
                <p className="kl-project-plugin-desc" style={{ color: "#2563eb" }}>{backendProbeMsg}</p>
              )}
              {activeBackend?.configFields?.map((field) => {
                const rawVal = backendConfig[field.key] ?? field.defaultValue ?? "";
                return (
                  <div key={field.key} className="pp-onboard-field">
                    <label className="pp-onboard-label">{field.label}</label>
                    {field.type === "select" && field.options ? (
                      <select
                        className="pp-onboard-input"
                        value={String(rawVal)}
                        onChange={(e) => setBackendConfig((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      >
                        {field.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type={field.type === "number" ? "number" : "text"}
                        className="pp-onboard-input"
                        value={String(rawVal)}
                        placeholder={field.placeholder || ""}
                        onChange={(e) => setBackendConfig((prev) => ({
                          ...prev,
                          [field.key]: field.type === "number" ? Number(e.target.value) : e.target.value,
                        }))}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          );
        })()}

        {isEditing && project && pluginSections.map((sec) => {
          const key = `${sec.pluginSlug}:${sec.sectionId}`;
          const vals = pluginDrafts[key] ?? sec.values;
          const setField = (fieldKey: string, nextVal: unknown) => {
            setPluginDrafts((prev) => ({
              ...prev,
              [key]: { ...(prev[key] ?? sec.values), [fieldKey]: nextVal },
            }));
          };
          return (
            <div key={key} className="kl-project-plugin-block">
              <div className="kl-project-plugin-title">
                <span>{sec.title}</span>
                <span className="kl-plugin-tag">{sec.pluginName}</span>
              </div>
              {sec.description && <p className="kl-project-plugin-desc">{sec.description}</p>}
              {sec.fields.map((field) => {
                const rawVal = vals[field.key] ?? field.defaultValue ?? "";
                if (field.type === "boolean") {
                  return (
                    <div key={field.key} className="pp-onboard-field" style={{ gap: 2 }}>
                      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
                        <span>{field.label}</span>
                        <Switch
                          checked={Boolean(rawVal)}
                          onChange={(e) => setField(field.key, e.target.checked)}
                        />
                      </label>
                      {field.help && <p className="kl-project-plugin-desc">{field.help}</p>}
                    </div>
                  );
                }
                if (field.type === "select" && field.options) {
                  return (
                    <div key={field.key} className="pp-onboard-field">
                      <label className="pp-onboard-label">{field.label}</label>
                      <select
                        className="pp-onboard-input"
                        value={String(rawVal)}
                        onChange={(e) => setField(field.key, e.target.value)}
                      >
                        {field.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                      {field.help && <p className="kl-project-plugin-desc">{field.help}</p>}
                    </div>
                  );
                }
                if (field.type === "textarea") {
                  return (
                    <div key={field.key} className="pp-onboard-field">
                      <label className="pp-onboard-label">{field.label}</label>
                      <textarea
                        className="pp-onboard-textarea"
                        rows={2}
                        value={String(rawVal)}
                        placeholder={field.placeholder || ""}
                        onChange={(e) => setField(field.key, e.target.value)}
                      />
                      {field.help && <p className="kl-project-plugin-desc">{field.help}</p>}
                    </div>
                  );
                }
                return (
                  <div key={field.key} className="pp-onboard-field">
                    <label className="pp-onboard-label">{field.label}</label>
                    <input
                      type={field.type === "number" ? "number" : "text"}
                      className="pp-onboard-input"
                      value={rawVal === null || rawVal === undefined ? "" : String(rawVal)}
                      placeholder={field.placeholder || ""}
                      onChange={(e) => {
                        if (field.type === "number") {
                          const raw = e.target.value.trim();
                          setField(field.key, raw === "" ? "" : Number(raw));
                        } else {
                          setField(field.key, e.target.value);
                        }
                      }}
                    />
                    {field.help && <p className="kl-project-plugin-desc">{field.help}</p>}
                  </div>
                );
              })}
            </div>
          );
        })}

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
                  onClick={() => setConfirmAction("archive")}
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
                    仅移除项目本身，名下任务、自动化、项目小工具与快捷指令将保留并解除关联
                  </span>
                </div>
                <button
                  type="button"
                  className="pp-org-danger-outline-btn"
                  disabled={saving}
                  onClick={() => setConfirmAction("delete")}
                >
                  删除项目
                </button>
              </div>
            )}
          </div>
        )}
      </form>
    </Modal>

      {isEditing && project && (
        <Modal
          open={open && confirmAction === "archive"}
          className="pp-org-modal pp-org-modal-confirm"
          title={project.archived ? `恢复项目「${project.name}」？` : `归档项目「${project.name}」？`}
          description={
            project.archived
              ? "恢复后该项目将重新回到侧边栏活跃项目列表，关联的历史任务与资料库恢复常规展示。"
              : "归档后该项目会从侧边栏活跃列表收起至「已归档」，后续随时可以恢复。"
          }
          onCancel={() => {
            if (!saving) setConfirmAction(null);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !saving) setConfirmAction(null);
          }}
          actions={(
            <div className="pp-org-modal-footer">
              <button
                type="button"
                className="pp-org-ghost-btn"
                disabled={saving}
                onClick={() => setConfirmAction(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="pp-onboard-primary-btn pp-org-save-btn"
                disabled={saving}
                onClick={() => { void handleArchiveToggle(); }}
              >
                {saving
                  ? (project.archived ? "恢复中…" : "归档中…")
                  : (project.archived ? "确认恢复" : "确认归档")}
              </button>
            </div>
          )}
        >
          <ul className="pp-project-confirm-notes">
            {project.archived ? (
              <>
                <li>项目会重新显示在左侧活跃项目列表中，并可再次用于新建任务归类。</li>
                <li>原有的历史任务、项目工具箱（小工具与快捷指令）、自动化规则与项目资料库保持不变并恢复可见。</li>
              </>
            ) : (
              <>
                <li>历史任务、对话记录与交付产物会完整保留，不会删除任何数据。</li>
                <li>项目资料库（AGENTS.md 与 Wiki）及绑定的本地目录不受影响。</li>
                <li>项目专属小工具与快捷指令会自动从活跃推荐、/ 菜单与闪派中收起，恢复项目后即复原。</li>
                <li>已完成的归档项目任务默认不再显示在「全部任务」中，恢复后即重新可见。</li>
              </>
            )}
          </ul>
        </Modal>
      )}

      {isEditing && project && (
        <Modal
          open={open && confirmAction === "delete"}
          className="pp-org-modal pp-org-modal-confirm"
          title={`删除项目「${project.name}」？`}
          description={(
            <>
              此操作
              <span className="pp-org-danger-em">不可撤销</span>
              。删除后项目条目与检索索引将被永久移除，请先确认以下影响：
            </>
          )}
          onCancel={() => {
            if (!saving) setConfirmAction(null);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !saving) setConfirmAction(null);
          }}
          actions={(
            <div className="pp-org-modal-footer">
              <button
                type="button"
                className="pp-org-ghost-btn"
                disabled={saving}
                onClick={() => setConfirmAction(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="pp-org-danger-btn pp-org-danger-btn-lg"
                disabled={!deleteNameMatched || saving}
                onClick={() => { void handleConfirmDelete(); }}
              >
                {saving ? "删除中…" : "确认删除"}
              </button>
            </div>
          )}
        >
          <form className="pp-org-modal-form" onSubmit={(e) => { void handleConfirmDelete(e); }}>
            <ul className="pp-project-confirm-notes pp-project-confirm-notes-danger">
              <li>
                <strong>将被移除：</strong>
                项目本身、色标与默认目录 / 默认负责伙伴配置，以及项目资料库的全文搜索索引。
              </li>
              <li>
                <strong>将会保留：</strong>
                名下的历史任务、定时规则与文件夹监听将取消关联并移至「未分类」，项目小工具与快捷指令将保留并移至全局通用。
              </li>
              <li>
                <strong>本地文件安全：</strong>
                绑定的本地工作目录与磁盘上的 AGENTS.md / Wiki 文件不会被自动清理。
              </li>
            </ul>

            {project.defaultCwd?.trim() && (
              <div className="pp-org-dir-bar">
                <svg className="pp-org-dir-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4H12.8A1.2 1.2 0 0 1 14 5.6v6.2A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" />
                </svg>
                <span className="pp-org-dir-path pp-mono" title={project.defaultCwd}>
                  {shortProjectDirLabel(project.defaultCwd)}
                </span>
                <span className="pp-project-confirm-dir-tag">本地目录将保留</span>
              </div>
            )}

            <div className="pp-onboard-field">
              <label className="pp-onboard-label pp-org-confirm-label" htmlFor="pp-delete-project-confirm-input">
                <span>请输入项目名称</span>
                <span className="pp-org-confirm-target">{project.name}</span>
                <span>以确认删除</span>
              </label>
              <input
                id="pp-delete-project-confirm-input"
                ref={deleteInputRef}
                type="text"
                autoComplete="off"
                spellCheck={false}
                className="pp-onboard-input pp-org-confirm-input"
                value={deleteNameInput}
                placeholder={`输入「${project.name}」`}
                onChange={(e) => setDeleteNameInput(e.target.value)}
                onCompositionStart={deleteIme.onCompositionStart}
                onCompositionEnd={deleteIme.onCompositionEnd}
                onBlur={deleteIme.onBlur}
                onKeyDown={(e) => {
                  if (deleteIme.shouldIgnoreKeyDown(e, { keys: ["Enter"] })) {
                    if (e.key === "Enter" && !e.defaultPrevented && !deleteIme.isComposing(e)) {
                      e.preventDefault();
                    }
                  }
                }}
              />
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
