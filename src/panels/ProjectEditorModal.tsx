import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CapsuleSelect, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import {
  normalizeReasoningEffort,
  type AgentProfile,
  type ExternalChannelLink,
  type ReasoningEffortLevel,
  type RuntimeProviderRecord,
  type TaskProject,
  type TaskProjectInput,
} from "../../packages/agent/protocol.ts";
import type { ExecutionBackendDescriptor, ResolvedProjectSettingsSection } from "../../packages/agent/plugins/types.ts";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { RuntimeSelectionPicker } from "./ComposerRuntimePicker";
import { isExternalRuntimeProvider } from "./runtime-provider-picker";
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

const PROJECT_COLOR_EN_BY_HEX: Record<string, string> = {
  "#dc2626": "Crimson",
  "#ea580c": "Tangerine",
  "#b45309": "Amber",
  "#ca8a04": "Mustard",
  "#16a34a": "Emerald",
  "#0f766e": "Teal",
  "#0284c7": "Sky Blue",
  "#2563eb": "Cobalt Blue",
  "#4f46e5": "Indigo",
  "#6d28d9": "Violet",
  "#a21caf": "Plum",
  "#db2777": "Rose",
  "#64748b": "Slate Mist",
  "#334155": "Slate",
  "#18191c": "Charcoal",
};

const SPACE_ICONS = ["📁", "💻", "📊", "✍️", "📚", "🚀", "🎯", "⚡", "🔍", "🧩"] as const;

export function ProjectEditorModal({
  open,
  project,
  agents,
  allProjects = [],
  externalChannels = [],
  providers = [],
  existingProjectColors,
  onClose,
  onSave,
  onOpenWiki,
  onBootstrapProject,
  onToggleArchived,
  onDelete,
  onOpenRuntimeSettings,
}: {
  open: boolean;
  project: TaskProject | null;
  agents: AgentProfile[];
  allProjects?: readonly TaskProject[];
  externalChannels?: readonly ExternalChannelLink[];
  providers?: readonly RuntimeProviderRecord[];
  existingProjectColors?: readonly (string | null | undefined)[];
  onClose: () => void;
  onSave: (input: TaskProjectInput, options?: { runBootstrap?: boolean }) => Promise<void> | void;
  onOpenWiki?: (project: TaskProject) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onToggleArchived?: (project: TaskProject) => Promise<void> | void;
  onDelete?: (project: TaskProject) => Promise<void> | void;
  onOpenRuntimeSettings?: () => void;
}) {
  const { tr, isEn, locale } = useI18n();
  const isEditing = Boolean(project);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("📁");
  const [wikiDir, setWikiDir] = useState("");
  const [referencePathsText, setReferencePathsText] = useState("");
  const [contextUrlsText, setContextUrlsText] = useState("");
  const [color, setColor] = useState<string>(DEFAULT_PROJECT_COLOR);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [contextScopeMode, setContextScopeMode] = useState<"self" | "linked">("self");
  const [linkedProjectIds, setLinkedProjectIds] = useState<string[]>([]);
  const [linkedChannelIds, setLinkedChannelIds] = useState<string[]>([]);
  const [runtimeProviderId, setRuntimeProviderId] = useState("");
  const [runtimeModel, setRuntimeModel] = useState("");
  const [runtimeReasoningEffort, setRuntimeReasoningEffort] = useState<ReasoningEffortLevel | "">("");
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
  const peerSpaces = useMemo(
    () => allProjects.filter((p) => !p.archived && p.id !== project?.id),
    [allProjects, project?.id],
  );
  const externalProviders = useMemo(
    () => providers.filter(isExternalRuntimeProvider),
    [providers],
  );

  useEffect(() => {
    if (!open) return;
    if (project) {
      setName(project.name);
      const rawIcon = project.icon?.trim() ?? "";
      setIcon(rawIcon && rawIcon !== "folder" ? rawIcon : "📁");
      setWikiDir(project.wikiDir ?? "");
      setReferencePathsText((project.referencePaths ?? []).join("\n"));
      setContextUrlsText((project.contextUrls ?? []).join("\n"));
      setColor(normalizeProjectColor(project.color));
      setDefaultCwd(project.defaultCwd ?? "");
      setContextScopeMode(project.contextScopeMode === "linked" ? "linked" : "self");
      setLinkedProjectIds([...(project.linkedProjectIds ?? [])]);
      setLinkedChannelIds([...(project.linkedChannelIds ?? [])]);
      setRuntimeProviderId(project.runtimeProviderId ?? "");
      setRuntimeModel(typeof project.runtimeOverride?.model === "string" ? project.runtimeOverride.model : "");
      setRuntimeReasoningEffort(normalizeReasoningEffort(project.runtimeOverride?.reasoningEffort) ?? "");
      setRunBootstrap(false);
      setShowMore(Boolean(
        project.wikiDir?.trim()
        || project.runtimeProviderId?.trim()
        || (project.referencePaths?.length ?? 0) > 0
        || (project.contextUrls?.length ?? 0) > 0,
      ));
    } else {
      setName("");
      setIcon("📁");
      setWikiDir("");
      setReferencePathsText("");
      setContextUrlsText("");
      setColor(pickNextProjectColor(existingColorsRef.current));
      setDefaultCwd("");
      setContextScopeMode("self");
      setLinkedProjectIds([]);
      setLinkedChannelIds([]);
      setRuntimeProviderId("");
      setRuntimeModel("");
      setRuntimeReasoningEffort("");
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

  // Refresh localized plugin section labels & execution backends on live locale change without resetting drafts
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const refreshLocalized = () => {
      void Promise.all([
        invoke<ExecutionBackendDescriptor[]>("agent_workspace_rpc", { method: "execution_backends_list", args: {} }).catch(() => null),
        invoke<ResolvedProjectSettingsSection[]>("agent_workspace_rpc", {
          method: "plugin_project_settings_list",
          args: project?.id ? { projectId: project.id } : {},
        }).catch(() => null),
      ]).then(([backends, sections]) => {
        if (cancelled) return;
        if (Array.isArray(backends)) setExecutionBackends(backends);
        if (Array.isArray(sections)) setPluginSections(sections);
      });
    };
    const timer = window.setTimeout(refreshLocalized, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, project?.id, locale]);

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
        title: kind === "cwd"
          ? tr("选择项目工作目录", "Select Project Working Directory")
          : tr("选择项目 Wiki 目录", "Select Project Wiki Directory"),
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
          icon: icon.trim() && icon.trim() !== "📁" && icon.trim() !== "folder" ? icon.trim() : "",
          wikiDir: wikiDir.trim() || null,
          referencePaths,
          contextUrls,
          color,
          defaultCwd: defaultCwd.trim() || null,
          contextScopeMode,
          linkedProjectIds: contextScopeMode === "linked" ? linkedProjectIds : [],
          linkedChannelIds: contextScopeMode === "linked" ? linkedChannelIds : [],
          runtimeProviderId: runtimeProviderId || null,
          runtimeOverride: runtimeProviderId
            ? (() => {
                const nextOverride: Record<string, unknown> = {};
                if (runtimeModel.trim()) nextOverride.model = runtimeModel.trim();
                if (runtimeReasoningEffort) nextOverride.reasoningEffort = runtimeReasoningEffort;
                return Object.keys(nextOverride).length > 0 ? nextOverride : null;
              })()
            : null,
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

  const toggleLinkedProject = (spaceId: string) => {
    setLinkedProjectIds((prev) =>
      prev.includes(spaceId) ? prev.filter((id) => id !== spaceId) : [...prev, spaceId],
    );
  };

  const toggleLinkedChannel = (channelId: string) => {
    setLinkedChannelIds((prev) =>
      prev.includes(channelId) ? prev.filter((id) => id !== channelId) : [...prev, channelId],
    );
  };

  const primaryPartner = useMemo(
    () => agents.find((a) => !a.archived) ?? agents[0] ?? null,
    [agents],
  );

  const renderSpaceRuntimeField = () => (
    externalProviders.length > 0 ? (
      <div className="pp-onboard-field">
        <div className="pp-space-runtime-header">
          <label className="pp-onboard-label">
            {tr("空间专属引擎与基模", "Space Engine & Model")}
            <span className="pp-onboard-optional">{tr("选填 · 留空跟随全局主力大脑", "Optional · Follows global primary brain when unset")}</span>
          </label>
        </div>
        <RuntimeSelectionPicker
          providers={externalProviders}
          partner={primaryPartner}
          variant="field"
          popoverPlacement="down"
          scopeLabel={tr("当前空间", "this Space")}
          value={{
            runtimeProviderId: runtimeProviderId || null,
            runtimeModel: runtimeModel || null,
            reasoningEffort: runtimeReasoningEffort || null,
          }}
          onChange={(next) => {
            setRuntimeProviderId(next.runtimeProviderId ?? "");
            setRuntimeModel(next.runtimeModel ?? "");
            setRuntimeReasoningEffort(next.reasoningEffort ?? "");
          }}
          onResetToDefault={() => {
            setRuntimeProviderId("");
            setRuntimeModel("");
            setRuntimeReasoningEffort("");
          }}
          onOpenRuntimeSettings={onOpenRuntimeSettings ? () => {
            onClose();
            onOpenRuntimeSettings();
          } : undefined}
        />
      </div>
    ) : null
  );

  const renderContextScopeField = () => (
    <div className="pp-onboard-field">
      <label className="pp-onboard-label">
        {tr("上下文参考范围", "Context Reference Scope")}
        <span className="pp-onboard-optional">{tr("跨来源默认仅只读", "Cross-source refs are read-only")}</span>
      </label>
      <div className="pp-onboard-chip-row" role="radiogroup" aria-label={tr("上下文参考范围", "Context Reference Scope")}>
        <button
          type="button"
          role="radio"
          aria-checked={contextScopeMode === "self"}
          className="pp-onboard-chip"
          data-selected={contextScopeMode === "self" || undefined}
          onClick={() => setContextScopeMode("self")}
        >
          <span>{tr("仅当前空间（专注）", "This Space only (Focused)")}</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={contextScopeMode === "linked"}
          className="pp-onboard-chip"
          data-selected={contextScopeMode === "linked" || undefined}
          onClick={() => setContextScopeMode("linked")}
        >
          <span>{tr("关联指定来源（如周报汇总）", "Link specific sources")}</span>
        </button>
      </div>
      {contextScopeMode === "linked" && (
        <div className="pp-space-linked-picker" style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}>
          {peerSpaces.length > 0 && (
            <div>
              <div className="pp-onboard-optional" style={{ marginBottom: 4 }}>
                {tr("可只读参考的其他空间", "Readable peer Spaces")}
              </div>
              <div className="pp-onboard-chip-row">
                {peerSpaces.map((sp) => {
                  const checked = linkedProjectIds.includes(sp.id);
                  return (
                    <button
                      key={sp.id}
                      type="button"
                      className="pp-onboard-chip"
                      data-selected={checked || undefined}
                      onClick={() => toggleLinkedProject(sp.id)}
                    >
                      <span aria-hidden="true">{sp.icon && sp.icon !== "folder" ? sp.icon : "📁"}</span>
                      <span>{sp.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {externalChannels.length > 0 && (
            <div>
              <div className="pp-onboard-optional" style={{ marginBottom: 4 }}>
                {tr("可只读参考的外部频道", "Readable External Channels")}
              </div>
              <div className="pp-onboard-chip-row">
                {externalChannels.map((ch) => {
                  const checked = linkedChannelIds.includes(ch.channelId);
                  return (
                    <button
                      key={ch.channelId}
                      type="button"
                      className="pp-onboard-chip"
                      data-selected={checked || undefined}
                      onClick={() => toggleLinkedChannel(ch.channelId)}
                    >
                      <span>{ch.externalTitle || ch.externalChatId}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {peerSpaces.length === 0 && externalChannels.length === 0 && (
            <div className="pp-onboard-optional">
              {tr("创建更多空间或接入外部频道后，可在此勾选只读关联；平时也可在对话框用 @空间名 临时引用。", "Create more Spaces or connect External Channels to link them here, or use @SpaceName in chat.")}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <>
      <Modal
        open={open}
        className="pp-org-modal pp-project-modal"
        title={isEditing ? tr("空间设置", "Space Settings") : tr("新建空间", "New Space")}
        description={!isEditing
          ? tr(
              "按业务项目或工作门类建立干净空间：既可绑定本地代码目录，也可建纯流程空间（如我的周报），需要时按需只读关联其他空间或外部频道。",
              "Create a clean Space for a project or workflow (e.g. Weekly Report) with an optional folder, Wiki, and on-demand read-only links to peer Spaces or External Channels.",
            )
          : undefined}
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
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={!name.trim() || saving}
            onClick={() => { void handleSubmit(); }}
          >
            {saving ? tr("保存中…", "Saving…") : isEditing ? tr("保存", "Save") : tr("创建", "Create")}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {!isEditing && (
          <div className="pp-project-presets" role="group" aria-label={tr("常见空间场景", "Common Space templates")}>
            <div className="pp-onboard-chip-row">
              {[
                { label: tr("产品研发", "Product & Dev"), icon: "💻", color: "#2563eb", scope: "self" as const },
                { label: tr("我的周报", "Weekly Report"), icon: "📊", color: "#0f766e", scope: "linked" as const },
                { label: tr("内容创作", "Content Studio"), icon: "✍️", color: "#6d28d9", scope: "self" as const },
                { label: tr("个人学习", "Personal Study"), icon: "📚", color: "#b45309", scope: "self" as const },
              ].map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="pp-onboard-chip"
                  data-selected={name.trim() === preset.label || undefined}
                  onClick={() => {
                    autoFilledNameRef.current = null;
                    setName(preset.label);
                    setIcon(preset.icon);
                    setColor(preset.color);
                    setContextScopeMode(preset.scope);
                    requestAnimationFrame(() => nameRef.current?.focus());
                  }}
                >
                  <span aria-hidden="true">{preset.icon}</span>
                  <span>{preset.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-cwd">
            {tr("工作目录", "Working Directory")}
            <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
          </label>
          <div className="pp-project-dir-row">
            <input
              id="pp-project-cwd"
              type="text"
              className="pp-onboard-input"
              value={defaultCwd}
              placeholder={
                isEditing
                  ? tr("未绑定本地目录", "No local folder linked")
                  : tr("选择本地文件夹，自动填入名称", "Select a local folder to auto-fill the name")
              }
              onChange={(e) => applyCwdChange(e.target.value, { fromPicker: false })}
            />
            <button
              type="button"
              className="pp-org-ghost-btn pp-project-dir-btn"
              disabled={pickingDir !== null || saving}
              onClick={() => { void handlePickDirectory("cwd"); }}
            >
              {pickingDir === "cwd" ? tr("选择中…", "Selecting…") : tr("选择目录", "Choose Folder")}
            </button>
          </div>
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-name">
            {tr("名称", "Name")}
          </label>
          <div className="pp-project-name-row">
            <div className="pp-project-color-anchor">
              <Tooltip
                content={tr("更换颜色", "Change color")}
                placement="up"
                delay="instant"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    ref={colorTriggerRef}
                    type="button"
                    className="pp-project-color-trigger"
                    aria-label={tr("选择项目颜色", "Choose project color")}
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
                    aria-label={tr("选择项目颜色", "Choose project color")}
                    style={{ top: colorPopoverPos.top, left: colorPopoverPos.left }}
                  >
                    <div className="pp-project-swatches-grid" role="radiogroup" aria-label={tr("预设项目色标", "Preset project colors")}>
                      {PROJECT_COLORS.map((swatch) => {
                        const selected = normalizedColor === swatch.hex;
                        const swatchLabel = tr(swatch.label, PROJECT_COLOR_EN_BY_HEX[swatch.hex] ?? swatch.label);
                        return (
                          <Tooltip key={swatch.hex} content={swatchLabel} placement="up" delay="instant" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              aria-label={swatchLabel}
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
                        content={
                          isCustomColor
                            ? tr("自定义颜色 ({color})", "Custom color ({color})", { color: normalizedColor.toUpperCase() })
                            : tr("自定义颜色", "Custom color")
                        }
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
                              aria-label={tr("自定义项目颜色", "Custom project color")}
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
              placeholder={tr("例如：Keyline、superun", "e.g., Keyline, superun")}
              onChange={(e) => {
                autoFilledNameRef.current = null;
                setName(e.target.value);
              }}
            />
          </div>
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label">
            {tr("空间图标", "Space Icon")}
          </label>
          <div className="pp-onboard-chip-row">
            {SPACE_ICONS.map((ic) => (
              <button
                key={ic}
                type="button"
                className="pp-onboard-chip"
                data-selected={icon === ic || undefined}
                style={{ minWidth: 34, justifyContent: "center", paddingInline: 8 }}
                onClick={() => setIcon(ic)}
              >
                {ic}
              </button>
            ))}
          </div>
        </div>

        {renderContextScopeField()}

        {isEditing && project && (onOpenWiki || onBootstrapProject) && (
          <div className="pp-project-wiki-callout">
            <div className="pp-project-wiki-callout-copy">
              <span className="pp-project-wiki-callout-title">{tr("空间资料库", "Space Knowledge Base")}</span>
              <span className="pp-project-wiki-callout-sub">{tr("AGENTS.md 规范与文档型 Wiki", "AGENTS.md guidelines & document Wiki")}</span>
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
                  {tr("AI 梳理", "AI Organize")}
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
                  {tr("打开 →", "Open →")}
                </button>
              )}
            </div>
          </div>
        )}

        {!isEditing && activeAgents.length > 0 && (
          <div className="pp-project-bootstrap-card">
            <div className="pp-project-bootstrap-copy">
              <span className="pp-project-bootstrap-title">{tr("AI 自动初始化", "AI Auto-Initialize")}</span>
              <span className="pp-project-bootstrap-sub">
                {tr("自动了解空间目录内容、生成规范与初始 Wiki", "Automatically analyze the Space folder, generate guidelines, and initialize Wiki")}
              </span>
            </div>
            <Switch
              checked={runBootstrap}
              aria-label={tr("AI 自动初始化", "AI Auto-Initialize")}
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
            <span>{tr("更多设置", "More Settings")}</span>
          </button>

          {showMore && (
            <div className="pp-project-advanced-body">
              {renderSpaceRuntimeField()}

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-wiki-dir">
                  {tr("Wiki 存放目录", "Wiki Directory")}
                  <span className="pp-onboard-optional">{tr("默认独立托管，不污染原仓库", "Managed separately by default to keep your repo clean")}</span>
                </label>
                <div className="pp-project-dir-row">
                  <input
                    id="pp-project-wiki-dir"
                    type="text"
                    className="pp-onboard-input"
                    value={wikiDir}
                    placeholder={tr("留空使用 Keyline 托管目录", "Leave blank to use Keyline's managed folder")}
                    onChange={(e) => setWikiDir(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pp-org-ghost-btn pp-project-dir-btn"
                    disabled={pickingDir !== null || saving}
                    onClick={() => { void handlePickDirectory("wiki"); }}
                  >
                    {pickingDir === "wiki" ? tr("选择中…", "Selecting…") : tr("选择目录", "Choose Folder")}
                  </button>
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-ref-paths">
                  {tr("参考目录 / 文档路径", "Reference Folders / Doc Paths")}
                  <span className="pp-onboard-optional">{tr("选填 · 每行一个", "Optional · One per line")}</span>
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
                  {tr("关联网址", "Linked URLs")}
                  <span className="pp-onboard-optional">
                    {tr(
                      "选填 · 打开这些网页时，闪派会自动优先推荐本项目的快捷指令",
                      "Optional · Quick Dispatch prioritizes this project's Quick Actions when these pages are open",
                    )}
                  </span>
                </label>
                <textarea
                  id="pp-project-context-urls"
                  className="pp-onboard-textarea"
                  rows={2}
                  value={contextUrlsText}
                  placeholder={"git.example.org/your-org/your-repo\ndocs.example.org/..."}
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
                <span>{tr("执行后端（容器 / 远程 SSH）", "Execution Backend (Container / Remote SSH)")}</span>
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
                        .then((res) => setBackendProbeMsg(res.message || (res.available ? tr("可用", "Available") : tr("不可用", "Unavailable"))))
                        .catch((err) => setBackendProbeMsg(err instanceof Error ? err.message : String(err)))
                        .finally(() => setProbingBackend(false));
                    }}
                  >
                    {probingBackend ? tr("探测中…", "Checking…") : tr("探测环境", "Check Environment")}
                  </button>
                )}
              </div>
              <CapsuleSelect
                className="pp-onboard-select"
                variant="compact"
                selectedLabel={activeBackend?.label || tr("本机进程（默认）", "Local Process (Default)")}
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
                    {project.archived ? tr("恢复此项目", "Restore This Project") : tr("归档此项目", "Archive This Project")}
                  </span>
                  <span className="pp-org-danger-sub">
                    {project.archived
                      ? tr("移回活跃项目列表，相关已完成任务重新纳入全部任务视图", "Move back to active projects and show completed tasks in All Tasks again")
                      : tr("项目结项后收起至「已归档」，保留全部历史任务与交付记录", "Move completed project to Archived while keeping all task history and deliverables")}
                  </span>
                </div>
                <button
                  type="button"
                  className="pp-project-archive-btn"
                  disabled={saving}
                  onClick={() => setConfirmAction("archive")}
                >
                  {project.archived ? tr("取消归档", "Unarchive") : tr("归档项目", "Archive Project")}
                </button>
              </div>
            )}

            {onDelete && (
              <div className="pp-org-danger-row pp-project-delete-row">
                <div className="pp-org-danger-copy">
                  <span className="pp-org-danger-title">{tr("删除此项目", "Delete This Project")}</span>
                  <span className="pp-org-danger-sub">
                    {tr(
                      "仅移除项目本身，名下任务、自动化与快捷指令将保留并解除关联",
                      "Removes only the project itself. Tasks, automations, and Quick Actions are kept and unlinked",
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  className="pp-org-danger-outline-btn"
                  disabled={saving}
                  onClick={() => setConfirmAction("delete")}
                >
                  {tr("删除项目", "Delete Project")}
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
          title={
            project.archived
              ? tr("恢复项目「{name}」？", 'Restore project "{name}"?', { name: project.name })
              : tr("归档项目「{name}」？", 'Archive project "{name}"?', { name: project.name })
          }
          description={
            project.archived
              ? tr(
                "恢复后该项目将重新回到侧边栏活跃项目列表，关联的历史任务与资料库恢复常规展示。",
                "Once restored, this project returns to active projects in the sidebar, and its task history and knowledge base will be visible again.",
              )
              : tr(
                "归档后该项目会从侧边栏活跃列表收起至「已归档」，后续随时可以恢复。",
                'Once archived, this project moves from active projects to "Archived" in the sidebar. You can restore it anytime.',
              )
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
                {tr("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="pp-onboard-primary-btn pp-org-save-btn"
                disabled={saving}
                onClick={() => { void handleArchiveToggle(); }}
              >
                {saving
                  ? (project.archived ? tr("恢复中…", "Restoring…") : tr("归档中…", "Archiving…"))
                  : (project.archived ? tr("确认恢复", "Confirm Restore") : tr("确认归档", "Confirm Archive"))}
              </button>
            </div>
          )}
        >
          <ul className="pp-project-confirm-notes">
            {project.archived ? (
              <>
                <li>{tr("项目会重新显示在左侧活跃项目列表中，并可再次用于新建任务归类。", "The project will reappear in the active projects list in the sidebar and can be assigned to new tasks again.")}</li>
                <li>{tr("原有的历史任务、项目快捷指令、自动化规则与项目资料库保持不变并恢复可见。", "Existing tasks, project Quick Actions, automation rules, and the project knowledge base remain intact and become visible again.")}</li>
              </>
            ) : (
              <>
                <li>{tr("历史任务、对话记录与交付产物会完整保留，不会删除任何数据。", "Task history, conversations, and deliverables are fully preserved—no data will be deleted.")}</li>
                <li>{tr("项目资料库（AGENTS.md 与 Wiki）及绑定的本地目录不受影响。", "The project knowledge base (AGENTS.md and Wiki) and linked local folder remain unaffected.")}</li>
                <li>{tr("项目快捷指令会从日常工作入口收起，恢复项目后可继续使用。", "Project Quick Actions are hidden from everyday entry points until the project is restored.")}</li>
                <li>{tr("已完成的归档项目任务默认不再显示在「全部任务」中，恢复后即重新可见。", 'Completed tasks in archived projects are hidden from "All Tasks" by default and reappear once restored.')}</li>
              </>
            )}
          </ul>
        </Modal>
      )}

      {isEditing && project && (
        <Modal
          open={open && confirmAction === "delete"}
          className="pp-org-modal pp-org-modal-confirm"
          title={tr("删除项目「{name}」？", 'Delete project "{name}"?', { name: project.name })}
          description={isEn ? (
            <>
              This action{" "}
              <span className="pp-org-danger-em">cannot be undone</span>
              . The project entry and its search index will be permanently removed. Please review the impact below:
            </>
          ) : (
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
                {tr("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="pp-org-danger-btn pp-org-danger-btn-lg"
                disabled={!deleteNameMatched || saving}
                onClick={() => { void handleConfirmDelete(); }}
              >
                {saving ? tr("删除中…", "Deleting…") : tr("确认删除", "Confirm Delete")}
              </button>
            </div>
          )}
        >
          <form className="pp-org-modal-form" onSubmit={(e) => { void handleConfirmDelete(e); }}>
            <ul className="pp-project-confirm-notes pp-project-confirm-notes-danger">
              <li>
                <strong>{tr("将被移除：", "Will be removed: ")}</strong>
                {tr(
                  "空间本身、色标与默认目录 / 默认引擎配置，以及空间资料库的全文搜索索引。",
                  "The Space itself, its color tag, default folder / default engine settings, and the full-text search index of the Space knowledge base.",
                )}
              </li>
              <li>
                <strong>{tr("将会保留：", "Will be kept: ")}</strong>
                {tr(
                  "名下的历史任务、定时规则与文件夹监听将取消关联并移至「未分类」，项目快捷指令将保留并移至全局通用。",
                  'Associated tasks, scheduled rules, and folder watchers will be unlinked and moved to "Uncategorized". Project Quick Actions will be kept and moved to global.',
                )}
              </li>
              <li>
                <strong>{tr("本地文件安全：", "Local files are safe: ")}</strong>
                {tr(
                  "绑定的本地工作目录与磁盘上的 AGENTS.md / Wiki 文件不会被自动清理。",
                  "Your linked local working directory and AGENTS.md / Wiki files on disk will not be deleted.",
                )}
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
                <span className="pp-project-confirm-dir-tag">{tr("本地目录将保留", "Local folder will be kept")}</span>
              </div>
            )}

            <div className="pp-onboard-field">
              <label className="pp-onboard-label pp-org-confirm-label" htmlFor="pp-delete-project-confirm-input">
                {isEn ? (
                  <>
                    <span>Type the project name</span>
                    <span className="pp-org-confirm-target">{project.name}</span>
                    <span>to confirm deletion</span>
                  </>
                ) : (
                  <>
                    <span>请输入项目名称</span>
                    <span className="pp-org-confirm-target">{project.name}</span>
                    <span>以确认删除</span>
                  </>
                )}
              </label>
              <input
                id="pp-delete-project-confirm-input"
                ref={deleteInputRef}
                type="text"
                autoComplete="off"
                spellCheck={false}
                className="pp-onboard-input pp-org-confirm-input"
                value={deleteNameInput}
                placeholder={tr("输入「{name}」", 'Type "{name}"', { name: project.name })}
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
