import { tr } from "./i18n.ts";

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
        title: tr("确认搁置任务？", "Shelve this task?"),
        description: isActive
          ? tr(
              "将移入「已搁置」，随时发送消息可自动解除并继续推进。",
              "Moves the task to Shelved. Sending a message at any time will automatically resume it.",
            )
          : tr(
              "将移入「已搁置」，随时发送消息即可自动恢复推进。",
              "Moves the task to Shelved. Send a message anytime to resume progress.",
            ),
        confirmLabel: tr("确认搁置", "Shelve"),
        busyLabel: tr("搁置中…", "Shelving…"),
        secondaryLabel: tr("设置条件…", "Set Conditions…"),
      };
    case "complete":
      return {
        kind,
        tone: "ready",
        title: tr("确认标记完成？", "Mark as completed?"),
        description: isActive
          ? tr(
              "将归档到「已完成」，后续仍可随时重新打开继续推进。",
              "Archives the task to Completed. You can reopen it anytime to continue.",
            )
          : tr(
              "将归档到「已完成」，后续仍可随时重新打开。",
              "Archives the task to Completed. You can reopen it anytime.",
            ),
        confirmLabel: tr("确认完成", "Mark Complete"),
        busyLabel: tr("处理中…", "Completing…"),
      };
    case "resume":
      return {
        kind,
        tone: "accent",
        title: tr("确认恢复处理？", "Resume this task?"),
        description: tr(
          "将解除搁置并移回「待我处理」列表。",
          "Unshelves the task and moves it back to My Turn.",
        ),
        confirmLabel: tr("确认恢复", "Resume"),
        busyLabel: tr("恢复中…", "Resuming…"),
      };
    case "reopen":
      return {
        kind,
        tone: "accent",
        title: tr("确认重新打开？", "Reopen this task?"),
        description: tr(
          "将从「已完成」移回「待我处理」继续推进。",
          "Moves the task from Completed back to My Turn to continue.",
        ),
        confirmLabel: tr("重新打开", "Reopen"),
        busyLabel: tr("打开中…", "Reopening…"),
      };
    case "stop":
      return {
        kind,
        tone: "destructive",
        title: tr("确认终止任务？", "Terminate this task?"),
        description: isActive
          ? tr(
              "将停止当前所有执行步骤，并将整个任务标记为「已终止」归档，后续仍可随时重新打开。",
              "Stops all running steps and archives the entire task as Terminated. You can still reopen it later.",
            )
          : tr(
              "将整个任务标记为「已终止」并移入已归档，后续仍可随时重新打开。",
              "Marks the task as Terminated and moves it to Archived. You can still reopen it later.",
            ),
        confirmLabel: tr("确认终止", "Terminate"),
        busyLabel: tr("终止中…", "Terminating…"),
      };
  }
}

export function formatProjectMoveConfirmPrompt(targetProjectName: string | null): string {
  const clean = targetProjectName?.trim();
  if (!clean) return tr("移出至「未分类」？", "Move to Uncategorized?");
  return tr("移入「{name}」？", "Move to \"{name}\"?", { name: clean });
}
