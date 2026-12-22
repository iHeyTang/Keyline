import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MatterSummary, MatterTokenBreakdown, MatterUsage, TaskProject } from "../../packages/agent/protocol.ts";
import { attachTooltip } from "../../packages/ui/tooltip.js";
import { formatAsyncElapsed } from "../shared/async-command-presentation";
import { copyableBrowserText } from "../shared/composer-syntax";
import { getMatterCurrentStateLine } from "../shared/matter-disposition";
import { tr } from "../shared/i18n";
import { triggerBrief } from "../shared/trigger-brief";
import { formatExactTokens } from "../shared/turn-details-presentation";
import { TaskProjectHeading } from "./TaskProjectLabel";
import { workspaceRpc } from "./workspace-window-helpers";

function TokenRows({ label, rows }: { label: string; rows: MatterTokenBreakdown[] }) {
  if (!rows.length) return null;
  return (
    <div className="pp-task-preview-breakdown">
      <span>{label}</span>
      <div>
        {rows.map(row => (
          <div className="pp-task-preview-usage-row" key={row.id ?? ""}>
            <span>{row.name || row.id || tr("未知", "Unknown")}</span>
            <span>{formatExactTokens(row.tokens)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function TaskUsageSummary({ usage }: { usage: MatterUsage }) {
  const { durationMs, totalTokens, unreportedRuns } = usage;
  const missingAll = !totalTokens && unreportedRuns > 0;
  return (
    <>
      <div className="pp-task-preview-totals">
        <div>
          {tr("实际运行", "Active time")}
          <strong>{durationMs > 0 && durationMs < 1000 ? tr("< 1 秒", "< 1s") : formatAsyncElapsed(durationMs)}</strong>
        </div>
        <div>
          {tr("Token 总计", "Total tokens")}
          <strong>{missingAll ? tr("未上报", "Not reported") : formatExactTokens(totalTokens)}</strong>
        </div>
      </div>
      <TokenRows label={tr("引擎", "Engine")} rows={usage.byProvider} />
      <TokenRows label={tr("伙伴", "Partner")} rows={usage.byAgent} />
      {!missingAll && unreportedRuns > 0 && (
        <div className="pp-task-preview-note">
          {tr("有 {count} 次运行未上报 Token，合计仅含已上报用量。",
            "Tokens exclude {count} runs with no usage report.", { count: unreportedRuns })}
        </div>
      )}
    </>
  );
}

function TaskUsage({ taskId, active }: { taskId: string; active: boolean }) {
  const [usage, setUsage] = useState<MatterUsage | null>();
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    async function refresh() {
      try {
        const data = await workspaceRpc<MatterUsage>("matter_usage", { taskId });
        if (disposed) return;
        setUsage(data ?? null);
        if (data && (data.running || active)) timer = window.setTimeout(refresh, 3000);
      } catch {
        if (!disposed) setUsage(null);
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
      {usage ? <TaskUsageSummary usage={usage} /> : (
        <div className="pp-task-preview-note">
          {usage === null ? tr("暂时无法获取运行统计", "Usage unavailable") : tr("正在读取运行统计…", "Loading usage…")}
        </div>
      )}
    </div>
  );
}

export function TaskRailPreview({ id, matter, project, subtitle }: {
  id: string;
  matter: MatterSummary;
  project?: TaskProject;
  subtitle: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const row = ref.current?.parentElement;
    if (row) return attachTooltip(row, { hoverable: true, onOpenChange: setOpen });
  }, []);

  const { task } = matter;
  const projectText = project?.description?.trim() || project?.summary?.trim();
  const text = task.text?.trim() ?? "";
  const brief = triggerBrief(task.automationSource, text)
    ?? (task.automationSource?.kind === "signal_flow" ? "" : copyableBrowserText(text));
  const description = [brief, getMatterCurrentStateLine(matter)].find(value =>
    value && value !== task.title && value !== subtitle && value !== projectText);
  return (
    <div ref={ref} id={id} className="keyline-tooltip pp-task-rail-preview" role="tooltip" popover="manual"
      onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
      {project && (
        <div className="pp-task-preview-project">
          <TaskProjectHeading project={project} />
          {projectText && projectText !== project.name && <span>{projectText}</span>}
        </div>
      )}
      <strong className="pp-task-preview-title">{task.title}</strong>
      {description && <div className="pp-task-preview-description">{description}</div>}
      {subtitle && subtitle !== task.title && <div className="pp-task-preview-subtitle">{subtitle}</div>}
      {open && <TaskUsage taskId={task.id} active={!!matter.hasActiveTaskWork} />}
    </div>
  );
}
