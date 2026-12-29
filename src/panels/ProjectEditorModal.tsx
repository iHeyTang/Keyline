import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CapsuleSelect, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import {
  normalizeReasoningEffort,
  type ActiveSpacePeerCall,
  type AgentProfile,
  type ExternalChannelLink,
  type ReasoningEffortLevel,
  type RuntimeProviderRecord,
  type SpaceDeviceBinding,
  type SpacePeerAuditLogRecord,
  type SpacePeerNodeSummary,
  type SpacePeerQueuedJob,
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
  canToggleLocalRemoteExec,
  formatPeerAuditVerdictLabel,
  formatPeerNodeOsLabel,
  formatPeerQueueStatusLabel,
  formatSpacePeerSummaryLabel,
  hasMultiDeviceSpacePeers,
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
  const [wikiDir, setWikiDir] = useState("");
  const [referencePathsText, setReferencePathsText] = useState("");
  const [contextUrlsText, setContextUrlsText] = useState("");
  const [color, setColor] = useState<string>(DEFAULT_PROJECT_COLOR);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [contextScopeMode, setContextScopeMode] = useState<"self" | "linked">("self");
  const [linkedProjectIds, setLinkedProjectIds] = useState<string[]>([]);
  const [linkedChannelIds, setLinkedChannelIds] = useState<string[]>([]);
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const [sharedCustomSkills, setSharedCustomSkills] = useState<Array<{ id: string; name: string; description: string; enabled: boolean }>>([]);
  const [spaceLocalSkills, setSpaceLocalSkills] = useState<Array<{ id: string; name: string; description: string; fileCount: number }>>([]);
  const [peerNodes, setPeerNodes] = useState<SpacePeerNodeSummary[]>([]);
  const [allowRemoteExec, setAllowRemoteExec] = useState(false);
  const [remoteExecBusy, setRemoteExecBusy] = useState(false);
  const [resetKeyDeviceId, setResetKeyDeviceId] = useState<string | null>(null);
  const [peerQueuedJobs, setPeerQueuedJobs] = useState<SpacePeerQueuedJob[]>([]);
  const [peerAuditLogs, setPeerAuditLogs] = useState<SpacePeerAuditLogRecord[]>([]);
  const [activePeerCalls, setActivePeerCalls] = useState<ActiveSpacePeerCall[]>([]);
  const [showPeerDetails, setShowPeerDetails] = useState(false);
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
      setWikiDir(project.wikiDir ?? "");
      setReferencePathsText((project.referencePaths ?? []).join("\n"));
      setContextUrlsText((project.contextUrls ?? []).join("\n"));
      setColor(normalizeProjectColor(project.color));
      setDefaultCwd(project.defaultCwd ?? "");
      setContextScopeMode(project.contextScopeMode === "linked" ? "linked" : "self");
      setLinkedProjectIds([...(project.linkedProjectIds ?? [])]);
      setLinkedChannelIds([...(project.linkedChannelIds ?? [])]);
      setSkillIds([...(project.skillIds ?? [])]);
      setRuntimeProviderId(project.runtimeProviderId ?? "");
      setRuntimeModel(typeof project.runtimeOverride?.model === "string" ? project.runtimeOverride.model : "");
      setRuntimeReasoningEffort(normalizeReasoningEffort(project.runtimeOverride?.reasoningEffort) ?? "");
      setRunBootstrap(false);
      setShowMore(Boolean(
        project.wikiDir?.trim()
        || project.runtimeProviderId?.trim()
        || (project.referencePaths?.length ?? 0) > 0
        || (project.contextUrls?.length ?? 0) > 0
        || (project.skillIds?.length ?? 0) > 0,
      ));
    } else {
      setName("");
      setWikiDir("");
      setReferencePathsText("");
      setContextUrlsText("");
      setColor(pickNextProjectColor(existingColorsRef.current));
      setDefaultCwd("");
      setContextScopeMode("self");
      setLinkedProjectIds([]);
      setLinkedChannelIds([]);
      setSkillIds([]);
      setSpaceLocalSkills([]);
      setPeerNodes([]);
      setAllowRemoteExec(false);
      setPeerQueuedJobs([]);
      setPeerAuditLogs([]);
      setActivePeerCalls([]);
      setShowPeerDetails(false);
      setRuntimeProviderId("");
      setRuntimeModel("");
      setRuntimeReasoningEffort("");
      setRunBootstrap(activeAgents.length > 0);
      setShowMore(false);
    }
    setColorPickerOpen(false);
    setColorPopoverPos(null);
    setShowPeerDetails(false);
    autoFilledNameRef.current = null;
    setConfirmAction(null);
    setDeleteNameInput("");
    setBackendProbeMsg(null);
    setSaving(false);
    requestAnimationFrame(() => nameRef.current?.focus());

    // Load organic plugin project settings, installed ExecutionBackends, shared custom skills & space device bindings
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
      invoke<Array<{ id: string; name: string; description: string; enabled: boolean; source: string }>>("agent_workspace_rpc", {
        method: "skills_list",
        args: project?.id ? { projectId: project.id } : {},
      }).catch(() => []),
      project?.id
        ? invoke<{
            localBinding: SpaceDeviceBinding | null;
            peerNodes: SpacePeerNodeSummary[];
            spaceLocalSkills: Array<{ id: string; name: string; description: string; fileCount: number }>;
            auditLogs?: SpacePeerAuditLogRecord[];
            queuedJobs?: SpacePeerQueuedJob[];
            activePeerCalls?: ActiveSpacePeerCall[];
          }>("agent_workspace_rpc", {
            method: "space_device_bindings_get",
            args: { projectId: project.id },
          }).catch(() => null)
        : Promise.resolve(null),
    ]).then(([backends, binding, sections, allSkills, spaceBindingInfo]) => {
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
      const customList = Array.isArray(allSkills)
        ? allSkills
            .filter((s) => s && s.source === "custom")
            .map((s) => ({ id: s.id, name: s.name || s.id, description: s.description || "", enabled: Boolean(s.enabled) }))
            .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
        : [];
      setSharedCustomSkills(customList);
      if (spaceBindingInfo) {
        setPeerNodes(Array.isArray(spaceBindingInfo.peerNodes) ? spaceBindingInfo.peerNodes : []);
        setSpaceLocalSkills(Array.isArray(spaceBindingInfo.spaceLocalSkills) ? spaceBindingInfo.spaceLocalSkills : []);
        setPeerAuditLogs(Array.isArray(spaceBindingInfo.auditLogs) ? spaceBindingInfo.auditLogs : []);
        setPeerQueuedJobs(Array.isArray(spaceBindingInfo.queuedJobs) ? spaceBindingInfo.queuedJobs : []);
        setActivePeerCalls(Array.isArray(spaceBindingInfo.activePeerCalls) ? spaceBindingInfo.activePeerCalls : []);
        if (spaceBindingInfo.localBinding) {
          setAllowRemoteExec(Boolean(spaceBindingInfo.localBinding.allowRemoteExec));
          if (spaceBindingInfo.localBinding.localCwd !== undefined) {
            setDefaultCwd(spaceBindingInfo.localBinding.localCwd ?? "");
          }
          if (spaceBindingInfo.localBinding.localWikiDir !== undefined) {
            setWikiDir(spaceBindingInfo.localBinding.localWikiDir ?? "");
          }
          if (spaceBindingInfo.localBinding.localReferencePaths !== undefined) {
            setReferencePathsText((spaceBindingInfo.localBinding.localReferencePaths ?? []).join("\n"));
          }
        } else {
          setAllowRemoteExec(false);
        }
      } else {
        setPeerNodes([]);
        setSpaceLocalSkills([]);
        setAllowRemoteExec(false);
        setPeerAuditLogs([]);
        setPeerQueuedJobs([]);
        setActivePeerCalls([]);
      }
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

  const primaryPartner = useMemo(
    () => agents.find((a) => !a.archived) ?? agents[0] ?? null,
    [agents],
  );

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
          icon: project ? (project.icon ?? "") : "",
          wikiDir: wikiDir.trim() || null,
          referencePaths,
          contextUrls,
          skillIds,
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

  const toggleSpaceSkill = (skillId: string) => {
    setSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
    );
  };

  const peerDetailsSummary = formatSpacePeerSummaryLabel({
    peerNodes,
    queuedCount: peerQueuedJobs.filter((j) => j.status === "queued" || j.status === "dispatching" || j.status === "running").length,
    auditCount: peerAuditLogs.length,
  });
  const showPeerDetailsToggle = isEditing && (
    hasMultiDeviceSpacePeers(peerNodes)
    || peerQueuedJobs.length > 0
    || peerAuditLogs.length > 0
  );

  const handleToggleAllowRemoteExec = async (next: boolean) => {
    if (!project?.id || remoteExecBusy) return;
    if (next && !canToggleLocalRemoteExec(defaultCwd)) return;
    setRemoteExecBusy(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "space_device_binding_update",
        args: {
          projectId: project.id,
          localCwd: defaultCwd.trim() || null,
          allowRemoteExec: next,
        },
      });
      setAllowRemoteExec(next);
      setPeerNodes((prev) => prev.map((n) => (n.isCurrentDevice ? { ...n, allowRemoteExec: next } : n)));
    } finally {
      setRemoteExecBusy(false);
    }
  };

  const handleSpaceEmergencyStop = async () => {
    if (!project?.id || remoteExecBusy) return;
    setRemoteExecBusy(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "space_peer_emergency_stop",
        args: { projectId: project.id, disableRemoteExec: true },
      });
      setAllowRemoteExec(false);
      setActivePeerCalls([]);
      setPeerNodes((prev) => prev.map((n) => (n.isCurrentDevice ? { ...n, allowRemoteExec: false } : n)));
    } finally {
      setRemoteExecBusy(false);
    }
  };

  const handleCancelQueuedJob = async (jobId: string) => {
    try {
      await invoke("agent_workspace_rpc", {
        method: "space_peer_queue_cancel",
        args: { jobId },
      });
      setPeerQueuedJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, status: "cancelled" } : j)));
    } catch {
      // ignore
    }
  };

  const handleResetTrustedPeerKey = async (deviceId: string) => {
    if (!deviceId || resetKeyDeviceId) return;
    setResetKeyDeviceId(deviceId);
    try {
      await invoke("agent_workspace_rpc", {
        method: "space_peer_reset_trusted_key",
        args: { deviceId },
      });
    } catch {
      // ignore
    } finally {
      setTimeout(() => setResetKeyDeviceId((cur) => (cur === deviceId ? null : cur)), 1_200);
    }
  };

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
        {tr("参考范围", "Reference Scope")}
        <span className="pp-onboard-optional">{tr("跨来源只读", "Read-only across sources")}</span>
      </label>
      <div className="pp-onboard-chip-row" role="radiogroup" aria-label={tr("参考范围", "Reference Scope")}>
        <button
          type="button"
          role="radio"
          aria-checked={contextScopeMode === "self"}
          className="pp-onboard-chip"
          data-selected={contextScopeMode === "self" || undefined}
          onClick={() => setContextScopeMode("self")}
        >
          <span>{tr("仅当前空间", "This Space only")}</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={contextScopeMode === "linked"}
          className="pp-onboard-chip"
          data-selected={contextScopeMode === "linked" || undefined}
          onClick={() => setContextScopeMode("linked")}
        >
          <span>{tr("关联其他来源", "Link other sources")}</span>
        </button>
      </div>
      {contextScopeMode === "linked" && (
        <div className="pp-space-linked-picker">
          {peerSpaces.length > 0 && (
            <div className="pp-space-linked-group">
              <div className="pp-onboard-optional">
                {tr("其他空间", "Other Spaces")}
              </div>
              <div className="pp-onboard-chip-row">
                {peerSpaces.map((sp) => {
                  const checked = linkedProjectIds.includes(sp.id);
                  return (
                    <button
                      key={sp.id}
                      type="button"
                      className="pp-onboard-chip pp-space-linked-chip"
                      aria-pressed={checked}
                      data-selected={checked || undefined}
                      onClick={() => toggleLinkedProject(sp.id)}
                    >
                      <span
                        className="pp-space-linked-dot"
                        style={{ background: normalizeProjectColor(sp.color) }}
                        aria-hidden="true"
                      />
                      <span className="pp-space-linked-label">{sp.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {externalChannels.length > 0 && (
            <div className="pp-space-linked-group">
              <div className="pp-onboard-optional">
                {tr("外部频道", "External Channels")}
              </div>
              <div className="pp-onboard-chip-row">
                {externalChannels.map((ch) => {
                  const checked = linkedChannelIds.includes(ch.channelId);
                  return (
                    <button
                      key={ch.channelId}
                      type="button"
                      className="pp-onboard-chip pp-space-linked-chip"
                      aria-pressed={checked}
                      data-selected={checked || undefined}
                      onClick={() => toggleLinkedChannel(ch.channelId)}
                    >
                      <span className="pp-space-linked-label">{ch.externalTitle || ch.externalChatId}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {peerSpaces.length === 0 && externalChannels.length === 0 && (
            <div className="pp-onboard-optional">
              {tr("暂无可关联的其他空间或外部频道，也可在对话中用 @空间名 临时引用。", "No other Spaces or External Channels yet. You can also mention @SpaceName in chat.")}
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
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pp-project-cwd">
            {tr("本机工作目录", "Local Working Directory")}
            <span className="pp-onboard-optional">
              {isEditing
                ? tr("选填 · 仅本机生效，不同步路径", "Optional · This device only, path not synced")
                : tr("选填 · 仅本机生效", "Optional · This device only")}
            </span>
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

        {isEditing && activePeerCalls.length > 0 && (
          <div className="pp-space-peer-main-alert" role="status">
            <span className="pp-space-peer-active-pulse" aria-hidden="true" />
            <span className="pp-space-peer-inline-active-text">
              {tr("当前有 {count} 个跨设备协同调用正在执行", "{count} remote peer call(s) running", { count: activePeerCalls.length })}
            </span>
            <button
              type="button"
              className="pp-space-peer-kill-btn pp-space-peer-kill-btn-sm"
              disabled={remoteExecBusy}
              onClick={() => { void handleSpaceEmergencyStop(); }}
            >
              {tr("立即熔断", "Abort & Disable")}
            </button>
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

              {renderSpaceRuntimeField()}

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="pp-project-wiki-dir">
                  {tr("自定义资料库目录", "Custom Wiki Directory")}
                  <span className="pp-onboard-optional">
                    {tr("默认独立托管 · 仅本机生效，不同步路径", "Managed by default · This device only, path not synced")}
                  </span>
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
                  {tr("外部参考目录 / 文档路径", "External Reference Folders / Doc Paths")}
                  <span className="pp-onboard-optional">
                    {tr("选填 · 每行一个 · 仅本机生效，不同步路径", "Optional · One per line · This device only, path not synced")}
                  </span>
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

              {(sharedCustomSkills.length > 0 || spaceLocalSkills.length > 0) && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    {tr("空间专属技能", "Space-Scoped Skills")}
                    <span className="pp-onboard-optional">
                      {tr("选填 · 勾选后仅在当前空间生效", "Optional · Active only in this Space")}
                    </span>
                  </label>
                  {sharedCustomSkills.length > 0 && (
                    <div className="pp-onboard-chip-row" role="group" aria-label={tr("空间专属技能", "Space-Scoped Skills")}>
                      {sharedCustomSkills.map((sk) => {
                        const checked = skillIds.includes(sk.id);
                        return (
                          <button
                            key={sk.id}
                            type="button"
                            className="pp-onboard-chip pp-space-linked-chip"
                            aria-pressed={checked}
                            data-selected={checked || undefined}
                            title={sk.description || sk.id}
                            onClick={() => toggleSpaceSkill(sk.id)}
                          >
                            <span className="pp-space-linked-label">{sk.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {spaceLocalSkills.length > 0 && (
                    <div className="pp-space-local-skills-box">
                      <div className="pp-space-local-skills-head">
                        <span>{tr("本目录自动发现（.agents/skills/）", "Auto-detected in folder (.agents/skills/)")}</span>
                        <span className="pp-space-peer-badge">{tr("只读", "Read-only")}</span>
                      </div>
                      <div className="pp-space-local-skills-list">
                        {spaceLocalSkills.map((localSk) => (
                          <span key={localSk.id} className="pp-space-peer-tool-tag" title={localSk.description}>
                            {localSk.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {isEditing && (
                <div className="pp-space-remote-toggle-card">
                  <div className="pp-space-remote-toggle-row">
                    <div className="pp-space-remote-toggle-copy">
                      <span className="pp-space-remote-toggle-title">
                        {tr("允许同空间可信设备远程协同执行", "Allow Same-Space Peer Remote Execution")}
                      </span>
                      <span className="pp-space-remote-toggle-desc">
                        {canToggleLocalRemoteExec(defaultCwd)
                          ? tr(
                              "本空间目录内受控执行，经端到端验签与高危审批，支持一键熔断。",
                              "Controlled execution inside this Space folder with E2E signing, approval gates, and instant abort.",
                            )
                          : tr(
                              "请先为本机绑定工作目录，再开启跨设备协同授权。",
                              "Bind a local working directory on this device before enabling remote execution.",
                            )}
                      </span>
                    </div>
                    <Switch
                      checked={allowRemoteExec}
                      disabled={remoteExecBusy || (!allowRemoteExec && !canToggleLocalRemoteExec(defaultCwd))}
                      aria-label={tr("允许同空间可信设备远程协同执行", "Allow Same-Space Peer Remote Execution")}
                      onChange={(event) => { void handleToggleAllowRemoteExec(event.target.checked); }}
                    />
                  </div>

                  {showPeerDetailsToggle && (
                    <div className="pp-space-peer-details-wrap">
                      <button
                        type="button"
                        className="pp-space-peer-details-toggle"
                        aria-expanded={showPeerDetails}
                        onClick={() => setShowPeerDetails((v) => !v)}
                      >
                        <svg
                          width="9"
                          height="9"
                          viewBox="0 0 12 12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          style={{ transform: showPeerDetails ? "rotate(90deg)" : undefined, transition: "transform 120ms ease", flex: "none" }}
                          aria-hidden="true"
                        >
                          <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                        </svg>
                        <span className="pp-space-peer-details-toggle-label">
                          {tr("协同明细", "Collaboration Details")}
                        </span>
                        {peerDetailsSummary && (
                          <span className="pp-space-peer-details-summary">{peerDetailsSummary}</span>
                        )}
                      </button>

                      {showPeerDetails && (
                        <div className="pp-space-peer-details-body">
                          {hasMultiDeviceSpacePeers(peerNodes) && (
                            <div className="pp-space-peer-subsection">
                              <div className="pp-space-peer-subhead">
                                <span>{tr("关联设备", "Linked Devices")}</span>
                              </div>
                              <div className="pp-space-peer-sublist">
                                {peerNodes.map((node) => (
                                  <div
                                    key={node.deviceId}
                                    className="pp-space-peer-compact-row"
                                    title={node.publicKeyFingerprint ? `Ed25519: ${node.publicKeyFingerprint}` : undefined}
                                  >
                                    <span
                                      className="pp-space-peer-dot"
                                      data-online={node.online || undefined}
                                      aria-hidden="true"
                                    />
                                    <span className="pp-space-peer-name">{node.deviceName}</span>
                                    {node.isCurrentDevice && (
                                      <span className="pp-space-peer-badge pp-space-peer-badge-self">{tr("本机", "This device")}</span>
                                    )}
                                    <span className="pp-space-peer-meta">{formatPeerNodeOsLabel(node.os)}</span>
                                    <span className="pp-space-peer-status">
                                      {node.online ? tr("在线", "Online") : tr("离线", "Offline")}
                                      {node.allowRemoteExec ? ` · ${tr("已授权", "Authorized")}` : ""}
                                    </span>
                                    {!node.isCurrentDevice && node.publicKeyFingerprint && (
                                      <button
                                        type="button"
                                        className="pp-space-peer-cancel-btn"
                                        title={tr("如该设备重装系统导致公钥变更，可点此重置信任记录", "Reset trusted key if this device was reinstalled")}
                                        disabled={resetKeyDeviceId === node.deviceId}
                                        onClick={() => { void handleResetTrustedPeerKey(node.deviceId); }}
                                      >
                                        {resetKeyDeviceId === node.deviceId
                                          ? tr("已重置", "Reset")
                                          : tr("重置公钥", "Reset Key")}
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {peerQueuedJobs.length > 0 && (
                            <div className="pp-space-peer-subsection">
                              <div className="pp-space-peer-subhead">
                                <span>{tr("离线待执行队列", "Offline Peer Job Queue")}</span>
                                <span className="pp-space-peers-count">{peerQueuedJobs.length}</span>
                              </div>
                              <div className="pp-space-peer-sublist">
                                {peerQueuedJobs.slice(0, 6).map((job) => (
                                  <div key={job.id} className="pp-space-peer-queue-row">
                                    <div className="pp-space-peer-queue-main">
                                      <span className="pp-space-peer-badge" data-status={job.status}>
                                        {formatPeerQueueStatusLabel(job.status)}
                                      </span>
                                      <code className="pp-space-peer-queue-cmd">
                                        {typeof job.payload.command === "string" ? job.payload.command : job.method}
                                      </code>
                                    </div>
                                    {(job.status === "queued" || job.status === "dispatching" || job.status === "running") && (
                                      <button
                                        type="button"
                                        className="pp-space-peer-cancel-btn"
                                        onClick={() => { void handleCancelQueuedJob(job.id); }}
                                      >
                                        {tr("取消", "Cancel")}
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {peerAuditLogs.length > 0 && (
                            <div className="pp-space-peer-subsection">
                              <div className="pp-space-peer-subhead">
                                <span>{tr("协同执行审计记录", "Peer Execution Audit Log")}</span>
                                <span className="pp-space-peers-count">{peerAuditLogs.length}</span>
                              </div>
                              <div className="pp-space-peer-sublist">
                                {peerAuditLogs.slice(0, 8).map((log) => (
                                  <div key={log.id} className="pp-space-peer-audit-row">
                                    <span className="pp-space-peer-badge" data-verdict={log.verdict}>
                                      {formatPeerAuditVerdictLabel(log.verdict)}
                                    </span>
                                    <span className="pp-space-peer-audit-caller">{log.callerDeviceName || log.callerDeviceId}</span>
                                    <code className="pp-space-peer-queue-cmd">{log.summary || log.method}</code>
                                    {typeof log.exitCode === "number" && (
                                      <span className="pp-space-peer-status">exit {log.exitCode}</span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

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
