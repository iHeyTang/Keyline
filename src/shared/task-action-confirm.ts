export type TaskConfirmActionKind = "shelve" | "complete" | "resume" | "reopen" | "stop";
export type TaskConfirmTone = "warn" | "ready" | "accent" | "destructive";

export interface TaskActionConfirmCopy {
  kind: TaskConfirmActionKind;
  tone: TaskConfirmTone;
  title: string;
  description: string;
  confirmLabel: string;
  busyLabel: string;
  secondaryLabel?: string;
}

export function describeTaskActionConfirm(
  kind: TaskConfirmActionKind,
  opts?: { isActive?: boolean },
): TaskActionConfirmCopy {
  const isActive = Boolean(opts?.isActive);
  switch (kind) {
    case "shelve":
      return {
        kind,
        tone: "warn",
        title: "确认搁置任务？",
        description: isActive
          ? "将移入「已搁置」，随时发送消息可自动解除并继续推进。"
          : "将移入「已搁置」，随时发送消息即可自动恢复推进。",
        confirmLabel: "确认搁置",
        busyLabel: "搁置中…",
        secondaryLabel: "设置条件…",
      };
    case "complete":
      return {
        kind,
        tone: "ready",
        title: "确认标记完成？",
        description: isActive
          ? "将归档到「已完成」，后续仍可随时重新打开继续推进。"
          : "将归档到「已完成」，后续仍可随时重新打开。",
        confirmLabel: "确认完成",
        busyLabel: "处理中…",
      };
    case "resume":
      return {
        kind,
        tone: "accent",
        title: "确认恢复处理？",
        description: "将解除搁置并移回「待我处理」列表。",
        confirmLabel: "确认恢复",
        busyLabel: "恢复中…",
      };
    case "reopen":
      return {
        kind,
        tone: "accent",
        title: "确认重新打开？",
        description: "将从「已完成」移回「待我处理」继续推进。",
        confirmLabel: "重新打开",
        busyLabel: "打开中…",
      };
    case "stop":
      return {
        kind,
        tone: "destructive",
        title: "确认终止任务？",
        description: isActive
          ? "将停止当前所有执行步骤，并将整个任务标记为「已终止」归档，后续仍可随时重新打开。"
          : "将整个任务标记为「已终止」并移入已归档，后续仍可随时重新打开。",
        confirmLabel: "确认终止",
        busyLabel: "终止中…",
      };
  }
}

export function formatProjectMoveConfirmPrompt(targetProjectName: string | null): string {
  const clean = targetProjectName?.trim();
  if (!clean) return "移出至「未分类」？";
  return `移入「${clean}」？`;
}
