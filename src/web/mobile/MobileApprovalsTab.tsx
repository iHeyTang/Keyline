import { useMemo, useState, type ReactNode } from "react";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import {
  APPROVAL_ACTION_KIND_LABELS,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
} from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import {
  ApprovalsTabIcon,
  ChevronRightIcon,
  MobileBottomSheet,
  MobileNavBar,
  RefreshIcon,
} from "./MobilePrimitives.tsx";
import { formatMobileTime, mobileCardSummary } from "./mobile-helpers.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileApprovalsTab({
  store,
  leading,
  onOpenMatter,
}: {
  store: MobileWorkspaceStore;
  leading: ReactNode;
  onOpenMatter: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const approvals = store.pendingApprovals;
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);

  const selectedApproval = useMemo(
    () => (selectedApprovalId ? approvals.find((a) => a.id === selectedApprovalId) ?? null : null),
    [approvals, selectedApprovalId],
  );

  return (
    <>
      <MobileNavBar
        left={leading}
        title={tr("审批", "Approvals")}
        subtitle={
          !store.workstationOnline ? null
          : approvals.length > 0
            ? tr("{count} 项等待你确认", "{count} waiting for you", { count: approvals.length })
            : tr("全部已处理", "All caught up")
        }
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            aria-label={tr("刷新审批", "Refresh approvals")}
            onClick={() => { void store.refreshWorkspace({ silent: false }); }}
          >
            <RefreshIcon spinning={store.refreshing} />
          </button>
        }
      />

      {approvals.length === 0 ? (
        <div className="m-empty">
          <div className="m-empty-icon">
            <ApprovalsTabIcon active />
          </div>
          <h3>{store.workstationOnline ? tr("暂无待审批事项", "No Pending Approvals") : tr("电脑上线后可查看审批", "Review requests when the computer returns")}</h3>
          <p>
            {tr(
              "所选电脑在线时，你可以在这里确认伙伴的操作请求。",
              "Review partner requests here while the selected computer is online.",
            )}
          </p>
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-sm"
            style={{ marginTop: 6 }}
            onClick={() => { void store.refreshWorkspace({ silent: false }); }}
          >
            {tr("检查最新状态", "Check for Updates")}
          </button>
        </div>
      ) : (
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
                    {agentName && <span className="m-approval-row-agent">{agentName}</span>}
                  </div>
                </div>
                <ChevronRightIcon />
              </button>
            );
          })}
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
