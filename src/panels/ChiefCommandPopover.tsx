import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type {
  ActiveAsyncCommandSummary,
  AgentProfile,
  Channel,
  LiveRunSummary,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import {
  formatReasoningEffortLabel,
  readAgentReasoningEffort,
} from "../../packages/agent/reasoning-effort.ts";
import { useI18n } from "../shared/i18n";
import { PartnerAvatar } from "./PartnerAvatar";
import type { PartnerSettingSectionId } from "./PartnerSettingsView";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { resolvePartnerRowLiveStatus } from "./partner-sidebar-status";
import { providerDisplayLabel } from "./runtime-provider-picker";

const POPOVER_WIDTH = 320;
const VIEWPORT_MARGIN = 12;

export interface ChiefCommandPopoverProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  chief: AgentProfile;
  specialists: readonly AgentProfile[];
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  externalChannelsByAgentId: ReadonlyMap<string, readonly Channel[]>;
  liveRuns: readonly LiveRunSummary[];
  activeAsyncCommands?: readonly ActiveAsyncCommandSummary[];
  activeRunCountByAgent: Record<string, number>;
  pendingApprovalsByChannel: ReadonlyMap<string, number>;
  legacyChatCount: number;
  legacyDismissed?: boolean;
  onDismissLegacy?: () => void;
  onClose: () => void;
  onOpenChiefMemory: () => void;
  onConfigurePartner: (agent: AgentProfile, initialSection?: PartnerSettingSectionId) => void;
  onDispatchTask: (agent: AgentProfile) => void;
  onSetChiefPartner?: (agent: AgentProfile) => Promise<void> | void;
  onCreatePartner: () => void;
  onDiscoverMarketplace: () => void;
  onMigrateLegacyChats?: () => Promise<{ migratedCount: number; archivedEmptyCount: number } | void>;
}

function safetyBadgeLabel(
  mode: AgentProfile["executionSafetyMode"],
  tr: (zh: string, en: string) => string,
): string {
  switch (mode) {
    case "readonly":
      return tr("只读顾问", "Read-only");
    case "workspace_write":
      return tr("工作区可写", "Workspace write");
    case "approve_high_risk":
      return tr("高风险确认", "Approve high-risk");
    case "full_auto":
      return tr("全权工程", "Full auto");
    default:
      return tr("日常主力", "Auto-approve");
  }
}

function errorMessageText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  if (
    err
    && typeof err === "object"
    && "message" in err
    && typeof (err as { message?: unknown }).message === "string"
  ) {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  return fallback;
}

export function ChiefCommandPopover({
  open,
  anchorRef,
  chief,
  specialists,
  providersById,
  externalChannelsByAgentId,
  liveRuns,
  activeAsyncCommands = [],
  activeRunCountByAgent,
  pendingApprovalsByChannel,
  legacyChatCount,
  legacyDismissed = false,
  onDismissLegacy,
  onClose,
  onOpenChiefMemory,
  onConfigurePartner,
  onDispatchTask,
  onSetChiefPartner,
  onCreatePartner,
  onDiscoverMarketplace,
  onMigrateLegacyChats,
}: ChiefCommandPopoverProps) {
  const { tr, locale } = useI18n();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number; placement: "side" | "below" }>({
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN,
    placement: "side",
  });
  const [settingChiefId, setSettingChiefId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [localLegacyDismissed, setLocalLegacyDismissed] = useState(false);
  const [migrateDoneMsg, setMigrateDoneMsg] = useState<string | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);

  const isLegacyDismissed = legacyDismissed || localLegacyDismissed;

  const chiefProvider = useMemo(
    () => providersById.get(chief.runtimeProviderId),
    [chief.runtimeProviderId, providersById],
  );

  const chiefLive = useMemo(() => {
    const exts = externalChannelsByAgentId.get(chief.id) ?? [];
    let pending = 0;
    for (const ch of exts) {
      pending += pendingApprovalsByChannel.get(ch.id) ?? 0;
    }
    return resolvePartnerRowLiveStatus({
      agentId: chief.id,
      collapsedExternalChannelIds: exts.map((ch) => ch.id),
      liveRuns,
      activeAsyncCommands,
      fallbackActiveCount: activeRunCountByAgent[chief.id] ?? 0,
      pendingApprovalCount: pending,
    });
  }, [
    activeAsyncCommands,
    activeRunCountByAgent,
    chief.id,
    externalChannelsByAgentId,
    liveRuns,
    pendingApprovalsByChannel,
  ]);

  const unusedAvailableEngine = useMemo(() => {
    if (specialists.length > 0) return undefined;
    for (const p of providersById.values()) {
      if (p.available && p.id !== chief.runtimeProviderId && p.id !== "builtin:keyline") {
        return p;
      }
    }
    return undefined;
  }, [chief.runtimeProviderId, providersById, specialists.length]);

  const computePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const sidebarRect = anchor.closest(".pp-sidebar")?.getBoundingClientRect();
    const sideAnchorRight = sidebarRect ? Math.max(rect.right, sidebarRect.right) : rect.right;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popWidth = Math.min(POPOVER_WIDTH, Math.max(240, vw - VIEWPORT_MARGIN * 2));
    const popHeight = popoverRef.current?.offsetHeight || 360;

    let left: number;
    let top: number;
    let placement: "side" | "below" = "side";

    if (sideAnchorRight + 8 + popWidth <= vw - VIEWPORT_MARGIN) {
      left = sideAnchorRight + 8;
      top = rect.top - 4;
      placement = "side";
    } else {
      left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, vw - popWidth - VIEWPORT_MARGIN));
      top = rect.bottom + 6;
      placement = "below";
    }

    top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - popHeight - VIEWPORT_MARGIN));
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - popWidth - VIEWPORT_MARGIN));

    setPosition((prev) => (
      prev.left === Math.round(left) && prev.top === Math.round(top) && prev.placement === placement
        ? prev
        : { left: Math.round(left), top: Math.round(top), placement }
    ));
  }, [anchorRef]);

  useEffect(() => {
    if (!open) {
      setActionError(null);
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    computePosition();
    const raf = window.requestAnimationFrame(computePosition);
    const el = popoverRef.current;
    const ro = typeof ResizeObserver !== "undefined" && el
      ? new ResizeObserver(() => computePosition())
      : null;
    if (ro && el) ro.observe(el);
    window.addEventListener("resize", computePosition);
    window.addEventListener("scroll", computePosition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", computePosition);
      window.removeEventListener("scroll", computePosition, true);
    };
  }, [
    actionError,
    computePosition,
    legacyChatCount,
    migrateDoneMsg,
    migrateError,
    open,
    specialists.length,
  ]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchorRef, onClose, open]);

  const handleSetChief = async (agent: AgentProfile) => {
    if (!onSetChiefPartner || settingChiefId) return;
    setSettingChiefId(agent.id);
    setActionError(null);
    try {
      await onSetChiefPartner(agent);
    } catch (err) {
      setActionError(
        errorMessageText(err, tr("设为首席搭档失败，请稍后重试。", "Failed to set Chief of Staff. Please try again.")),
      );
    } finally {
      setSettingChiefId(null);
    }
  };

  const handleMigrate = async () => {
    if (!onMigrateLegacyChats || migrating) return;
    setMigrating(true);
    setMigrateError(null);
    try {
      const res = await onMigrateLegacyChats();
      if (res) {
        const { migratedCount = 0, archivedEmptyCount = 0 } = res;
        if (migratedCount > 0 && archivedEmptyCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已归档 {migrated} 条历史私聊，清理 {empty} 条空白会话。",
              "Archived {migrated} legacy chats and cleaned {empty} empty.",
              { migrated: migratedCount, empty: archivedEmptyCount },
            ),
          );
        } else if (migratedCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已无损归档 {n} 条历史私聊至任务记录。",
              "Archived {n} legacy chats into task history.",
              { n: migratedCount },
            ),
          );
        } else if (archivedEmptyCount > 0) {
          setMigrateDoneMsg(
            tr("已清理 {n} 条空白历史会话。", "Cleaned up {n} empty legacy chats.", { n: archivedEmptyCount }),
          );
        } else {
          setMigrateDoneMsg(tr("历史私聊已全部归档。", "All legacy chats archived."));
        }
      }
    } catch (err) {
      setMigrateError(
        errorMessageText(err, tr("归档历史私聊失败，请稍后重试。", "Failed to archive legacy chats. Please try again.")),
      );
    } finally {
      setMigrating(false);
    }
  };

  if (!open || typeof document === "undefined") return null;

  const chiefEngineName = chiefProvider ? providerDisplayLabel(chiefProvider) : tr("Keyline AI", "Keyline AI");
  const chiefEffortRaw = readAgentReasoningEffort(chief);
  const chiefEffort = chiefEffortRaw
    ? formatReasoningEffortLabel(chiefEffortRaw, locale.startsWith("en") ? "en" : "zh")
    : undefined;
  const chiefSafety = safetyBadgeLabel(chief.executionSafetyMode, tr);
  const chiefMetaText = [chiefEngineName, chiefEffort, chiefSafety].filter(Boolean).join(" · ");
  const chiefDesc = chief.description?.trim() || chief.roleTitle?.trim() || "";
  const showLegacyStrip =
    (legacyChatCount > 0 && !isLegacyDismissed && Boolean(onMigrateLegacyChats))
    || Boolean(migrateDoneMsg)
    || Boolean(migrateError);

  return createPortal(
    <div
      ref={popoverRef}
      className="kl-chief-pop"
      role="dialog"
      aria-label={tr("首席搭档指挥面板", "Chief of Staff Command Panel")}
      data-placement={position.placement}
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
    >
      {/* Section 1: Chief Identity Header */}
      <div className="kl-chief-pop-head">
        <div className="kl-chief-pop-avatar">
          <PartnerAvatar
            agent={chief}
            size="lg"
            interactive
            gazeContainerRef={popoverRef}
            scene={chiefLive.avatarScene}
            dotState={chiefLive.isBusy ? "busy" : chiefProvider?.available === false ? "offline" : "ready"}
            onPetDoubleClick={() => {
              onClose();
              onConfigurePartner(chief, "appearance");
            }}
          />
        </div>
        <div className="kl-chief-pop-identity">
          <div className="kl-chief-pop-title-row">
            <strong className="kl-chief-pop-name">{chief.name}</strong>
            <span className="kl-chief-pop-role">{tr("首席搭档", "Chief of Staff")}</span>
          </div>
          <div className="kl-chief-pop-meta">
            {chiefProvider && <RuntimeEngineIcon provider={chiefProvider} size={12} />}
            <span className="kl-chief-pop-meta-text">{chiefMetaText}</span>
          </div>
          {chiefProvider?.available === false ? (
            <div className="kl-chief-pop-warn">{tr("绑定引擎当前未就绪", "Runtime engine unavailable")}</div>
          ) : chiefDesc ? (
            <p className="kl-chief-pop-desc" title={chiefDesc}>{chiefDesc}</p>
          ) : null}
        </div>
      </div>

      {/* Chief Quick Actions */}
      <div className="kl-chief-pop-quick-row">
        <button
          type="button"
          className="kl-chief-pop-quick-btn"
          onClick={() => {
            onClose();
            onOpenChiefMemory();
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5.5 3.2a2.5 2.5 0 0 0-2.5 2.5c0 .7.3 1.3.7 1.8-.5.5-.7 1.1-.7 1.8a2.5 2.5 0 0 0 2.5 2.5h.5v1h1.5v-9.6H5.5Z" />
            <path d="M10.5 3.2a2.5 2.5 0 0 1 2.5 2.5c0 .7-.3 1.3-.7 1.8.5.5.7 1.1.7 1.8a2.5 2.5 0 0 1-2.5 2.5H10v1H8.5v-9.6h2Z" />
          </svg>
          <span>{tr("全局记忆", "Global Memory")}</span>
        </button>
        <button
          type="button"
          className="kl-chief-pop-quick-btn"
          onClick={() => {
            onClose();
            onConfigurePartner(chief, "general");
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="2.5" y1="4.5" x2="13.5" y2="4.5" />
            <circle cx="6" cy="4.5" r="1.45" fill="currentColor" stroke="none" />
            <line x1="2.5" y1="8" x2="13.5" y2="8" />
            <circle cx="10.5" cy="8" r="1.45" fill="currentColor" stroke="none" />
            <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
            <circle cx="5" cy="11.5" r="1.45" fill="currentColor" stroke="none" />
          </svg>
          <span>{tr("配置首席", "Configure Chief")}</span>
        </button>
      </div>

      {actionError && (
        <div className="kl-chief-pop-alert" role="alert">
          <span className="kl-chief-pop-alert-text">{actionError}</span>
          <button
            type="button"
            className="kl-chief-pop-dismiss"
            aria-label={tr("关闭提示", "Dismiss")}
            onClick={() => setActionError(null)}
          >
            ×
          </button>
        </div>
      )}

      {/* Section 2: Subordinate Specialist Helpers */}
      <section className="kl-chief-pop-squad" aria-label={tr("专精帮手", "Specialists")}>
        <div className="kl-chief-pop-sec-head">
          <span className="kl-chief-pop-sec-title">
            {tr("专精帮手", "Specialists")}
            {specialists.length > 0 && (
              <span className="kl-chief-pop-sec-count">{specialists.length}</span>
            )}
          </span>
          <button
            type="button"
            className="kl-chief-pop-add-link"
            onClick={() => {
              onClose();
              onCreatePartner();
            }}
          >
            {tr("+ 添加", "+ Add")}
          </button>
        </div>

        {specialists.length > 0 ? (
          <div className="kl-chief-pop-helper-list" role="list">
            {specialists.map((ag) => {
              const prov = providersById.get(ag.runtimeProviderId);
              const engineName = prov ? providerDisplayLabel(prov) : tr("Keyline AI", "Keyline AI");
              const agentExts = externalChannelsByAgentId.get(ag.id) ?? [];
              let extPending = 0;
              for (const ch of agentExts) {
                extPending += pendingApprovalsByChannel.get(ch.id) ?? 0;
              }
              const live = resolvePartnerRowLiveStatus({
                agentId: ag.id,
                collapsedExternalChannelIds: agentExts.map((ch) => ch.id),
                liveRuns,
                activeAsyncCommands,
                fallbackActiveCount: activeRunCountByAgent[ag.id] ?? 0,
                pendingApprovalCount: extPending,
              });
              const isPromoting = settingChiefId === ag.id;
              const isOffline = prov?.available === false;
              const subText = live.isBusy
                ? `${engineName} · ${live.badgeLabel || tr("推进中", "Working")}`
                : isOffline
                  ? `${engineName} · ${tr("未就绪", "Unavailable")}`
                  : engineName;

              return (
                <div key={ag.id} className="kl-chief-pop-helper-row" role="listitem">
                  <PartnerAvatar
                    agent={ag}
                    size="xs"
                    animated={live.isBusy}
                    scene={live.avatarScene}
                    dotState={live.isBusy ? "busy" : isOffline ? "offline" : "ready"}
                  />
                  <div className="kl-chief-pop-helper-copy">
                    <span className="kl-chief-pop-helper-name">{ag.name}</span>
                    <span
                      className="kl-chief-pop-helper-sub"
                      data-busy={live.isBusy || undefined}
                      data-offline={isOffline || undefined}
                    >
                      {subText}
                    </span>
                  </div>
                  <div className="kl-chief-pop-helper-actions">
                    <button
                      type="button"
                      className="kl-chief-pop-action-btn"
                      onClick={() => {
                        onClose();
                        onDispatchTask(ag);
                      }}
                    >
                      {tr("派活", "Task")}
                    </button>
                    <button
                      type="button"
                      className="kl-chief-pop-action-btn"
                      onClick={() => {
                        onClose();
                        onConfigurePartner(ag, "general");
                      }}
                    >
                      {tr("配置", "Config")}
                    </button>
                    {onSetChiefPartner && (
                      <button
                        type="button"
                        className="kl-chief-pop-promote-btn"
                        disabled={Boolean(settingChiefId) || isOffline}
                        data-busy={isPromoting || undefined}
                        title={
                          isOffline
                            ? tr("该帮手绑定引擎当前不可用", "This helper's runtime engine is unavailable")
                            : tr("设为首席搭档", "Set as Chief of Staff")
                        }
                        aria-label={tr("将 {name} 设为首席搭档", "Set {name} as Chief of Staff", { name: ag.name })}
                        onClick={() => void handleSetChief(ag)}
                      >
                        <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M2.2 11.8h11.6l.9-6.2-3.4 2.3L8 3.4 4.7 7.9 1.3 5.6l.9 6.2Z" />
                          <path d="M2.6 13.6h10.8" />
                        </svg>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="kl-chief-pop-empty-note">
            {unusedAvailableEngine
              ? tr(
                  "本机已就绪「{engine}」，可添帮手做跨引擎复核",
                  "{engine} is ready locally — add a helper for cross-engine review",
                  { engine: providerDisplayLabel(unusedAvailableEngine) },
                )
              : tr(
                  "需要不同引擎、独立复核或飞书值守时可随时添加",
                  "Add specialists anytime for another engine, independent review, or Feishu duty",
                )}
          </div>
        )}

        <div className="kl-chief-pop-foot">
          <button
            type="button"
            className="kl-chief-pop-foot-link"
            onClick={() => {
              onClose();
              onCreatePartner();
            }}
          >
            {tr("+ 添加专精帮手", "+ Add Specialist")}
          </button>
          <button
            type="button"
            className="kl-chief-pop-foot-link"
            onClick={() => {
              onClose();
              onDiscoverMarketplace();
            }}
          >
            {tr("去广场发现", "Discover")}
          </button>
        </div>
      </section>

      {/* Section 3: Quiet One-Time Legacy Archive Strip */}
      {showLegacyStrip && (
        <div
          className="kl-chief-pop-legacy"
          data-tone={migrateError ? "error" : undefined}
          role={migrateError ? "alert" : "status"}
        >
          {migrateError ? (
            <>
              <span className="kl-chief-pop-legacy-text">{migrateError}</span>
              <span className="kl-chief-pop-legacy-actions">
                {legacyChatCount > 0 && onMigrateLegacyChats && (
                  <button
                    type="button"
                    className="kl-chief-pop-legacy-btn"
                    disabled={migrating}
                    onClick={() => void handleMigrate()}
                  >
                    {migrating ? tr("重试中…", "Retrying…") : tr("重试", "Retry")}
                  </button>
                )}
                <button
                  type="button"
                  className="kl-chief-pop-dismiss"
                  aria-label={tr("关闭提示", "Dismiss")}
                  onClick={() => setMigrateError(null)}
                >
                  ×
                </button>
              </span>
            </>
          ) : migrateDoneMsg ? (
            <>
              <span className="kl-chief-pop-legacy-text">{migrateDoneMsg}</span>
              <button
                type="button"
                className="kl-chief-pop-dismiss"
                aria-label={tr("关闭提示", "Dismiss")}
                onClick={() => setMigrateDoneMsg(null)}
              >
                ×
              </button>
            </>
          ) : (
            <>
              <span className="kl-chief-pop-legacy-text">
                {tr(
                  "检测到 {count} 条历史私聊",
                  "{count} legacy chats found",
                  { count: legacyChatCount },
                )}
              </span>
              <span className="kl-chief-pop-legacy-actions">
                <button
                  type="button"
                  className="kl-chief-pop-legacy-btn"
                  disabled={migrating}
                  onClick={() => void handleMigrate()}
                >
                  {migrating ? tr("归档中…", "Archiving…") : tr("一键归档", "Archive")}
                </button>
                <button
                  type="button"
                  className="kl-chief-pop-dismiss"
                  aria-label={tr("关闭提示", "Dismiss")}
                  onClick={() => {
                    setLocalLegacyDismissed(true);
                    onDismissLegacy?.();
                  }}
                >
                  ×
                </button>
              </span>
            </>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
