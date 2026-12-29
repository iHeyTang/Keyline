import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LocalDiscoveredSkill,
  RemoteSkillBrowseResult,
  RemoteSkillCatalogEntry,
  SkillBatchSyncResult,
  SkillSyncLocalConflict,
  SkillUpdateCheckResult,
} from "../../packages/agent/protocol";
import { Button, ConfirmModal, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import { SkillPackageModal, type SkillPackageInfo } from "./SkillPackageModal";
import { CapabilityBoundaryButton } from "./CapabilityBoundaryButton";
import { useNotice } from "./FloatingNotice";
import { useI18n, tr } from "./i18n";
import { fileManagerName } from "./platform-copy";
import "../../packages/ui/modal.css";
import "./skills-manager.css";

type Skill = SkillPackageInfo;
type ImportResult = Skill | { conflict: Pick<Skill, "id" | "name"> };
type ReloadResult = { skills: Skill[]; discoveredIds: string[]; updatedIds: string[] };
type CheckUpdatesReply = SkillUpdateCheckResult & { skills: Skill[] };
type BatchSyncReply = SkillBatchSyncResult & { skills: Skill[] };
type SyncReply = Skill | SkillSyncLocalConflict;

type AddTab = "import" | "local" | "create";
type ScaffoldDir = "scripts" | "references" | "assets";
const SCAFFOLD_DIRS: readonly { id: ScaffoldDir; label: string }[] = [
  { id: "scripts", label: "scripts/" },
  { id: "references", label: "references/" },
  { id: "assets", label: "assets/" },
];

type ConfirmDialog =
  | { kind: "remove"; skill: Skill }
  | { kind: "replace-dir"; name: string; dirPath: string }
  | { kind: "replace-markdown"; name: string; markdown: string }
  | { kind: "overwrite-local"; id: string; name: string; commitMessage?: string };

export interface SkillsManagerPanelProps {
  mode: "global" | "partner";
  onDiscover?: () => void;
  focusSkillId?: string;
  onConsumeFocusSkill?: () => void;
  /** Partner mode: currently bound skill IDs on the partner draft. */
  selectedIds?: readonly string[];
  /** Partner mode: toggles a skill binding on the partner draft. */
  onToggleSelect?: (skillId: string) => void;
  /** Partner mode: clears all selected skill IDs on the partner draft. */
  onClearSelected?: () => void;
  /** Partner mode: binds a newly imported/created skill to the partner draft. */
  onBindSkill?: (skillId: string) => void;
  /** Optional callback when the shared catalog changes (import/create/remove/sync). */
  onCatalogChanged?: (skills: Skill[]) => void;
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return tr("操作失败，请稍后重试。", "Operation failed. Please try again later.");
}

export function SkillsManagerPanel({
  mode,
  onDiscover,
  focusSkillId,
  onConsumeFocusSkill,
  selectedIds = [],
  onToggleSelect,
  onClearSelected,
  onBindSkill,
  onCatalogChanged,
}: SkillsManagerPanelProps) {
  const { tr, isEn } = useI18n();
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const showNotice = useNotice();
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const [inspectSkillId, setInspectSkillId] = useState<string | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialog | null>(null);

  // Unified Add Skill Modal state
  const [addOpen, setAddOpen] = useState(false);
  const [addTab, setAddTab] = useState<AddTab>("import");
  const [addError, setAddError] = useState("");
  const [addNotice, setAddNotice] = useState("");

  // Import via Git URL state
  const [gitUrlInput, setGitUrlInput] = useState("");
  const [gitBrowsing, setGitBrowsing] = useState(false);
  const [gitResult, setGitResult] = useState<RemoteSkillBrowseResult | null>(null);
  const [installingRemoteKey, setInstallingRemoteKey] = useState<string | null>(null);

  // Local scan state
  const [localLoaded, setLocalLoaded] = useState(false);
  const [localLoading, setLocalLoading] = useState(false);
  const [localSkills, setLocalSkills] = useState<LocalDiscoveredSkill[]>([]);
  const [localQuery, setLocalQuery] = useState("");
  const [importingLocalId, setImportingLocalId] = useState<string | null>(null);

  // Create new skill state
  const [newId, setNewId] = useState("");
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newDirs, setNewDirs] = useState<ScaffoldDir[]>(["scripts", "references"]);
  const [creatingSkill, setCreatingSkill] = useState(false);

  const moreMenuRef = useRef<HTMLDivElement>(null);
  const autoCheckedRef = useRef(false);

  const applySkills = useCallback((next: Skill[]) => {
    setSkills(next);
    onCatalogChanged?.(next);
  }, [onCatalogChanged]);

  const upsertSkillInList = useCallback((saved: Skill) => {
    setSkills((prev) => {
      const current = prev ?? [];
      const next = current.some((s) => s.id === saved.id)
        ? current.map((s) => (s.id === saved.id ? saved : s))
        : [...current, saved];
      onCatalogChanged?.(next);
      return next;
    });
  }, [onCatalogChanged]);

  const loadSkills = useCallback(async () => {
    try {
      const rows = await invoke<Skill[]>("agent_skills_list");
      applySkills(Array.isArray(rows) ? rows : []);
      setError("");
      if (!autoCheckedRef.current && rows.some((s) => Boolean(s.upstream))) {
        autoCheckedRef.current = true;
        void invoke<CheckUpdatesReply>("agent_skills_check_updates", { ids: null, force: false })
          .then((res) => {
            if (Array.isArray(res.skills)) applySkills(res.skills);
          })
          .catch(() => { /* silent background check */ });
      }
    } catch (err) {
      setError(errorText(err));
    }
  }, [applySkills]);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (mode !== "global" || !focusSkillId || !skills) return;
    const skill = skills.find((item) => item.id === focusSkillId);
    if (skill) {
      setSearchQuery("");
      setInspectSkillId(skill.id);
    } else {
      showNotice(tr("本机未找到该技能，可能已移除。", "This skill is no longer installed."), { tone: "info" });
    }
    onConsumeFocusSkill?.();
  }, [mode, focusSkillId, skills, onConsumeFocusSkill, showNotice, tr]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [moreMenuOpen]);

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    showNotice("");
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
      try {
        const latest = await invoke<Skill[]>("agent_skills_list");
        applySkills(latest);
      } catch { /* keep original error */ }
    } finally {
      setBusy(false);
    }
  };

  const handleCheckUpdates = async (ids?: string[]) => {
    if (checkingUpdates || busy) return;
    setCheckingUpdates(true);
    setError("");
    showNotice("");
    try {
      const res = await invoke<CheckUpdatesReply>("agent_skills_check_updates", {
        ids: ids ?? null,
        force: true,
      });
      if (Array.isArray(res.skills)) applySkills(res.skills);
      if (res.errors.length > 0) {
        setError(tr("检查更新失败：{error}", "Failed to check for updates: {error}", { error: res.errors[0]!.error }));
      } else if (res.outdatedIds.length > 0) {
        showNotice(
          res.outdatedIds.length === 1
            ? tr("发现 {count} 个技能有新版本。", "1 skill has an update available.", { count: res.outdatedIds.length })
            : tr("发现 {count} 个技能有新版本。", "{count} skills have updates available.", { count: res.outdatedIds.length }),
          { tone: "info" },
        );
      } else if (res.checkedCount > 0) {
        showNotice(tr("所有关联仓库的技能均已是最新版本。", "All tracked skills are up to date."));
      } else {
        showNotice(tr("当前没有可追踪更新的技能。", "No skills are currently tracked for updates."), { tone: "info" });
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleSyncSingle = async (id: string, forceOverwriteLocal = false) => {
    if (syncingId || busy) return;
    setSyncingId(id);
    setError("");
    showNotice("");
    try {
      const res = await invoke<SyncReply>("agent_skill_sync_upstream", {
        id,
        forceOverwriteLocal,
      });
      if ("localConflict" in res) {
        setConfirmDialog({
          kind: "overwrite-local",
          id: res.localConflict.id,
          name: res.localConflict.name,
          commitMessage: res.localConflict.upstreamCommitMessage,
        });
        return;
      }
      upsertSkillInList(res);
      if (forceOverwriteLocal) setConfirmDialog(null);
      showNotice(tr("已更新「{name}」。", "Updated \"{name}\".", { name: res.name }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSyncingId(null);
    }
  };

  const handleSyncAll = async () => {
    await runAction(async () => {
      const res = await invoke<BatchSyncReply>("agent_skills_sync_all_upstream");
      if (Array.isArray(res.skills)) applySkills(res.skills);
      const parts: string[] = [];
      if (res.updatedIds.length > 0) {
        parts.push(
          res.updatedIds.length === 1
            ? tr("已更新 {count} 个技能", "Updated {count} skill", { count: res.updatedIds.length })
            : tr("已更新 {count} 个技能", "Updated {count} skills", { count: res.updatedIds.length }),
        );
      }
      if (res.skippedLocalModified.length > 0) {
        parts.push(
          res.skippedLocalModified.length === 1
            ? tr("跳过 {count} 个本地已修改项", "skipped {count} locally modified item", { count: res.skippedLocalModified.length })
            : tr("跳过 {count} 个本地已修改项", "skipped {count} locally modified items", { count: res.skippedLocalModified.length }),
        );
      }
      if (res.errors.length > 0) {
        setError(tr("部分更新失败：{error}", "Some updates failed: {error}", { error: res.errors[0]!.error }));
      } else if (parts.length > 0) {
        const joined = parts.join(tr("，", ", "));
        showNotice(isEn ? `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.` : `${joined}。`, {
          tone: res.skippedLocalModified.length > 0 ? "info" : "success",
        });
      }
    });
  };

  const handleReloadDisk = async () => {
    setMoreMenuOpen(false);
    await runAction(async () => {
      const res = await invoke<ReloadResult>("agent_skills_reload");
      applySkills(res.skills);
      const parts: string[] = [];
      if (res.discoveredIds.length > 0) {
        parts.push(tr("新增 {count} 个", "{count} added", { count: res.discoveredIds.length }));
      }
      if (res.updatedIds.length > 0) {
        parts.push(tr("刷新 {count} 个", "{count} refreshed", { count: res.updatedIds.length }));
      }
      showNotice(
        parts.length
          ? tr("目录已同步：{summary}。", "Directory synced: {summary}.", { summary: parts.join(tr("，", ", ")) })
          : tr("已重新读取技能目录。", "Reloaded skills directory."),
      );
    });
  };

  const handleRevealDir = async (id?: string) => {
    setMoreMenuOpen(false);
    setError("");
    try {
      await invoke("agent_skill_reveal", { id: id ?? null });
    } catch (err) {
      setError(errorText(err));
    }
  };

  // --- Add Skill Modal handlers ---
  const openAddModal = (initialTab: AddTab = "import") => {
    setAddTab(initialTab);
    setAddError("");
    setAddNotice("");
    setGitUrlInput("");
    setGitResult(null);
    setLocalQuery("");
    setNewId("");
    setNewName("");
    setNewDesc("");
    setNewBody("");
    setNewDirs(["scripts", "references"]);
    setAddOpen(true);
    if (initialTab === "local") void loadLocalSkills();
  };

  const loadLocalSkills = async () => {
    setLocalLoading(true);
    setAddError("");
    try {
      const found = await invoke<LocalDiscoveredSkill[]>("agent_skills_discover_local");
      setLocalSkills(Array.isArray(found) ? found : []);
      setLocalLoaded(true);
    } catch (err) {
      setLocalSkills([]);
      setAddError(errorText(err));
    } finally {
      setLocalLoading(false);
    }
  };

  const handlePickFolder = async () => {
    setAddError("");
    setAddNotice("");
    try {
      const dirPath = await invoke<string | null>("agent_skill_pick_folder");
      if (!dirPath) return;
      await importDirectoryPath(dirPath, false);
    } catch (err) {
      setAddError(errorText(err));
    }
  };

  const importDirectoryPath = async (dirPath: string, replace: boolean) => {
    const res = await invoke<ImportResult>("agent_skill_import_dir", { dirPath, replace });
    if ("conflict" in res) {
      setConfirmDialog({ kind: "replace-dir", name: res.conflict.name, dirPath });
      return;
    }
    upsertSkillInList(res);
    if (mode === "partner") onBindSkill?.(res.id);
    setConfirmDialog(null);
    setAddOpen(false);
    const sourceLabel = res.upstream?.kind === "skillhub" ? "SkillHub" : "GitHub";
    const warnSuffix = res.warnings?.length ? ` ${res.warnings[0]}` : "";
    showNotice(
      res.upstream
        ? tr(
          "已导入「{name}」（已自动识别 {source} 来源，后续可追踪更新）。",
          "Imported \"{name}\" ({source} source detected; updates will be tracked).",
          { name: res.name, source: sourceLabel },
        ) + warnSuffix
        : tr("已导入「{name}」。", "Imported \"{name}\".", { name: res.name }) + warnSuffix,
      res.warnings?.length ? { tone: "info" } : undefined,
    );
  };

  const handlePickSingleFile = async () => {
    setAddError("");
    setAddNotice("");
    try {
      const markdown = await invoke<string | null>("agent_skill_pick");
      if (markdown === null) return;
      await importSingleMarkdown(markdown, false);
    } catch (err) {
      setAddError(errorText(err));
    }
  };

  const importSingleMarkdown = async (markdown: string, replace: boolean) => {
    const res = await invoke<ImportResult>("agent_skill_import", { markdown, replace });
    if ("conflict" in res) {
      setConfirmDialog({ kind: "replace-markdown", name: res.conflict.name, markdown });
      return;
    }
    upsertSkillInList(res);
    if (mode === "partner") onBindSkill?.(res.id);
    setConfirmDialog(null);
    setAddOpen(false);
    const warnSuffix = res.warnings?.length ? ` ${res.warnings[0]}` : "";
    showNotice(
      tr("已导入「{name}」。", "Imported \"{name}\".", { name: res.name }) + warnSuffix,
      res.warnings?.length ? { tone: "info" } : undefined,
    );
  };

  const handleFetchGitUrl = async () => {
    const url = gitUrlInput.trim();
    if (!url || gitBrowsing) return;
    setGitBrowsing(true);
    setAddError("");
    setAddNotice("");
    try {
      const res = await invoke<RemoteSkillBrowseResult>("agent_skills_remote_browse", {
        repoUrl: url,
        refName: null,
        subpath: null,
        forceRefresh: true,
      });
      setGitResult(res);
      if (res.items.length === 0) {
        setAddError(
          res.sourceKind === "skillhub"
            ? tr("在 SkillHub 中未搜索到匹配技能，可换个关键词重试。", "No matching skills found on SkillHub. Try another keyword.")
            : tr("该仓库路径下未找到包含 SKILL.md 的技能目录。", "No skill folder containing SKILL.md was found at this repository path."),
        );
      }
    } catch (err) {
      setGitResult(null);
      setAddError(errorText(err));
    } finally {
      setGitBrowsing(false);
    }
  };

  const handleInstallRemoteEntry = async (item: RemoteSkillCatalogEntry) => {
    const key = `${item.repoUrl}:${item.subpath}`;
    if (installingRemoteKey) return;
    setInstallingRemoteKey(key);
    setAddError("");
    setAddNotice("");
    try {
      const saved = await invoke<ImportResult>("agent_skill_install_remote", {
        repoUrl: item.repoUrl,
        refName: item.ref,
        subpath: item.subpath,
        replace: true,
        license: item.license ?? null,
      });
      if ("conflict" in saved) {
        setAddError(tr("技能标识冲突：{id}", "Skill ID conflict: {id}", { id: saved.conflict.id }));
        return;
      }
      upsertSkillInList(saved);
      if (mode === "partner") onBindSkill?.(saved.id);
      setGitResult((prev) => (prev ? {
        ...prev,
        items: prev.items.map((x) => (
          x.id === item.id ? { ...x, installed: true, updateAvailable: false } : x
        )),
      } : prev));
      setAddNotice(tr("已导入「{name}」，后续将自动跟进更新。", "Imported \"{name}\". Updates will be tracked automatically.", { name: saved.name }));
    } catch (err) {
      setAddError(errorText(err));
    } finally {
      setInstallingRemoteKey(null);
    }
  };

  const handleImportLocalItem = async (item: LocalDiscoveredSkill) => {
    if (importingLocalId) return;
    setImportingLocalId(item.id);
    setAddError("");
    setAddNotice("");
    try {
      const saved = await invoke<ImportResult>("agent_skill_import_dir", {
        dirPath: item.packageDir,
        replace: true,
      });
      if (!("conflict" in saved)) {
        upsertSkillInList(saved);
        if (mode === "partner") onBindSkill?.(saved.id);
        const sourceLabel = saved.upstream?.kind === "skillhub" ? "SkillHub" : "GitHub";
        setAddNotice(
          saved.upstream
            ? tr(
              "已导入「{name}」（已自动识别 {source} 来源）。",
              "Imported \"{name}\" ({source} source detected).",
              { name: saved.name, source: sourceLabel },
            )
            : tr("已导入「{name}」。", "Imported \"{name}\".", { name: saved.name }),
        );
      }
    } catch (err) {
      setAddError(errorText(err));
    } finally {
      setImportingLocalId(null);
    }
  };

  const handleCreateSkill = async () => {
    const id = newId.trim().toLowerCase();
    const description = newDesc.trim();
    const instructions = newBody.trim();
    if (!id || !description || !instructions) {
      setAddError(tr("请完整填写技能标识、简介与正文说明。", "Please fill in the skill ID, summary, and instructions."));
      return;
    }
    setCreatingSkill(true);
    setAddError("");
    try {
      const saved = await invoke<ImportResult>("agent_skill_scaffold", {
        id,
        name: newName.trim() || null,
        description,
        instructions,
        includeDirs: newDirs,
        replace: true,
      });
      if ("conflict" in saved) {
        setAddError(tr("已存在同标识技能：{id}", "A skill with this ID already exists: {id}", { id: saved.conflict.id }));
        return;
      }
      upsertSkillInList(saved);
      if (mode === "partner") onBindSkill?.(saved.id);
      setAddOpen(false);
      showNotice(tr("已创建技能「{name}」。", "Created skill \"{name}\".", { name: saved.name }));
    } catch (err) {
      setAddError(errorText(err));
    } finally {
      setCreatingSkill(false);
    }
  };

  // --- Derived views ---
  const visibleSkills = useMemo(() => {
    const all = skills ?? [];
    return mode === "partner" ? all.filter((s) => s.enabled) : all;
  }, [skills, mode]);

  const filteredSkills = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return visibleSkills;
    return visibleSkills.filter((s) => (
      s.id.toLowerCase().includes(q)
      || s.name.toLowerCase().includes(q)
      || s.description.toLowerCase().includes(q)
    ));
  }, [visibleSkills, searchQuery]);

  const customSkills = useMemo(
    () => filteredSkills.filter((s) => s.source === "custom"),
    [filteredSkills],
  );
  const systemBuiltinSkills = useMemo(
    () => filteredSkills.filter((s) => s.source === "builtin"),
    [filteredSkills],
  );
  const selectableVisibleSkills = useMemo(
    () => visibleSkills.filter((s) => s.source !== "builtin"),
    [visibleSkills],
  );

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedVisibleCount = useMemo(
    () => selectableVisibleSkills.filter((s) => selectedSet.has(s.id)).length,
    [selectableVisibleSkills, selectedSet],
  );

  const installedIds = useMemo(() => new Set((skills ?? []).map((s) => s.id)), [skills]);
  const outdatedCount = useMemo(
    () => visibleSkills.filter((s) => s.upstream?.updateAvailable).length,
    [visibleSkills],
  );
  const hasTrackedSkills = useMemo(
    () => visibleSkills.some((s) => Boolean(s.upstream)),
    [visibleSkills],
  );

  const filteredLocalSkills = useMemo(() => {
    const q = localQuery.trim().toLowerCase();
    if (!q) return localSkills;
    return localSkills.filter((item) => (
      item.id.toLowerCase().includes(q)
      || item.name.toLowerCase().includes(q)
      || item.description.toLowerCase().includes(q)
    ));
  }, [localSkills, localQuery]);

  const inspectedSkill = useMemo(
    () => (inspectSkillId ? (skills ?? []).find((s) => s.id === inspectSkillId) ?? null : null),
    [skills, inspectSkillId],
  );

  const handleToggleSkill = (skill: Skill, nextEnabled: boolean) => {
    if (skill.source === "builtin") return;
    if (mode === "partner") {
      onToggleSelect?.(skill.id);
    } else {
      void runAction(async () => {
        const updated = await invoke<Skill>("agent_skill_set_enabled", { id: skill.id, enabled: nextEnabled });
        upsertSkillInList(updated);
      });
    }
  };

  const renderRow = (skill: Skill, readOnly = false) => {
    const isSystemBuiltin = readOnly || skill.source === "builtin";
    const checked = isSystemBuiltin ? true : (mode === "partner" ? selectedSet.has(skill.id) : skill.enabled);
    const upstream = skill.upstream;
    const isSyncing = syncingId === skill.id;
    const hasMultiFiles = (skill.fileCount ?? 1) > 1;
    const displayName = skill.name || skill.id;
    const avail = skill.requires ? skill.availability : undefined;
    const availBadge = avail
      ? (avail.status === "hidden"
        ? {
            cls: "skm-pill skm-pill-unavailable",
            label: tr("本机不适用", "Unavailable"),
            title: avail.reason || tr("当前设备不满足此技能运行条件", "Current device does not meet this skill's prerequisites"),
          }
        : avail.status === "reference_only"
          ? {
              cls: "skm-pill skm-pill-degraded",
              label: tr("缺依赖·仅参考", "Ref only"),
              title: avail.reason || tr("缺少可选运行依赖，仅作流程参考", "Missing optional dependencies; reference only"),
            }
          : {
              cls: "skm-pill skm-pill-ready",
              label: tr("就绪", "Ready"),
              title: tr("本机环境已满足此技能声明的全部依赖", "All declared prerequisites are satisfied on this device"),
            })
      : null;

    return (
      <div key={skill.id} className="skm-row">
        <button
          type="button"
          className="skm-row-main"
          onClick={() => setInspectSkillId(skill.id)}
          aria-label={tr("查看「{name}」技能详情", "View details for skill \"{name}\"", { name: displayName })}
          title={tr("点击查看技能说明与文件", "Click to view skill instructions and files")}
        >
          <div className="skm-row-head">
            <span className="skm-row-title">{displayName}</span>
            {hasMultiFiles && (
              <span className="skm-row-meta">{tr("{count} 个文件", "{count} files", { count: skill.fileCount })}</span>
            )}
            {availBadge && (
              <span className={availBadge.cls} title={availBadge.title}>
                {availBadge.label}
              </span>
            )}
            {skill.warnings && skill.warnings.length > 0 && (
              <span
                className="skm-pill skm-pill-warn"
                title={skill.warnings.join("；")}
              >
                {tr("路径提醒", "Path notice")}
              </span>
            )}
            {upstream?.updateAvailable && (
              <span
                className="skm-pill skm-pill-update"
                title={
                  upstream.upstreamCommitMessage
                    ? tr("最新提交：{message}", "Latest commit: {message}", { message: upstream.upstreamCommitMessage })
                    : tr("上游有新版本", "Update available upstream")
                }
              >
                {tr("有更新", "Update")}
              </span>
            )}
            {upstream?.localModified && (
              <span className="skm-pill skm-pill-warn">{tr("本地已改", "Modified")}</span>
            )}
          </div>
          {skill.description && (
            <span className="skm-row-desc" title={skill.description}>
              {skill.description}
            </span>
          )}
        </button>
        <div className="skm-row-controls">
          {!isSystemBuiltin && (
            <button
              type="button"
              className="skm-btn skm-btn-ghost"
              style={{ padding: "2px 8px", fontSize: 11.5 }}
              title={tr("将此技能打包为 .kpack 或发布到模板广场", "Package this skill as .kpack or publish to Template Marketplace")}
              onClick={() => {
                window.dispatchEvent(new CustomEvent("keyline:open-template-share", {
                  detail: { skillIds: [skill.id] },
                }));
              }}
            >
              {tr("分享", "Share")}
            </button>
          )}
          {upstream?.updateAvailable && (
            <button
              type="button"
              className="skm-update-btn"
              disabled={busy || Boolean(syncingId)}
              onClick={() => { void handleSyncSingle(skill.id, false); }}
            >
              {isSyncing ? tr("更新中…", "Updating…") : tr("更新", "Update")}
            </button>
          )}
          {isSystemBuiltin ? (
            <span className="skm-pill skm-pill-locked" title={tr("系统内置技能默认对我的伙伴开启，不可关闭或修改", "Built-in system skills are enabled by default for your Partner and cannot be disabled or modified")}>
              {tr("默认开启", "Default on")}
            </span>
          ) : (
            <Switch
              id={`skm-switch-${mode}-${skill.id}`}
              aria-label={
                mode === "partner"
                  ? tr("为伙伴启用{name}", "Enable {name} for Partner", { name: displayName })
                  : tr("启用{name}", "Enable {name}", { name: displayName })
              }
              checked={checked}
              disabled={busy}
              onChange={(event) => {
                handleToggleSkill(skill, event.target.checked);
              }}
            />
          )}
          <Tooltip content={tr("查看技能详情", "View skill details")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="skm-detail-btn"
              aria-label={tr("查看「{name}」详情", "View details for \"{name}\"", { name: displayName })}
              onClick={() => setInspectSkillId(skill.id)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m6.2 3.8 4.2 4.2-4.2 4.2" />
              </svg>
            </button>
          )} />
        </div>
      </div>
    );
  };

  if (skills === null) {
    return error ? (
      <div className="skm-state">
        <p className="skm-error" role="alert">{error}</p>
        <Button variant="text" onClick={() => { void loadSkills(); }}>{tr("重试", "Retry")}</Button>
      </div>
    ) : (
      <p className="skm-loading" role="status">{tr("正在读取技能…", "Loading skills…")}</p>
    );
  }

  return (
    <div className="skm-root">
      <div className="skm-toolbar">
        <div className="skm-toolbar-left">
          {visibleSkills.length >= 6 && (
            <input
              type="text"
              className="skm-search"
              value={searchQuery}
              placeholder={tr("搜索技能…", "Search skills…")}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          )}
          {mode === "global" && visibleSkills.length < 6 && (
            <span className="cap-guide-inline-hint">
              {tr(
                "启用后的技能（SKILL.md）会立即对伙伴生效，遇到相关任务自动按需加载或用 `/` 点名调用。",
                "Enabled skills (SKILL.md) activate immediately for your Partner—loaded automatically for relevant tasks or invoked with `/`.",
              )}
            </span>
          )}
          {mode === "partner" && (
            <div className="skm-partner-stat">
              <span className="skm-stat-text">
                {tr("已启用 {selected} / {total}", "{selected} / {total} enabled", {
                  selected: selectedVisibleCount,
                  total: selectableVisibleSkills.length,
                })}
              </span>
              {selectedVisibleCount > 0 && onClearSelected && (
                <button type="button" className="skm-link-btn" onClick={onClearSelected}>
                  {tr("清空", "Clear")}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="skm-toolbar-right">
          <CapabilityBoundaryButton current="skill" />
          {outdatedCount > 0 && (
            <button
              type="button"
              className="skm-btn skm-btn-accent"
              disabled={busy || checkingUpdates || Boolean(syncingId)}
              onClick={() => { void handleSyncAll(); }}
            >
              {tr("更新全部 ({count})", "Update all ({count})", { count: outdatedCount })}
            </button>
          )}
          {hasTrackedSkills && (
            <button
              type="button"
              className="skm-btn skm-btn-ghost"
              disabled={busy || checkingUpdates || Boolean(syncingId)}
              onClick={() => { void handleCheckUpdates(); }}
            >
              {checkingUpdates ? tr("检查中…", "Checking…") : tr("检查更新", "Check updates")}
            </button>
          )}
          <div className="skm-more-wrap" ref={moreMenuRef}>
            <Tooltip content={tr("更多技能操作", "More skill actions")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="skm-icon-btn"
                aria-label={tr("更多技能操作", "More skill actions")}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((prev) => !prev)}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3.2" cy="8" r="1.25" />
                  <circle cx="8" cy="8" r="1.25" />
                  <circle cx="12.8" cy="8" r="1.25" />
                </svg>
              </button>
            )} />
            {moreMenuOpen && (
              <div className="skm-more-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { void handleReloadDisk(); }}>
                  {tr("重新扫描目录", "Rescan directory")}
                </button>
                <button type="button" role="menuitem" onClick={() => { void handleRevealDir(); }}>
                  {tr("在{fm}中打开技能目录", "Reveal skills folder in {fm}", { fm: fileManagerName() })}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className="skm-btn skm-btn-primary"
            disabled={busy}
            onClick={() => openAddModal("import")}
          >
            {tr("+ 添加技能", "+ Add Skill")}
          </button>
        </div>
      </div>

      {error && <p className="skm-error" role="alert">{error}</p>}

      <section className="skm-section">
        <div className="skm-section-head">
          <h3>{tr("我的技能", "My Skills")}</h3>
          {customSkills.length > 0 && (
            <span className="skm-section-count">{customSkills.length}</span>
          )}
          {mode === "global" && onDiscover && (
            <button type="button" className="skm-link-btn" onClick={onDiscover}>
              {tr("去广场发现", "Browse Marketplace")}
            </button>
          )}
        </div>
        <div className="skm-card">
          {customSkills.length > 0 ? (
            customSkills.map((skill) => renderRow(skill))
          ) : searchQuery.trim() ? (
            <div className="skm-empty">
              {tr("没有匹配「{query}」的自定义技能。", "No custom skills matching \"{query}\".", { query: searchQuery.trim() })}
            </div>
          ) : (
            <div className="skm-empty">
              {tr(
                "暂无自定义技能。点击「+ 添加技能」可导入本地目录、粘贴 GitHub 链接或新建技能。",
                "No custom skills yet. Click \"+ Add Skill\" to import a local folder, paste a GitHub link, or create one.",
              )}
            </div>
          )}
        </div>
      </section>

      {systemBuiltinSkills.length > 0 && (
        <section className="skm-section skm-advanced-section">
          <button
            type="button"
            className="skm-advanced-toggle"
            aria-expanded={advancedOpen || Boolean(searchQuery.trim())}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            <svg
              className={advancedOpen || Boolean(searchQuery.trim()) ? "skm-advanced-chevron is-open" : "skm-advanced-chevron"}
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 3.5 4.5 4.5L6 12.5" />
            </svg>
            <span className="skm-advanced-title">{tr("高级", "Advanced")}</span>
            <span className="skm-section-count">{systemBuiltinSkills.length}</span>
            <span className="skm-advanced-hint">{tr("系统内置技能 · 默认对我的伙伴开启（只读预览）", "Built-in system skills · Enabled for your Partner by default (read-only)")}</span>
          </button>
          {(advancedOpen || Boolean(searchQuery.trim())) && (
            <div className="skm-card">
              {systemBuiltinSkills.map((skill) => renderRow(skill, true))}
            </div>
          )}
        </section>
      )}

      {/* Detail / Package Inspector Modal */}
      <SkillPackageModal
        skill={inspectedSkill}
        busy={busy || checkingUpdates || Boolean(syncingId)}
        enabled={
          inspectedSkill
            ? (inspectedSkill.source === "builtin"
              ? true
              : (mode === "partner" ? selectedSet.has(inspectedSkill.id) : inspectedSkill.enabled))
            : false
        }
        enabledLabel={
          inspectedSkill
            ? (inspectedSkill.source === "builtin"
              ? tr("默认开启", "Enabled by default")
              : (mode === "partner"
                ? (selectedSet.has(inspectedSkill.id) ? tr("已为伙伴启用", "Enabled for Partner") : tr("未为伙伴启用", "Not enabled for Partner"))
                : (inspectedSkill.enabled ? tr("已启用", "Enabled") : tr("未启用", "Disabled"))))
            : undefined
        }
        onToggleEnabled={
          inspectedSkill && inspectedSkill.source !== "builtin"
            ? (nextEnabled) => { handleToggleSkill(inspectedSkill, nextEnabled); }
            : undefined
        }
        onClose={() => setInspectSkillId(null)}
        onReveal={(id) => { void handleRevealDir(id); }}
        onOpenSource={(url) => {
          setError("");
          void invoke("agent_runtime_open_url", { url }).catch(() => {
            setError(tr("无法打开来源链接：{url}", "Unable to open source link: {url}", { url }));
          });
        }}
        onCheckUpdate={(id) => { void handleCheckUpdates([id]); }}
        onSyncUpstream={(id) => { void handleSyncSingle(id, false); }}
        onRemove={
          mode === "global" && inspectedSkill && inspectedSkill.source === "custom"
            ? (skill) => setConfirmDialog({ kind: "remove", skill })
            : undefined
        }
      />

      {/* Unified Add Skill Modal */}
      {addOpen && (
        <Modal
          open
          className="skm-add-modal"
          title={tr("添加技能", "Add Skill")}
          onCancel={() => !gitBrowsing && !installingRemoteKey && !creatingSkill && setAddOpen(false)}
          actions={
            addTab === "create" ? (
              <>
                <Button variant="text" disabled={creatingSkill} onClick={() => setAddOpen(false)}>
                  {tr("取消", "Cancel")}
                </Button>
                <Button
                  variant="filled"
                  disabled={creatingSkill || !newId.trim() || !newDesc.trim() || !newBody.trim()}
                  onClick={() => { void handleCreateSkill(); }}
                >
                  {creatingSkill ? tr("创建中…", "Creating…") : mode === "partner" ? tr("创建并启用", "Create & Enable") : tr("创建", "Create")}
                </Button>
              </>
            ) : (
              <Button variant="capsule" disabled={Boolean(installingRemoteKey)} onClick={() => setAddOpen(false)}>
                {tr("完成", "Done")}
              </Button>
            )
          }
        >
          <div className="skm-add-body">
            <div className="skm-seg" role="tablist" aria-label={tr("添加方式", "Add method")}>
              <button
                type="button"
                role="tab"
                aria-selected={addTab === "import"}
                className={addTab === "import" ? "skm-seg-item is-active" : "skm-seg-item"}
                onClick={() => { setAddTab("import"); setAddError(""); setAddNotice(""); }}
              >
                {tr("导入", "Import")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={addTab === "local"}
                className={addTab === "local" ? "skm-seg-item is-active" : "skm-seg-item"}
                onClick={() => {
                  setAddTab("local");
                  setAddError("");
                  setAddNotice("");
                  if (!localLoaded) void loadLocalSkills();
                }}
              >
                {tr("本机扫描", "Local Scan")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={addTab === "create"}
                className={addTab === "create" ? "skm-seg-item is-active" : "skm-seg-item"}
                onClick={() => { setAddTab("create"); setAddError(""); setAddNotice(""); }}
              >
                {tr("新建", "Create")}
              </button>
            </div>

            {addError && <p className="skm-error" role="alert">{addError}</p>}
            {addNotice && !addError && <p className="skm-notice" role="status">{addNotice}</p>}

            {addTab === "import" && (
              <div className="skm-add-stack">
                <div className="skm-add-box">
                  <div className="skm-add-box-row">
                    <div className="skm-add-box-copy">
                      <span className="skm-add-box-title">{tr("本地技能文件夹", "Local Skill Folder")}</span>
                      <span className="skm-add-box-desc">{tr("选择包含 SKILL.md 的目录，自动识别 Git 来源", "Choose a folder containing SKILL.md; Git sources are detected automatically")}</span>
                    </div>
                    <div className="skm-add-box-actions">
                      <Button variant="text" size="small" onClick={() => { void handlePickSingleFile(); }}>
                        {tr("单文件", "Single File")}
                      </Button>
                      <Button variant="capsule" size="small" onClick={() => { void handlePickFolder(); }}>
                        {tr("选择文件夹", "Choose Folder")}
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="skm-add-box">
                  <div className="skm-add-box-copy">
                    <span className="skm-add-box-title">{tr("从链接导入或搜索 SkillHub", "Import from URL or search SkillHub")}</span>
                    <span className="skm-add-box-desc">{tr("粘贴 GitHub / SkillHub 链接，或输入关键词搜索，导入后自动追踪更新", "Paste a GitHub / SkillHub link or enter keywords to search; updates are tracked automatically after import")}</span>
                  </div>
                  <form
                    className="skm-url-row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleFetchGitUrl();
                    }}
                  >
                    <input
                      type="text"
                      className="skm-input skm-input-mono"
                      value={gitUrlInput}
                      placeholder={tr("粘贴 GitHub / SkillHub 链接，或输入关键词搜 SkillHub…", "Paste GitHub / SkillHub URL or search SkillHub…")}
                      onChange={(e) => setGitUrlInput(e.target.value)}
                    />
                    <Button
                      type="submit"
                      variant="capsule"
                      size="small"
                      disabled={gitBrowsing || !gitUrlInput.trim()}
                    >
                      {gitBrowsing ? tr("查找中…", "Searching…") : tr("查找", "Search")}
                    </Button>
                  </form>

                  {gitResult && gitResult.items.length > 0 && (
                    <div className="skm-sublist">
                      {gitResult.items.map((item) => {
                        const key = `${item.repoUrl}:${item.subpath}`;
                        const installing = installingRemoteKey === key;
                        return (
                          <div key={key} className="skm-sublist-row">
                            <div className="skm-sublist-copy">
                              <div className="skm-sublist-head">
                                <span className="skm-sublist-title">{item.name}</span>
                                {item.version && (
                                  <span className="skm-row-meta">v{item.version}</span>
                                )}
                                {item.sourceKind === "skillhub" && item.publisher && (
                                  <span className="skm-row-meta">{item.publisher}</span>
                                )}
                              </div>
                              <span className="skm-sublist-desc" title={item.description}>{item.description}</span>
                            </div>
                            <Button
                              variant={item.installed && !item.updateAvailable ? "text" : "capsule"}
                              size="small"
                              disabled={Boolean(installingRemoteKey)}
                              onClick={() => { void handleInstallRemoteEntry(item); }}
                            >
                              {installing
                                ? tr("导入中…", "Importing…")
                                : item.updateAvailable
                                  ? tr("更新", "Update")
                                  : item.installed
                                    ? tr("重新导入", "Re-import")
                                    : tr("导入", "Import")}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {addTab === "local" && (
              <div className="skm-add-stack">
                <div className="skm-url-row">
                  <input
                    type="text"
                    className="skm-input"
                    value={localQuery}
                    placeholder={tr("筛选本机发现的技能…", "Filter locally discovered skills…")}
                    onChange={(e) => setLocalQuery(e.target.value)}
                  />
                  <Button variant="text" size="small" disabled={localLoading} onClick={() => { void loadLocalSkills(); }}>
                    {localLoading ? tr("扫描中…", "Scanning…") : tr("重新扫描", "Rescan")}
                  </Button>
                </div>
                <div className="skm-sublist skm-sublist-tall">
                  {localLoading ? (
                    <p className="skm-empty">{tr("正在扫描本机技能目录…", "Scanning local skill folders…")}</p>
                  ) : filteredLocalSkills.length === 0 ? (
                    <p className="skm-empty">{tr("未在 ~/.agents / ~/.claude / ~/.codex 技能目录中发现技能。", "No skills found in ~/.agents, ~/.claude, or ~/.codex skill directories.")}</p>
                  ) : (
                    filteredLocalSkills.map((item) => {
                      const exists = installedIds.has(item.id);
                      const importing = importingLocalId === item.id;
                      return (
                        <div key={item.id} className="skm-sublist-row">
                          <div className="skm-sublist-copy">
                            <div className="skm-sublist-head">
                              <span className="skm-sublist-title">{item.name}</span>
                              {item.fileCount > 1 && (
                                <span className="skm-row-meta">{tr("{count} 个文件", "{count} files", { count: item.fileCount })}</span>
                              )}
                            </div>
                            <span className="skm-sublist-desc" title={item.description}>{item.description}</span>
                          </div>
                          <Button
                            variant={exists ? "text" : "capsule"}
                            size="small"
                            disabled={Boolean(importingLocalId)}
                            onClick={() => { void handleImportLocalItem(item); }}
                          >
                            {importing ? tr("导入中…", "Importing…") : exists ? tr("更新", "Update") : tr("导入", "Import")}
                          </Button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {addTab === "create" && (
              <div className="skm-create-form">
                <div className="skm-form-grid">
                  <label className="skm-field">
                    <span>{tr("技能标识", "Skill ID")}</span>
                    <input
                      type="text"
                      className="skm-input skm-input-mono"
                      value={newId}
                      placeholder={tr("例如：code-review", "e.g. code-review")}
                      onChange={(e) => setNewId(e.target.value)}
                    />
                  </label>
                  <label className="skm-field">
                    <span>{tr("显示名称（可选）", "Display Name (optional)")}</span>
                    <input
                      type="text"
                      className="skm-input"
                      value={newName}
                      placeholder={tr("例如：代码审查规范", "e.g. Code Review Guidelines")}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  </label>
                </div>
                <label className="skm-field">
                  <span>{tr("一句话简介", "Short Summary")}</span>
                  <input
                    type="text"
                    className="skm-input"
                    value={newDesc}
                    placeholder={tr("说明适用场景与输出标准…", "Describe when to use it and expected output…")}
                    onChange={(e) => setNewDesc(e.target.value)}
                  />
                </label>
                <label className="skm-field">
                  <span>{tr("技能规范（Markdown）", "Skill Instructions (Markdown)")}</span>
                  <textarea
                    className="skm-textarea"
                    rows={6}
                    value={newBody}
                    placeholder={tr("## 工作流\n1. ...\n\n## 检查清单\n- ...", "## Workflow\n1. ...\n\n## Checklist\n- ...")}
                    onChange={(e) => setNewBody(e.target.value)}
                  />
                </label>
                <div className="skm-field">
                  <span>{tr("附带子目录", "Include Subfolders")}</span>
                  <div className="skm-dir-checks">
                    {SCAFFOLD_DIRS.map((item) => {
                      const active = newDirs.includes(item.id);
                      return (
                        <label key={item.id} className={active ? "skm-dir-chip is-active" : "skm-dir-chip"}>
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={() => setNewDirs((prev) => (
                              prev.includes(item.id)
                                ? prev.filter((x) => x !== item.id)
                                : [...prev, item.id]
                            ))}
                          />
                          <span>{item.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Confirm Modals */}
      {confirmDialog && (
        <ConfirmModal
          open
          destructive={confirmDialog.kind === "remove"}
          title={
            confirmDialog.kind === "remove"
              ? tr("移除「{name}」？", "Remove \"{name}\"?", { name: confirmDialog.skill.name })
              : confirmDialog.kind === "overwrite-local"
                ? tr("覆盖本地修改并更新「{name}」？", "Overwrite local edits and update \"{name}\"?", { name: confirmDialog.name })
                : tr("替换「{name}」？", "Replace \"{name}\"?", { name: confirmDialog.name })
          }
          description={
            confirmDialog.kind === "remove"
              ? tr("将删除该技能目录及附属文件，后续可随时重新导入。", "This deletes the skill folder and its bundled files. You can re-import it anytime.")
              : confirmDialog.kind === "overwrite-local"
                ? (confirmDialog.commitMessage
                  ? tr(
                    "你在本地修改过该技能目录的文件。继续更新将以最新版本覆盖本地改动（{message}）。",
                    "You have local modifications in this skill folder. Updating will overwrite them with the latest version ({message}).",
                    { message: confirmDialog.commitMessage },
                  )
                  : tr(
                    "你在本地修改过该技能目录的文件。继续更新将以最新版本覆盖本地改动。",
                    "You have local modifications in this skill folder. Updating will overwrite them with the latest version.",
                  ))
                : confirmDialog.kind === "replace-dir"
                  ? tr("新文件夹将替换已有目录内容，保留当前启用状态。", "The new folder will replace the existing directory contents while keeping the current enabled state.")
                  : tr("新文件将更新指令说明，保留已有的附属文件与启用状态。", "The new file will update the instructions while keeping existing bundled files and the current enabled state.")
          }
          confirmLabel={
            confirmDialog.kind === "remove"
              ? tr("移除", "Remove")
              : confirmDialog.kind === "overwrite-local"
                ? tr("覆盖更新", "Overwrite & Update")
                : tr("替换", "Replace")
          }
          cancelLabel={tr("取消", "Cancel")}
          busy={busy || Boolean(syncingId)}
          onCancel={() => !busy && !syncingId && setConfirmDialog(null)}
          onConfirm={() => {
            if (confirmDialog.kind === "overwrite-local") {
              void handleSyncSingle(confirmDialog.id, true);
              return;
            }
            if (confirmDialog.kind === "replace-dir") {
              void importDirectoryPath(confirmDialog.dirPath, true);
              return;
            }
            if (confirmDialog.kind === "replace-markdown") {
              void importSingleMarkdown(confirmDialog.markdown, true);
              return;
            }
            const { id, name } = confirmDialog.skill;
            void runAction(async () => {
              await invoke("agent_skill_remove", { id });
              setSkills((prev) => {
                const next = (prev ?? []).filter((s) => s.id !== id);
                onCatalogChanged?.(next);
                return next;
              });
              setConfirmDialog(null);
              if (inspectSkillId === id) setInspectSkillId(null);
              showNotice(tr("已移除「{name}」。", "Removed \"{name}\".", { name }));
            });
          }}
        />
      )}
    </div>
  );
}
