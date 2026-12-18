import { useI18n } from "../../shared/i18n.ts";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import {
  ApprovalsTabIcon,
  MobileNavBar,
  RefreshIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileApprovalsTab({
  store,
  onOpenMatter,
}: {
  store: MobileWorkspaceStore;
  onOpenMatter: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const approvals = store.pendingApprovals;

  return (
    <>
      <MobileNavBar
        title={tr("审批", "Approvals")}
        subtitle={
          approvals.length > 0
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

      <div className="m-scroll">
        <div className="m-tab-scroll-pad">
          {approvals.length === 0 ? (
            <div className="m-empty">
              <div className="m-empty-icon">
                <ApprovalsTabIcon active />
              </div>
              <h3>{tr("暂无待审批事项", "No Pending Approvals")}</h3>
              <p>
                {tr(
                  "当电脑上的 AI 伙伴遇到高风险命令、关键方案拍板或外部发送确认时，会实时推送到这里供你一键审批。",
                  "When AI Partners on your computer pause for command confirmation, plan decisions, or external sends, they appear here in real time.",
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
            approvals.map((ap) => (
              <MobileApprovalCard
                key={ap.id}
                approval={ap}
                store={store}
                onOpenMatter={onOpenMatter}
              />
            ))
          )}
        </div>
      </div>
    </>
  );
}
