import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  ActiveAsyncCommandSummary,
  AgentProfile,
  Channel,
  ExternalChannelLink,
  LiveRunSummary,
  MatterSummary,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { readAgentReasoningEffort } from "../../packages/agent/reasoning-effort.ts";
import { useI18n } from "../shared/i18n";
import { formatExternalChannelBadge } from "../shared/external-message-origin";
import {
  findChiefOfStaffAgent,
  isChiefOfStaffAgent,
} from "../shared/partner-squad";
import { PartnerAvatar } from "./PartnerAvatar";
import { PartnerMemoryPanel } from "./PartnerMemoryPanel";
import type { PartnerSettingSectionId } from "./PartnerSettingsView";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { readAgentPickerModelValue } from "./runtime-provider-picker";
import { resolvePartnerRowLiveStatus } from "./partner-sidebar-status";
import { ExternalPlatformIcon } from "./workspace-window-helpers";

export type PartnerStudioTab = "overview" | "memory" | "settings";

export interface PartnerStudioRouteRequest {
  tab: PartnerStudioTab;
  settingsSection?: PartnerSettingSectionId;
  nonce: number;
}

export interface PartnerStudioSkillSummary {
  id: string;
  name?: string;
  enabled?: boolean;
  source?: string;
}

export function isChiefPartner(
  agent: AgentProfile,
  allActive: readonly AgentProfile[],
  secretaryAgentId?: string,
): boolean {
  const chief = findChiefOfStaffAgent(allActive, secretaryAgentId);
  if (chief) return chief.id === agent.id;
  return isChiefOfStaffAgent(agent, secretaryAgentId);
}

function safetyBadgeLabel(
  mode: AgentProfile["executionSafetyMode"],
  tr: (zh: string, en: string) => string,
): string {
  switch (mode) {
    case "readonly": return tr("只读顾问", "Read-only");
    case "workspace_write": return tr("工作区可写", "Workspace write");
    case "approve_high_risk": return tr("高风险确认", "Approve high-risk");
    case "full_auto": return tr("全权工程", "Full auto");
    default: return tr("日常主力", "Auto-approve");
  }
}

function formatMatterStatus(
  matter: MatterSummary,
  tr: (zh: string, en: string) => string,
): { label: string; tone: "warn" | "active" | "muted" } {
  if (
    matter.pendingDecisionCount > 0
    || matter.interactionState === "awaiting_approval"
    || matter.matterPhase === "needs_boss"
  ) {
    return { label: tr("待确认", "Needs approval"), tone: "warn" };
  }
  if (matter.interactionState === "needs_review" || matter.disposition === "needs_action") {
    return { label: tr("待查收", "Needs review"), tone: "warn" };
  }
  if (
    matter.hasActiveTaskWork
    || matter.task.status === "running"
    || matter.matterPhase === "running"
    || matter.matterPhase === "planning"
    || matter.matterPhase === "recovering"
    || matter.matterPhase === "finalizing"
    || matter.matterPhase === "triaged"
  ) {
    return { label: tr("推进中", "In progress"), tone: "active" };
  }
  if (matter.disposition === "waiting") {
    return { label: tr("等待中", "Waiting"), tone: "muted" };
  }
  if (matter.matterPhase === "cancelled") {
    return { label: tr("已取消", "Cancelled"), tone: "muted" };
  }
  if (
    matter.task.status === "failed"
    || matter.matterPhase === "stopped"
    || matter.matterPhase === "interrupted"
  ) {
    return { label: tr("已中断", "Paused"), tone: "warn" };
  }
  if (
    matter.disposition === "closed"
    || matter.matterPhase === "completed"
    || matter.task.status === "completed"
  ) {
    return { label: tr("已完成", "Done"), tone: "muted" };
  }
  return { label: tr("进行中", "Active"), tone: "muted" };
}

function formatRelativeTime(
  ts: number | undefined,
  tr: (zh: string, en: string, vars?: Record<string, string | number>) => string,
): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return tr("刚刚", "Just now");
  if (mins < 60) return tr("{n} 分钟前", "{n}m ago", { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tr("{n} 小时前", "{n}h ago", { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return tr("{n} 天前", "{n}d ago", { n: days });
  const date = new Date(ts);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function errorMessageText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  return fallback;
}

function ChevronRight() {
  return (
    <svg
      className="kl-inset-chevron"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m4.25 2.5 3.5 3.5-3.5 3.5" />
    </svg>
  );
}

export function PartnerSquadHub({
  selectedAgent,
  agents,
  secretaryAgentId,
  providersById,
  externalChannels,
  externalChannelLinksByChannel,
  connectorPlatformIconsByKey,
  matters = [],
  skills = [],
  liveRuns,
  activeAsyncCommands = [],
  activeRunCountByAgent,
  pendingApprovalsByChannel,
  legacyChatCount,
  routeRequest,
  onStartTaskWithAgent,
  onEditPartner,
  onSetChiefPartner,
  onSharePartner,
  onArchivePartner,
  onSelectMatter,
  onCreatePartner,
  onDiscoverMarketplace,
  onOpenExternalChannel,
  onPromoteExternalToTask,
  onMigrateLegacyChats,
  renderEmbeddedSettings,
}: {
  selectedAgent?: AgentProfile;
  agents: readonly AgentProfile[];
  secretaryAgentId?: string;
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  externalChannels: readonly Channel[];
  externalChannelLinksByChannel?: ReadonlyMap<string, ExternalChannelLink>;
  connectorPlatformIconsByKey?: ReadonlyMap<string, string | undefined>;
  matters?: readonly MatterSummary[];
  skills?: readonly PartnerStudioSkillSummary[];
  liveRuns: readonly LiveRunSummary[];
  activeAsyncCommands?: readonly ActiveAsyncCommandSummary[];
  activeRunCountByAgent: Record<string, number>;
  pendingApprovalsByChannel: ReadonlyMap<string, number>;
  legacyChatCount: number;
  routeRequest?: PartnerStudioRouteRequest | null;
  onStartTaskWithAgent: (agent: AgentProfile) => void;
  onEditPartner?: (agent: AgentProfile, initialSection?: PartnerSettingSectionId) => void;
  onOpenPartnerMemory?: (agent: AgentProfile) => void;
  onSetChiefPartner?: (agent: AgentProfile) => Promise<void> | void;
  onSharePartner?: (agent: AgentProfile) => void;
  onArchivePartner?: (agentId: string) => Promise<void> | void;
  onSelectMatter?: (taskId: string) => void;
  onCreatePartner: () => void;
  onDiscoverMarketplace: () => void;
  onOpenExternalChannel: (ch: Channel) => void;
  onPromoteExternalToTask: (ch: Channel) => void;
  onMigrateLegacyChats: () => Promise<{ migratedCount: number; archivedEmptyCount: number } | void>;
  renderEmbeddedSettings?: (
    agent: AgentProfile,
    initialSection?: PartnerSettingSectionId,
    sectionRequestSeq?: number,
  ) => ReactNode;
}) {
  const { tr } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const [activeTab, setActiveTab] = useState<PartnerStudioTab>("overview");
  const [settingsSection, setSettingsSection] = useState<PartnerSettingSectionId>("general");
  const [settingsSectionSeq, setSettingsSectionSeq] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [settingChiefId, setSettingChiefId] = useState<string | null>(null);

  const [migrating, setMigrating] = useState(false);
  const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);
  const [migrateDoneMsg, setMigrateDoneMsg] = useState<string | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);

  const lastAgentIdRef = useRef<string | undefined>(undefined);
  const lastRouteNonceRef = useRef<number>(0);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const chief = useMemo(
    () => findChiefOfStaffAgent(activeAgents, secretaryAgentId),
    [activeAgents, secretaryAgentId],
  );
  const agent = useMemo(() => {
    if (selectedAgent && !selectedAgent.archived && activeAgents.some((a) => a.id === selectedAgent.id)) {
      return selectedAgent;
    }
    return chief ?? activeAgents[0];
  }, [activeAgents, chief, selectedAgent]);

  const isChief = useMemo(
    () => (agent ? isChiefPartner(agent, activeAgents, secretaryAgentId) : false),
    [agent, activeAgents, secretaryAgentId],
  );

  // Sync tab when switching partner or receiving an explicit route request
  useEffect(() => {
    const nextAgentId = agent?.id;
    const hasNewRoute = Boolean(routeRequest && routeRequest.nonce !== lastRouteNonceRef.current);
    if (hasNewRoute && routeRequest) {
      lastRouteNonceRef.current = routeRequest.nonce;
      lastAgentIdRef.current = nextAgentId;
      setActiveTab(routeRequest.tab);
      if (routeRequest.settingsSection) {
        setSettingsSection(routeRequest.settingsSection);
        setSettingsSectionSeq((n) => n + 1);
      }
      setMoreMenuOpen(false);
      setConfirmArchive(false);
      setActionError(null);
      return;
    }
    if (nextAgentId !== lastAgentIdRef.current) {
      lastAgentIdRef.current = nextAgentId;
      setActiveTab("overview");
      setSettingsSection("general");
      setMoreMenuOpen(false);
      setConfirmArchive(false);
      setActionError(null);
    }
  }, [agent?.id, routeRequest]);

  // Close `···` popover on outside pointerdown or Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && moreMenuRef.current?.contains(target)) return;
      setMoreMenuOpen(false);
      setConfirmArchive(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuOpen(false);
        setConfirmArchive(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  const unusedAvailableEngine = useMemo(() => {
    if (activeAgents.length !== 1 || !chief) return undefined;
    for (const p of providersById.values()) {
      if (p.available && p.id !== chief.runtimeProviderId && p.id !== "builtin:keyline") {
        return p;
      }
    }
    return undefined;
  }, [activeAgents.length, chief, providersById]);

  const boundExternalChannels = useMemo(
    () => (agent ? externalChannels.filter((ch) => ch.primaryAgentId === agent.id) : []),
    [agent, externalChannels],
  );

  const recentMatters = useMemo(() => {
    if (!agent || matters.length === 0) return [];
    return matters
      .filter((m) => m.ownerAgentId === agent.id || m.collaboratorIds?.includes(agent.id))
      .sort((a, b) => {
        const ta = a.lastDeliveredAt ?? a.task.updatedAt ?? a.task.createdAt ?? 0;
        const tb = b.lastDeliveredAt ?? b.task.updatedAt ?? b.task.createdAt ?? 0;
        return tb - ta;
      })
      .slice(0, 5);
  }, [agent, matters]);

  const boundSkillInfo = useMemo(() => {
    if (!agent) return { count: 0, tooltip: "" };
    const rawIds = agent.skillIds ?? [];
    if (rawIds.length === 0) return { count: 0, tooltip: "" };
    const selectableCatalog = skills.filter((s) => s.enabled !== false && s.source !== "builtin");
    if (selectableCatalog.length === 0) {
      return { count: rawIds.length, tooltip: rawIds.join(" · ") };
    }
    const byId = new Map(selectableCatalog.map((s) => [s.id, s]));
    const matched = rawIds.map((id) => byId.get(id)).filter((s): s is PartnerStudioSkillSummary => Boolean(s));
    const names = matched.map((s) => s.name?.trim() || s.id);
    return {
      count: matched.length,
      tooltip: names.join(" · "),
    };
  }, [agent, skills]);

  const live = useMemo(() => {
    if (!agent) {
      return {
        taskRunCount: 0,
        asyncCommandCount: 0,
        isBusy: false,
        avatarScene: "idle" as const,
        badgeKind: null,
        badgeLabel: "",
      };
    }
    let extPending = 0;
    for (const ch of boundExternalChannels) {
      extPending += pendingApprovalsByChannel.get(ch.id) ?? 0;
    }
    return resolvePartnerRowLiveStatus({
      agentId: agent.id,
      collapsedExternalChannelIds: boundExternalChannels.map((ch) => ch.id),
      liveRuns,
      activeAsyncCommands,
      fallbackActiveCount: activeRunCountByAgent[agent.id] ?? 0,
      pendingApprovalCount: extPending,
    });
  }, [activeAsyncCommands, activeRunCountByAgent, agent, boundExternalChannels, liveRuns, pendingApprovalsByChannel]);

  const openSettingsSection = (section: PartnerSettingSectionId = "general") => {
    if (!agent) return;
    if (renderEmbeddedSettings) {
      setSettingsSection(section);
      setSettingsSectionSeq((n) => n + 1);
      setActiveTab("settings");
    } else {
      onEditPartner?.(agent, section);
    }
  };

  const handleMigrate = async () => {
    if (migrating) return;
    setMigrating(true);
    setMigrateError(null);
    try {
      const res = await onMigrateLegacyChats();
      if (res) {
        const { migratedCount = 0, archivedEmptyCount = 0 } = res;
        if (migratedCount > 0 && archivedEmptyCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已归档 {migrated} 条历史对话，并清理 {empty} 条空白会话。",
              "Archived {migrated} legacy chats and cleaned up {empty} empty chats.",
              { migrated: migratedCount, empty: archivedEmptyCount },
            ),
          );
        } else if (migratedCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已无损归档 {n} 条历史对话至任务归档。",
              "Archived {n} legacy chats into task history.",
              { n: migratedCount },
            ),
          );
        } else if (archivedEmptyCount > 0) {
          setMigrateDoneMsg(
            tr("已清理 {n} 条空白历史会话。", "Cleaned up {n} empty legacy chats.", { n: archivedEmptyCount }),
          );
        } else {
          setMigrateDoneMsg(tr("没有需要归档的历史对话。", "No legacy chats needed archiving."));
        }
      }
    } catch (err) {
      setMigrateError(
        errorMessageText(err, tr("归档历史对话失败，请稍后重试。", "Failed to archive legacy chats. Please try again.")),
      );
    } finally {
      setMigrating(false);
    }
  };

  const handleSetChief = async () => {
    if (!agent || !onSetChiefPartner || settingChiefId) return;
    setSettingChiefId(agent.id);
    setActionError(null);
    try {
      await onSetChiefPartner(agent);
      setMoreMenuOpen(false);
    } catch (err) {
      setActionError(
        errorMessageText(err, tr("设为首席搭档失败，请稍后重试。", "Failed to set Chief of Staff. Please try again.")),
      );
    } finally {
      setSettingChiefId(null);
    }
  };

  const handleConfirmArchive = async () => {
    if (!agent || !onArchivePartner || archiving) return;
    setArchiving(true);
    setActionError(null);
    try {
      await onArchivePartner(agent.id);
      setMoreMenuOpen(false);
      setConfirmArchive(false);
    } catch (err) {
      setActionError(
        errorMessageText(err, tr("归档伙伴失败，请稍后重试。", "Failed to archive partner. Please try again.")),
      );
    } finally {
      setArchiving(false);
    }
  };

  if (!agent) {
    return (
      <div className="kl-studio-scroll" ref={stageRef}>
        <div className="kl-studio">
          <div className="kl-inset-group">
            <button type="button" className="kl-inset-row is-interactive" onClick={onCreatePartner}>
              <span className="kl-inset-row-label">{tr("添加第一位伙伴", "Add your first partner")}</span>
              <span className="kl-inset-row-trail">
                <span className="kl-inset-row-value">{tr("立即创建", "Create")}</span>
                <ChevronRight />
              </span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const prov = providersById.get(agent.runtimeProviderId);
  const model = readAgentPickerModelValue(agent);
  const effort = readAgentReasoningEffort(agent);
  const providerName = prov?.name ?? tr("Keyline AI", "Keyline AI");
  const engineInlineText = [providerName, effort].filter(Boolean).join(" · ");
  const engineDetailText = [providerName, model, effort].filter(Boolean).join(" · ");
  const safetyText = safetyBadgeLabel(agent.executionSafetyMode, tr);
  const summaryText = agent.description?.trim() || agent.roleTitle?.trim() || "";
  const showMigrationStrip = (legacyChatCount > 0 && !legacyBannerDismissed) || Boolean(migrateDoneMsg) || Boolean(migrateError);
  const canArchive = !isChief && activeAgents.length > 1 && Boolean(onArchivePartner);

  return (
    <div className="kl-studio-scroll" ref={stageRef}>
      <div className="kl-studio">
        {showMigrationStrip && (
          <div
            className="kl-studio-notice"
            data-tone={migrateError ? "error" : undefined}
            role={migrateError ? "alert" : "status"}
          >
            {migrateError ? (
              <>
                <span className="kl-studio-notice-text">{migrateError}</span>
                <span className="kl-studio-notice-actions">
                  {legacyChatCount > 0 && (
                    <button
                      type="button"
                      className="kl-studio-notice-btn"
                      disabled={migrating}
                      onClick={() => void handleMigrate()}
                    >
                      {migrating ? tr("重试中…", "Retrying…") : tr("重试", "Retry")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="kl-studio-notice-dismiss"
                    aria-label={tr("关闭提示", "Dismiss")}
                    onClick={() => setMigrateError(null)}
                  >
                    ×
                  </button>
                </span>
              </>
            ) : migrateDoneMsg ? (
              <>
                <span className="kl-studio-notice-text">{migrateDoneMsg}</span>
                <button
                  type="button"
                  className="kl-studio-notice-dismiss"
                  aria-label={tr("关闭提示", "Dismiss")}
                  onClick={() => setMigrateDoneMsg(null)}
                >
                  ×
                </button>
              </>
            ) : (
              <>
                <span className="kl-studio-notice-text">
                  {tr(
                    "检测到 {count} 条历史对话，可一键归档至任务记录。",
                    "{count} legacy chats found. Archive them cleanly into task history.",
                    { count: legacyChatCount },
                  )}
                </span>
                <span className="kl-studio-notice-actions">
                  <button
                    type="button"
                    className="kl-studio-notice-btn"
                    disabled={migrating}
                    onClick={() => void handleMigrate()}
                  >
                    {migrating ? tr("归档中…", "Archiving…") : tr("一键归档", "Archive")}
                  </button>
                  <button
                    type="button"
                    className="kl-studio-notice-dismiss"
                    aria-label={tr("关闭提示", "Dismiss")}
                    onClick={() => setLegacyBannerDismissed(true)}
                  >
                    ×
                  </button>
                </span>
              </>
            )}
          </div>
        )}

        {actionError && (
          <div className="kl-studio-notice" data-tone="error" role="alert">
            <span className="kl-studio-notice-text">{actionError}</span>
            <button
              type="button"
              className="kl-studio-notice-dismiss"
              aria-label={tr("关闭提示", "Dismiss")}
              onClick={() => setActionError(null)}
            >
              ×
            </button>
          </div>
        )}

        {/* Interactive Living Mofli Stage Header */}
        <header className="kl-studio-hero">
          <div className="kl-studio-avatar-stage">
            <PartnerAvatar
              agent={agent}
              size="hero"
              interactive
              gazeContainerRef={stageRef}
              scene={live.avatarScene}
              dotState={live.isBusy ? "busy" : prov?.available === false ? "offline" : "ready"}
              onPetDoubleClick={() => openSettingsSection("appearance")}
            />
          </div>

          <div className="kl-studio-identity">
            <div className="kl-studio-title-row">
              <h2>{agent.name}</h2>
              {isChief && (
                <span className="kl-studio-chief-label">{tr("首席搭档", "Chief of Staff")}</span>
              )}
              {live.isBusy && (
                <span className="kl-studio-live-status">
                  <span className="kl-studio-live-dot" aria-hidden="true" />
                  <span>{live.badgeLabel || tr("推进中", "Working")}</span>
                </span>
              )}
            </div>

            {summaryText && <p className="kl-studio-desc">{summaryText}</p>}

            <div className="kl-studio-submeta">
              <span className="kl-studio-submeta-engine">
                {prov && <RuntimeEngineIcon provider={prov} size={13} />}
                <span>{engineInlineText}</span>
              </span>
              <span className="kl-studio-dot-sep" aria-hidden="true">·</span>
              <span>{safetyText}</span>
              {prov?.available === false && (
                <>
                  <span className="kl-studio-dot-sep" aria-hidden="true">·</span>
                  <span className="kl-studio-submeta-warn">{tr("引擎未就绪", "Unavailable")}</span>
                </>
              )}
            </div>
          </div>

          <div className="kl-studio-actions">
            <button
              type="button"
              className="kl-studio-primary-btn"
              onClick={() => onStartTaskWithAgent(agent)}
            >
              {tr("发起任务", "New Task")}
            </button>

            <div className="kl-studio-more-wrap" ref={moreMenuRef}>
              <button
                type="button"
                className="kl-studio-more-btn"
                aria-label={tr("更多操作", "More actions")}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                data-open={moreMenuOpen || undefined}
                onClick={() => {
                  setMoreMenuOpen((open) => !open);
                  setConfirmArchive(false);
                }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3.5" cy="8" r="1.2" />
                  <circle cx="8" cy="8" r="1.2" />
                  <circle cx="12.5" cy="8" r="1.2" />
                </svg>
              </button>

              {moreMenuOpen && (
                <div className="kl-studio-more-menu" role="menu" aria-label={tr("伙伴操作", "Partner actions")}>
                  {confirmArchive ? (
                    <div className="kl-studio-archive-confirm">
                      <span className="kl-studio-archive-title">
                        {tr("确认归档「{name}」？", "Archive \"{name}\"?", { name: agent.name })}
                      </span>
                      <span className="kl-studio-archive-sub">
                        {tr("历史任务与长期记忆仍会安全保留。", "Past tasks and memory remain safely preserved.")}
                      </span>
                      <div className="kl-studio-archive-btns">
                        <button
                          type="button"
                          className="kl-studio-menu-btn"
                          disabled={archiving}
                          onClick={() => setConfirmArchive(false)}
                        >
                          {tr("取消", "Cancel")}
                        </button>
                        <button
                          type="button"
                          className="kl-studio-menu-btn is-danger"
                          disabled={archiving}
                          onClick={() => void handleConfirmArchive()}
                        >
                          {archiving ? tr("归档中…", "Archiving…") : tr("确认归档", "Archive")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {!isChief && onSetChiefPartner && (
                        <button
                          type="button"
                          role="menuitem"
                          className="kl-studio-menu-item"
                          disabled={Boolean(settingChiefId) || prov?.available === false}
                          title={prov?.available === false
                            ? tr("该伙伴绑定引擎当前不可用", "This partner's runtime engine is currently unavailable")
                            : undefined}
                          onClick={() => void handleSetChief()}
                        >
                          <span>{settingChiefId === agent.id ? tr("设置中…", "Setting…") : tr("设为首席搭档", "Set as Chief of Staff")}</span>
                        </button>
                      )}
                      {onSharePartner && (
                        <button
                          type="button"
                          role="menuitem"
                          className="kl-studio-menu-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onSharePartner(agent);
                          }}
                        >
                          <span>{tr("分享伙伴模板", "Share Partner Template")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className="kl-studio-menu-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onDiscoverMarketplace();
                        }}
                      >
                        <span>{tr("发现更多伙伴", "Discover More Partners")}</span>
                      </button>
                      {canArchive && (
                        <>
                          <div className="kl-studio-menu-sep" role="separator" />
                          <button
                            type="button"
                            role="menuitem"
                            className="kl-studio-menu-item is-danger"
                            onClick={() => setConfirmArchive(true)}
                          >
                            <span>{tr("归档此伙伴", "Archive Partner")}</span>
                          </button>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Apple Segmented Control */}
        <div className="kl-studio-segments-bar">
          <div className="kl-studio-segments" role="tablist" aria-label={tr("伙伴视图", "Partner sections")}>
            {([
              ["overview", tr("概览", "Overview")],
              ["memory", tr("记忆", "Memory")],
              ["settings", tr("配置", "Settings")],
            ] as const).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                role="tab"
                className="kl-studio-segment"
                aria-selected={activeTab === tabId}
                onClick={() => {
                  if (tabId === "settings" && !renderEmbeddedSettings) {
                    onEditPartner?.(agent, settingsSection);
                    return;
                  }
                  setActiveTab(tabId);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab 1: 概览 — Borderless Apple Inset-Grouped Sections */}
        {activeTab === "overview" && (
          <div className="kl-studio-overview" role="tabpanel">
            {/* Section 1: 能力与边界 */}
            <section className="kl-inset-section">
              <h3 className="kl-inset-section-title">{tr("能力与边界", "Capabilities & Boundaries")}</h3>
              <div className="kl-inset-group">
                <button
                  type="button"
                  className="kl-inset-row is-interactive"
                  onClick={() => openSettingsSection("general")}
                >
                  <span className="kl-inset-row-label">{tr("推理引擎", "Runtime Engine")}</span>
                  <span className="kl-inset-row-trail">
                    <span className="kl-inset-row-value kl-inset-engine-val" data-offline={prov?.available === false || undefined}>
                      {prov && <RuntimeEngineIcon provider={prov} size={14} />}
                      <span>{engineDetailText}</span>
                    </span>
                    <ChevronRight />
                  </span>
                </button>

                <button
                  type="button"
                  className="kl-inset-row is-interactive"
                  onClick={() => openSettingsSection("general")}
                >
                  <span className="kl-inset-row-label">{tr("安全边界", "Safety Boundary")}</span>
                  <span className="kl-inset-row-trail">
                    <span className="kl-inset-row-value">{safetyText}</span>
                    <ChevronRight />
                  </span>
                </button>

                <button
                  type="button"
                  className="kl-inset-row is-interactive"
                  title={boundSkillInfo.tooltip || undefined}
                  onClick={() => openSettingsSection("skills")}
                >
                  <span className="kl-inset-row-label">{tr("装备技能", "Equipped Skills")}</span>
                  <span className="kl-inset-row-trail">
                    <span className="kl-inset-row-value">
                      {boundSkillInfo.count > 0
                        ? tr("已绑定 {count} 项", "{count} bound", { count: boundSkillInfo.count })
                        : tr("按需调用全局技能", "Global skills on demand")}
                    </span>
                    <ChevronRight />
                  </span>
                </button>
              </div>
            </section>

            {/* Section 2: 值守的外部通道 */}
            <section className="kl-inset-section">
              <h3 className="kl-inset-section-title">{tr("值守的外部通道", "External Channels")}</h3>
              <div className="kl-inset-group">
                {boundExternalChannels.map((ch) => {
                  const link = externalChannelLinksByChannel?.get(ch.id);
                  const info = formatExternalChannelBadge(ch, link);
                  const pending = pendingApprovalsByChannel.get(ch.id) ?? 0;
                  const iconUrl = info.platformKey !== "external"
                    ? connectorPlatformIconsByKey?.get(info.platformKey)
                    : undefined;
                  return (
                    <div key={ch.id} className="kl-inset-row kl-inset-channel-row">
                      <button
                        type="button"
                        className="kl-inset-channel-main"
                        onClick={() => onOpenExternalChannel(ch)}
                      >
                        <ExternalPlatformIcon
                          platformKey={info.platformKey}
                          scopeKind={info.scopeKind}
                          iconUrl={iconUrl}
                          size={17}
                        />
                        <span className="kl-inset-channel-copy">
                          <strong>{info.cleanTitle}</strong>
                          <small>{info.channelScopeLabel}</small>
                        </span>
                        {pending > 0 && (
                          <span className="kl-studio-warn-tag">
                            {tr("{n} 待批", "{n} pending", { n: pending })}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="kl-inset-inline-action"
                        onClick={() => onPromoteExternalToTask(ch)}
                      >
                        {tr("转为任务", "Promote")}
                      </button>
                      <button
                        type="button"
                        className="kl-inset-channel-chevron-btn"
                        aria-label={tr("打开通道 {title}", "Open channel {title}", { title: info.cleanTitle })}
                        onClick={() => onOpenExternalChannel(ch)}
                      >
                        <ChevronRight />
                      </button>
                    </div>
                  );
                })}

                <button
                  type="button"
                  className="kl-inset-row is-interactive"
                  onClick={() => openSettingsSection("connectors")}
                >
                  <span className="kl-inset-add-copy">
                    <span className="kl-inset-add-title">{tr("+ 接入外部消息通道", "+ Connect External Channel")}</span>
                    <span className="kl-inset-add-sub">{tr("飞书 · 微信 · 企微 · 钉钉", "Feishu · WeChat · WeCom · DingTalk")}</span>
                  </span>
                  <span className="kl-inset-row-trail">
                    <ChevronRight />
                  </span>
                </button>
              </div>
            </section>

            {/* Section 3: 近期经手任务 */}
            <section className="kl-inset-section">
              <h3 className="kl-inset-section-title">{tr("近期经手任务", "Recent Tasks")}</h3>
              <div className="kl-inset-group">
                {recentMatters.length === 0 ? (
                  <button
                    type="button"
                    className="kl-inset-row is-interactive"
                    onClick={() => onStartTaskWithAgent(agent)}
                  >
                    <span className="kl-inset-row-muted">{tr("还没有经手的任务", "No tasks handled yet")}</span>
                    <span className="kl-inset-row-trail">
                      <span className="kl-inset-row-cta">{tr("发起第一个任务", "Start first task")}</span>
                      <ChevronRight />
                    </span>
                  </button>
                ) : (
                  recentMatters.map((m) => {
                    const status = formatMatterStatus(m, tr);
                    const ts = m.lastDeliveredAt ?? m.task.updatedAt ?? m.task.createdAt;
                    const relTime = formatRelativeTime(ts, tr);
                    return (
                      <button
                        key={m.task.id}
                        type="button"
                        className="kl-inset-row is-interactive"
                        onClick={() => onSelectMatter?.(m.task.id)}
                      >
                        <span className="kl-inset-matter-title">
                          {m.task.title?.trim() || tr("未命名任务", "Untitled Task")}
                        </span>
                        <span className="kl-inset-row-trail">
                          <span className="kl-inset-matter-meta">
                            <span className="kl-inset-matter-status" data-tone={status.tone}>{status.label}</span>
                            {relTime && (
                              <>
                                <span className="kl-studio-dot-sep" aria-hidden="true">·</span>
                                <span>{relTime}</span>
                              </>
                            )}
                          </span>
                          <ChevronRight />
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            {/* Optional subtle discovery hint (only when 1 partner & another local engine is ready) */}
            {activeAgents.length === 1 && unusedAvailableEngine && (
              <section className="kl-inset-section">
                <div className="kl-inset-group">
                  <button
                    type="button"
                    className="kl-inset-row is-interactive"
                    onClick={onCreatePartner}
                  >
                    <span className="kl-inset-discovery-lead">
                      <RuntimeEngineIcon provider={unusedAvailableEngine} size={16} />
                      <span>
                        {tr(
                          "本机已就绪「{engine}」",
                          "{engine} is ready on this Mac",
                          { engine: unusedAvailableEngine.name },
                        )}
                      </span>
                    </span>
                    <span className="kl-inset-row-trail">
                      <span className="kl-inset-row-cta">{tr("添加专精伙伴", "Add Specialist")}</span>
                      <ChevronRight />
                    </span>
                  </button>
                </div>
              </section>
            )}
          </div>
        )}

        {/* Tab 2: 记忆 — Inline PartnerMemoryPanel */}
        {activeTab === "memory" && (
          <div className="kl-studio-memory-host" role="tabpanel">
            <PartnerMemoryPanel
              key={agent.id}
              agent={agent}
              initialFilter={isChief ? "global" : "partner"}
            />
          </div>
        )}

        {/* Tab 3: 配置 — Seamless Embedded PartnerSettingsView */}
        {activeTab === "settings" && renderEmbeddedSettings && (
          <div className="kl-studio-settings-host" role="tabpanel">
            {renderEmbeddedSettings(agent, settingsSection, settingsSectionSeq)}
          </div>
        )}
      </div>
    </div>
  );
}
