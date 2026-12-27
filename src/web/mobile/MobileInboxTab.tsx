import { useMemo, useState, type ReactNode } from "react";
import type { ApprovalRequest, Channel } from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import {
  APPROVAL_ACTION_KIND_LABELS,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
} from "../../shared/approval-presentation.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import type { DeviceScopedMatter } from "../../shared/device-bundle-cache.ts";
import { useI18n } from "../../shared/i18n.ts";
import { matterAttention, pendingByMatter, type MatterAttentionTarget } from "../../shared/matter-attention.ts";
import { resolveMatterSidebarStatus } from "../../shared/matter-disposition.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  ChevronRightIcon,
  ExternalMessagesIcon,
  InboxTabIcon,
  MobileBottomSheet,
  MobileNavBar,
  RefreshIcon,
} from "./MobilePrimitives.tsx";
import {
  buildMobilePartnerRows,
  filterMobileMatters,
  formatMobileTime,
  isMobileChannelUnread,
  mobileCardSummary,
} from "./mobile-helpers.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileInboxTab({
  store,
  leading,
  onOpenMatter,
  onOpenChat,
  onOpenExternalChannels,
}: {
  store: MobileWorkspaceStore;
  leading: ReactNode;
  onOpenMatter: (taskId: string, target?: MatterAttentionTarget) => void;
  onOpenChat: (target: MobileChatTarget) => void;
  onOpenExternalChannels: () => void;
}) {
  const { tr } = useI18n();
  const approvals = store.pendingApprovals;
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const showDeviceTag = store.isAllDevicesMode && store.workstations.length > 1;
  const devicesById = useMemo(
    () => new Map(store.workstations.map(d => [d.deviceId, deviceDisplayName(d)])),
    [store.workstations],
  );

  const selectedApproval = useMemo(
    () => (selectedApprovalId ? approvals.find((a) => a.id === selectedApprovalId) ?? null : null),
    [approvals, selectedApprovalId],
  );

  const pendingApprovalsByMatter = useMemo(
    () => pendingByMatter(approvals),
    [approvals],
  );

  // Matters requiring user review / reply across all devices (excluding ones already listed purely as approvals if preferred, or keeping all my_turn matters cleanly grouped).
  const myTurnMatters = useMemo(() => {
    const { items } = filterMobileMatters({
      matters: store.matters,
      filter: "my_turn",
      projectId: "all",
      query: "",
      agentsById: store.agentsById,
      pendingApprovalsByMatter,
    });
    return items as DeviceScopedMatter[];
  }, [store.matters, store.agentsById, pendingApprovalsByMatter]);

  const { externalChannels } = useMemo(
    () =>
      buildMobilePartnerRows({
        agents: store.agents ?? [],
        channels: store.channels ?? [],
        approvals,
        liveRuns: store.liveRuns ?? [],
        activeAsyncCommands: store.activeAsyncCommands ?? [],
        activeRunCountsByAgent: store.activeRunCountsByAgent,
        matters: store.matters ?? [],
        secretaryAgentId: store.secretaryAgentId,
        providers: store.providers,
        legacyMigratableChannelIds: store.legacyMigratableChannelIds,
      }),
    [
      store.agents,
      store.channels,
      approvals,
      store.liveRuns,
      store.activeAsyncCommands,
      store.activeRunCountsByAgent,
      store.matters,
      store.secretaryAgentId,
      store.providers,
      store.legacyMigratableChannelIds,
    ],
  );

  const unreadExternalChannels = useMemo(
    () => externalChannels.filter(ch => isMobileChannelUnread(ch)),
    [externalChannels],
  );

  const totalCount = approvals.length + myTurnMatters.length + unreadExternalChannels.length;
  const isEmpty = approvals.length === 0 && myTurnMatters.length === 0 && externalChannels.length === 0;

  const resolveApprovalDeviceName = (ap: ApprovalRequest): string | undefined => {
    const rec = ap as unknown as Record<string, unknown>;
    const id = typeof rec.requestDeviceId === "string" ? rec.requestDeviceId
      : typeof rec.sourceDeviceId === "string" ? rec.sourceDeviceId : undefined;
    if (id && devicesById.has(id)) return devicesById.get(id);
    if (typeof rec.requestDeviceName === "string" && rec.requestDeviceName.trim()) return rec.requestDeviceName.trim();
    if (typeof rec.sourceDeviceName === "string" && rec.sourceDeviceName.trim()) return rec.sourceDeviceName.trim();
    return undefined;
  };

  const openExternalChannel = (ch: Channel) => {
    const primaryAgent = ch.primaryAgentId ? store.agentsById.get(ch.primaryAgentId) : undefined;
    onOpenChat({
      channelId: ch.id,
      agentId: ch.primaryAgentId,
      title: ch.title || ch.id,
      subtitle: primaryAgent?.name,
    });
  };

  return (
    <>
      <MobileNavBar
        left={leading}
        title={tr("待处理", "Inbox")}
        subtitle={totalCount > 0
          ? tr("{count} 项需要你关注", "{count} items need attention", { count: totalCount })
          : null}
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            aria-label={tr("刷新待处理", "Refresh inbox")}
            disabled={store.refreshing}
            onClick={() => { void store.refreshWorkspace({ silent: false }); }}
          >
            <RefreshIcon spinning={store.refreshing} />
          </button>
        }
      />

      {isEmpty ? (
        <div className="m-empty">
          <div className="m-empty-icon">
            <InboxTabIcon active />
          </div>
          <h3>
            {store.anyWorkstationOnline
              ? tr("全部处理完毕", "All caught up")
              : tr("电脑上线后可实时处理待办", "Connect a computer to review items live")}
          </h3>
          <p>
            {tr("来自所有设备的待审批、待确认交付与外部消息会汇集在这里。", "Pending approvals, deliverables waiting for review, and external messages across all devices appear here.")}
          </p>
        </div>
      ) : (
        <div className="m-inbox-sections">
          {approvals.length > 0 && (
            <section className="m-inbox-section" aria-label={tr("待审批", "Pending Approvals")}>
              <div className="m-inbox-section-head">
                <span>{tr("待审批", "Pending Approvals")}</span>
                <span className="m-inbox-section-count">{approvals.length}</span>
              </div>
              <div className="m-flat-list">
                {approvals.map((ap) => {
                  const detail = extractApprovalDetailSummary(ap);
                  const title = formatApprovalDisplayTitle(ap);
                  const kindLabel = APPROVAL_ACTION_KIND_LABELS[ap.actionKind] ?? ap.actionKind;
                  const isSecretInput = ap.actionKind === "secret_input";
                  const agent = store.agentsById.get(ap.agentId);
                  const agentName = agent?.name
                    ?? (typeof (ap as unknown as Record<string, unknown>).agentName === "string"
                      ? String((ap as unknown as Record<string, unknown>).agentName)
                      : undefined);
                  const preview = mobileCardSummary(ap.summary || detail.instantSummary || detail.reason || "") || detail.command || "";
                  const deviceName = showDeviceTag ? resolveApprovalDeviceName(ap) : undefined;

                  return (
                    <button
                      key={ap.id}
                      type="button"
                      className="m-flat-row has-avatar is-approval"
                      onClick={() => setSelectedApprovalId(ap.id)}
                    >
                      <PartnerAvatar
                        agent={agent}
                        size="md"
                        fallbackLabel={(agentName || "AI").slice(0, 2)}
                      />
                      <div className="m-cell-body">
                        <div className="m-cell-top">
                          <span className="m-cell-title">{title}</span>
                          <span className="m-cell-time">{formatMobileTime(ap.createdAt)}</span>
                        </div>
                        {preview && (
                          <div className="m-cell-sub m-approval-row-preview">{preview}</div>
                        )}
                        <div className="m-approval-row-meta">
                          <span className={`m-pill ${isSecretInput ? "is-danger" : "is-warn"}`}>{kindLabel}</span>
                          {detail.reversibilityLabel && (
                            <span className={`m-pill ${detail.reversibility === "one_way" ? "is-danger" : "is-muted"}`}>
                              {detail.reversibilityLabel}
                            </span>
                          )}
                          {deviceName && <span className="m-task-device-tag">{deviceName}</span>}
                          {agentName && <span className="m-approval-row-agent">{agentName}</span>}
                        </div>
                      </div>
                      <ChevronRightIcon />
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {myTurnMatters.length > 0 && (
            <section className="m-inbox-section" aria-label={tr("待确认与新交付", "Needs Review & Updates")}>
              <div className="m-inbox-section-head">
                <span>{tr("待确认与新交付", "Needs Review & Updates")}</span>
                <span className="m-inbox-section-count">{myTurnMatters.length}</span>
              </div>
              <div className="m-flat-list">
                {myTurnMatters.map((matter) => {
                  const approval = pendingApprovalsByMatter.get(matter.task.id);
                  const attention = matterAttention(matter, approval);
                  const summary = mobileCardSummary(attention?.text || matter.bossSummary || "") || matter.task.text;
                  const pendingCount = Math.max(matter.pendingDecisionCount ?? 0, approval ? 1 : 0);
                  const sidebarStatus = resolveMatterSidebarStatus(matter, tr("推进中", "Running"), {
                    pendingApprovalCount: pendingCount,
                  });
                  const updatedAt = matter.lastDeliveredAt ?? matter.task.updatedAt ?? matter.task.createdAt;
                  const deviceLabel = showDeviceTag ? matter.sourceDeviceName : undefined;
                  return (
                    <div
                      key={`${matter.sourceDeviceId ?? ""}:${matter.task.id}`}
                      className="m-flat-row is-task"
                      onClick={() => onOpenMatter(matter.task.id, attention?.target)}
                    >
                      <span className="m-task-glyph-col">
                        <MatterStatusGlyph kind={matter.sourceDeviceOffline ? "waiting" : sidebarStatus.iconKind} />
                      </span>
                      <div className="m-cell-body">
                        <div className="m-cell-top" style={{ alignItems: "flex-start" }}>
                          <button type="button" className="m-task-title">
                            {matter.task.title || tr("未命名任务", "Untitled Task")}
                          </button>
                          <span className="m-cell-time">{formatMobileTime(updatedAt)}</span>
                        </div>
                        {summary && summary.trim() !== matter.task.title?.trim() && (
                          <p className="m-task-summary">{summary}</p>
                        )}
                        <div className="m-task-foot">
                          <div className="m-task-owner">
                            {deviceLabel && (
                              <span className={`m-task-device-tag${matter.sourceDeviceOffline ? " is-offline" : ""}`}>
                                {matter.sourceDeviceOffline
                                  ? tr("{name} · 离线缓存", "{name} · Cached", { name: deviceLabel })
                                  : deviceLabel}
                              </span>
                            )}
                          </div>
                          {sidebarStatus.railTag && (
                            <span className={`m-pill is-${sidebarStatus.railTag.tone}`}>
                              {sidebarStatus.railTag.label}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {externalChannels.length > 0 && (
            <section className="m-inbox-section" aria-label={tr("外部消息", "External Messages")}>
              <div className="m-inbox-section-head">
                <span>{tr("外部消息", "External Messages")}</span>
                <button
                  type="button"
                  className="m-device-action"
                  style={{ minHeight: 28, padding: "2px 6px", fontSize: 12 }}
                  onClick={onOpenExternalChannels}
                >
                  {tr("查看全部 ({n})", "View all ({n})", { n: externalChannels.length })}
                </button>
              </div>
              <div className="m-flat-list">
                {(unreadExternalChannels.length > 0 ? unreadExternalChannels : externalChannels).slice(0, 5).map((ch) => {
                  const unread = isMobileChannelUnread(ch);
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      className="m-flat-row"
                      onClick={() => openExternalChannel(ch)}
                    >
                      <span className="m-task-glyph-col">
                        <ExternalMessagesIcon />
                      </span>
                      <div className="m-cell-body">
                        <div className="m-cell-top">
                          <span className="m-cell-title">{ch.title || ch.id}</span>
                          <span className="m-cell-time">{formatMobileTime(ch.lastReplyAt ?? ch.lastActivityAt ?? ch.updatedAt)}</span>
                        </div>
                        {ch.description && (
                          <div className="m-cell-sub">{ch.description}</div>
                        )}
                      </div>
                      {unread && <span className="m-unread-dot" aria-label={tr("未读", "Unread")} />}
                      <ChevronRightIcon />
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}

      <MobileBottomSheet
        open={Boolean(selectedApproval)}
        title={tr("审批详情", "Approval Details")}
        tall
        onClose={() => setSelectedApprovalId(null)}
      >
        {selectedApproval && (
          <MobileApprovalCard
            key={selectedApproval.id}
            approval={selectedApproval}
            store={store}
            inSheet
            onOpenMatter={(taskId) => {
              setSelectedApprovalId(null);
              onOpenMatter(taskId);
            }}
            onResolved={() => setSelectedApprovalId(null)}
          />
        )}
      </MobileBottomSheet>
    </>
  );
}
