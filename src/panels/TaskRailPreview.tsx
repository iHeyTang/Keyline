import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentProfile, MatterSummary, MatterUsage, RuntimeProviderRecord, TaskProject } from "../../packages/agent/protocol.ts";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import { attachTooltip } from "../../packages/ui/tooltip.js";
import { formatAsyncElapsed } from "../shared/async-command-presentation";
import { copyableBrowserText } from "../shared/composer-syntax";
import { getMatterCurrentStateLine } from "../shared/matter-disposition";
import { tr } from "../shared/i18n";
import { triggerBrief } from "../shared/trigger-brief";
import { formatExactTokens } from "../shared/turn-details-presentation";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { TaskProjectHeading } from "./TaskProjectLabel";
import { workspaceRpc } from "./workspace-window-helpers";

type UsageIdentities = {
  agentsById: ReadonlyMap<string, AgentProfile>;
  providersById?: ReadonlyMap<string, RuntimeProviderRecord>;
};

const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function TokenCount({ value }: { value: number }) {
  const exact = formatExactTokens(value);
  return (
    <span className="pp-task-preview-tokens" title={value >= 1000 ? exact : undefined} aria-label={exact}>
      {compactTokens.format(value)}
    </span>
  );
}

type UsageProps = UsageIdentities & { usage: MatterUsage };

function TokenBreakdown({ usage, agentsById, providersById }: UsageProps) {
  const [group, setGroup] = useState<"byProvider" | "byAgent">("byProvider");
  const { byProvider, byAgent } = usage;
  if (!byProvider.length && !byAgent.length) return null;
  const showAgents = byAgent.length > 0 && (group === "byAgent" || !byProvider.length);
  const rows = showAgents ? byAgent : byProvider;
  return (
    <div className="pp-task-preview-breakdown">
      <SegmentedCapsule aria-label={tr("Token 明细", "Token breakdown")}>
        <Button aria-pressed={!showAgents} disabled={!byProvider.length} onClick={() => setGroup("byProvider")}>
          {tr("引擎", "Engines")} <span>{byProvider.length}</span>
        </Button>
        <Button aria-pressed={showAgents} disabled={!byAgent.length} onClick={() => setGroup("byAgent")}>
          {tr("伙伴", "Partners")} <span>{byAgent.length}</span>
        </Button>
      </SegmentedCapsule>
      {rows.map(row => {
        const id = row.id ?? "";
        const agent = showAgents ? agentsById.get(id) : undefined;
        const provider = showAgents ? undefined : providersById?.get(id);
        const name = agent?.name || provider?.name || row.name || id || tr("未知", "Unknown");
        return (
          <div className="pp-task-preview-usage-row" key={id}>
            {showAgents ? (
              <PartnerAvatar agent={agent ?? row} size="xs" />
            ) : (
              <RuntimeEngineIcon provider={provider ?? { id, name, kind: "cli_process" }} size={18} />
            )}
            <span>{name}</span>
            <TokenCount value={row.tokens} />
          </div>
        );
      })}
    </div>
  );
}

function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  return safe > 0 && safe < 1000 ? tr("< 1 秒", "< 1s") : formatAsyncElapsed(safe);
}

export function TaskUsageSummary({ usage, ...identities }: UsageProps) {
  const { durationMs, humanWaitMs, totalTokens, unreportedRuns } = usage;
  const missingAll = !totalTokens && unreportedRuns > 0;
  const hasHumanWait = typeof humanWaitMs === "number" && Number.isFinite(humanWaitMs);
  return (
    <>
      <div className="pp-task-preview-totals">
        <div>
          {tr("实际运行", "Active time")}
          <strong>{formatDuration(durationMs)}</strong>
        </div>
        {hasHumanWait && (
          <div
            title={tr(
              "审批、决策、接管等需要人工介入时的等待时长（不含正常轮次间隔）",
              "Time waiting for human approvals, decisions, or takeovers (excludes idle gaps between completed turns)",
            )}
          >
            {tr("等待人工", "Human wait")}
            <strong>{formatDuration(humanWaitMs)}</strong>
          </div>
        )}
        <div>
          {tr("Token 总计", "Total tokens")}
          <strong>{missingAll ? tr("未上报", "Not reported") : <TokenCount value={totalTokens} />}</strong>
        </div>
      </div>
      <TokenBreakdown usage={usage} {...identities} />
      {!missingAll && unreportedRuns > 0 && (
        <div className="pp-task-preview-note">
          {tr("有 {count} 次运行未上报 Token，合计仅含已上报用量。",
            "Tokens exclude {count} runs with no usage report.", { count: unreportedRuns })}
        </div>
      )}
    </>
  );
}

const recentUsageCache = new Map<string, MatterUsage>();
function rememberUsage(taskId: string, usage: MatterUsage) {
  recentUsageCache.delete(taskId);
  recentUsageCache.set(taskId, usage);
  if (recentUsageCache.size > 64) {
    const oldest = recentUsageCache.keys().next().value;
    if (oldest !== undefined) recentUsageCache.delete(oldest);
  }
}

function TaskUsage({ taskId, active, ...identities }: UsageIdentities & { taskId: string; active: boolean }) {
  const [usage, setUsage] = useState<MatterUsage | null | undefined>(() => recentUsageCache.get(taskId));
  useEffect(() => {
    setUsage(recentUsageCache.get(taskId));
    let disposed = false;
    let timer: number | undefined;
    async function refresh() {
      if (typeof document !== "undefined" && document.hidden) {
        if (!disposed && active) timer = window.setTimeout(refresh, 3000);
        return;
      }
      try {
        const data = await workspaceRpc<MatterUsage>("matter_usage", { taskId });
        if (disposed) return;
        if (data) rememberUsage(taskId, data);
        setUsage(data ?? null);
        if (data && (data.running || data.waitingForHuman || active)) timer = window.setTimeout(refresh, 3000);
      } catch {
        if (!disposed) setUsage((prev) => prev ?? null);
      }
    }
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [taskId, active]);
  return (
    <div className="pp-task-preview-usage">
      {usage ? <TaskUsageSummary usage={usage} {...identities} /> : (
        <div className="pp-task-preview-note">
          {usage === null ? tr("暂时无法获取运行统计", "Usage unavailable") : tr("正在读取运行统计…", "Loading usage…")}
        </div>
      )}
    </div>
  );
}

export interface TaskRailPreviewAction {
  label: string;
  tone?: "default" | "warn";
  busy?: boolean;
  onClick: () => void;
}

export function TaskRailPreview({
  id,
  matter,
  project,
  subtitle,
  quickAction,
  secondaryAction,
  ...identities
}: UsageIdentities & {
  id: string;
  matter: MatterSummary;
  project?: TaskProject;
  subtitle: string;
  quickAction?: TaskRailPreviewAction;
  secondaryAction?: TaskRailPreviewAction;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const row = ref.current?.parentElement;
    if (row) return attachTooltip(row, { hoverable: true, onOpenChange: setOpen });
  }, []);

  const closePopover = () => {
    try {
      ref.current?.hidePopover?.();
    } catch { /* ignore */ }
  };

  const { task } = matter;
  const owner = identities.agentsById.get(matter.ownerAgentId);
  const showOwner = owner?.name && (subtitle === owner.name || subtitle.startsWith(owner.name + " · "));
  const text = task.text?.trim() ?? "";
  const brief = triggerBrief(task.automationSource, text)
    ?? (task.automationSource?.kind === "signal_flow" ? "" : copyableBrowserText(text));
  const description = [brief, getMatterCurrentStateLine(matter)].find(value =>
    value && value !== task.title && value !== subtitle);
  return (
    <div ref={ref} id={id} className="keyline-tooltip pp-task-rail-preview" role="group" aria-label={tr("任务概览", "Task overview")} popover="manual"
      onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
      {project && <TaskProjectHeading project={project} />}
      <strong className="pp-task-preview-title">{task.title}</strong>
      {description && <div className="pp-task-preview-description">{description}</div>}
      {subtitle && subtitle !== task.title && (
        <div className="pp-task-preview-subtitle">
          {open && showOwner && <PartnerAvatar agent={owner} size="xs" />}
          {subtitle}
        </div>
      )}
      {open && (
        <TaskUsage
          taskId={task.id}
          active={!!matter.hasActiveTaskWork || (matter.pendingDecisionCount ?? 0) > 0}
          {...identities}
        />
      )}
      {(quickAction || secondaryAction) && (
        <div className="pp-task-preview-actions">
          {quickAction && (
            <button
              type="button"
              className="pp-task-preview-action-btn"
              data-primary="true"
              data-tone={quickAction.tone ?? "default"}
              disabled={quickAction.busy}
              onClick={() => {
                closePopover();
                quickAction.onClick();
              }}
            >
              {quickAction.label}
            </button>
          )}
          {secondaryAction && (
            <button
              type="button"
              className="pp-task-preview-action-btn"
              disabled={secondaryAction.busy}
              onClick={() => {
                closePopover();
                secondaryAction.onClick();
              }}
            >
              {secondaryAction.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
