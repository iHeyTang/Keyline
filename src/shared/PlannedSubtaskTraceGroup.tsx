import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { useI18n } from "./i18n.ts";
import type { PlannedSubtaskTraceGroup as TraceGroup } from "./matter-thread-order.ts";
import "./planned-subtask-trace.css";

export function PlannedSubtaskTraceGroup({
  group,
  renderChild,
  reveal = false,
}: {
  group: TraceGroup;
  renderChild: (child: TraceGroup["children"][number]) => ReactNode;
  reveal?: boolean;
}) {
  const { tr } = useI18n();
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (reveal && details.current) details.current.open = true;
  }, [reveal]);
  const total = group.children.length;
  const complete = group.children.filter(({ entry }) =>
    (entry.item.metadata?.status ?? entry.item.subKind) === "completed").length;
  return (
    <details className="planned-subtask-trace" data-fallback={group.fallback || undefined} ref={details}>
      <summary>
        <span aria-hidden="true" className="planned-subtask-trace-icon">›</span>
        <span>{tr("后台子任务（{count}）", "Background subtasks ({count})", { count: total })}</span>
        <span className="planned-subtask-trace-count">
          {complete === total ? tr("全部完成", "All completed") : tr("{done}/{total} 已完成", "{done}/{total} completed", { done: complete, total })}
        </span>
      </summary>
      <div className="planned-subtask-trace-children">
        {group.children.map((child) => <Fragment key={child.entry.id}>{renderChild(child)}</Fragment>)}
      </div>
    </details>
  );
}
