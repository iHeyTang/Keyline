import type {
  AbnormalExitRecoveryItem,
  AbnormalExitRecoveryRecord,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface AbnormalExitModalCopy {
  title: string;
  description: string;
  primaryLabel: string;
  secondaryLabel: string;
}

export function formatAbnormalExitModalCopy(
  record: Pick<AbnormalExitRecoveryRecord, "reason" | "items">,
  selectedCount: number,
  busy = false,
): AbnormalExitModalCopy {
  const total = record.items.length;
  const clampedSelected = Math.max(0, Math.min(total, selectedCount));
  const title = record.reason === "worker_crash"
    ? tr("检测到 Agent 运行时异常中断", "Agent Runtime Interrupted Unexpectedly")
    : tr("检测到上次应用异常退出", "Unexpected App Exit Detected");
  const description = record.reason === "worker_crash"
    ? (total === 1
      ? tr(
        "刚才运行时异常中断时，有 {total} 个任务正在执行。上下文与工作区进展已保留，是否一键继续？",
        "1 task was running when the runtime stopped unexpectedly. Context and workspace progress were preserved—would you like to resume?",
        { total },
      )
      : tr(
        "刚才运行时异常中断时，有 {total} 个任务正在执行。上下文与工作区进展已保留，是否一键继续？",
        "{total} tasks were running when the runtime stopped unexpectedly. Context and workspace progress were preserved—would you like to resume?",
        { total },
      ))
    : (total === 1
      ? tr(
        "上一回应用异常退出时，有 {total} 个任务正在执行并被中断。上下文与工作区进展已保留，是否一键全部继续？",
        "1 task was interrupted when the app exited unexpectedly. Context and workspace progress were preserved—would you like to resume?",
        { total },
      )
      : tr(
        "上一回应用异常退出时，有 {total} 个任务正在执行并被中断。上下文与工作区进展已保留，是否一键全部继续？",
        "{total} tasks were interrupted when the app exited unexpectedly. Context and workspace progress were preserved—would you like to resume all?",
        { total },
      ));

  let primaryLabel: string;
  if (busy) {
    primaryLabel = tr("正在恢复…", "Resuming…");
  } else if (clampedSelected <= 0) {
    primaryLabel = tr("请选择要继续的任务", "Select tasks to resume");
  } else if (clampedSelected === total) {
    primaryLabel = total > 1
      ? tr("一键全部继续（{total}）", "Resume All ({total})", { total })
      : tr("立即继续任务", "Resume Task Now");
  } else {
    primaryLabel = tr("继续所选任务（{count}）", "Resume Selected ({count})", { count: clampedSelected });
  }

  return {
    title,
    description,
    primaryLabel,
    secondaryLabel: tr("暂不继续", "Not Now"),
  };
}

export function formatAbnormalExitItemBadge(item: Pick<AbnormalExitRecoveryItem, "kind">): string {
  return item.kind === "direct_chat" ? tr("对话", "Chat") : tr("任务", "Task");
}

export function formatAbnormalExitItemMeta(
  item: Pick<AbnormalExitRecoveryItem, "detail" | "agentName" | "projectName" | "orgName">,
  showOrgBadge: boolean,
): string[] {
  const parts: string[] = [];
  if (showOrgBadge && item.orgName?.trim()) parts.push(item.orgName.trim());
  if (item.projectName?.trim()) parts.push(item.projectName.trim());
  if (item.agentName?.trim()) parts.push(item.agentName.trim());
  if (item.detail?.trim()) parts.push(item.detail.trim());
  return parts;
}

export function formatAbnormalExitResumeWhisper(resumedCount: number, skippedCount = 0): string {
  if (resumedCount > 0) {
    return resumedCount === 1
      ? tr("已恢复 1 个中断任务，正在继续执行", "Resumed 1 interrupted task")
      : tr("已一键恢复 {count} 个中断任务，正在继续执行", "Resumed {count} interrupted tasks", { count: resumedCount });
  }
  if (skippedCount > 0) {
    return tr("所选任务已不在中断状态，无需重复恢复", "Selected tasks are no longer interrupted and do not need recovery");
  }
  return tr("未恢复任何中断任务", "No interrupted tasks were resumed");
}
