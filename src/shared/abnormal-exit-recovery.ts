import type {
  AbnormalExitRecoveryItem,
  AbnormalExitRecoveryRecord,
} from "../../packages/agent/protocol.ts";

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
    ? "检测到 Agent 运行时异常中断"
    : "检测到上次应用异常退出";
  const description = record.reason === "worker_crash"
    ? `刚才运行时异常中断时，有 ${total} 个任务正在执行。上下文与工作区进展已保留，是否一键继续？`
    : `上一回应用异常退出时，有 ${total} 个任务正在执行并被中断。上下文与工作区进展已保留，是否一键全部继续？`;

  let primaryLabel: string;
  if (busy) {
    primaryLabel = "正在恢复…";
  } else if (clampedSelected <= 0) {
    primaryLabel = "请选择要继续的任务";
  } else if (clampedSelected === total) {
    primaryLabel = total > 1 ? `一键全部继续（${total}）` : "立即继续任务";
  } else {
    primaryLabel = `继续所选任务（${clampedSelected}）`;
  }

  return {
    title,
    description,
    primaryLabel,
    secondaryLabel: "暂不继续",
  };
}

export function formatAbnormalExitItemBadge(item: Pick<AbnormalExitRecoveryItem, "kind">): string {
  return item.kind === "direct_chat" ? "对话" : "任务";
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
      ? "已恢复 1 个中断任务，正在继续执行"
      : `已一键恢复 ${resumedCount} 个中断任务，正在继续执行`;
  }
  if (skippedCount > 0) {
    return "所选任务已不在中断状态，无需重复恢复";
  }
  return "未恢复任何中断任务";
}
