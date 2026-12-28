import { randomUUID } from "node:crypto";
import type {
  BackgroundTask,
  Channel,
  MatterDocument,
  MatterWorkingLedger,
  TaskProject,
} from "./protocol.ts";

export const SIDE_CHAT_CHANNEL_PREFIX = "sidechat:";

export function isSideChatChannelRef(ch?: Pick<Channel, "id" | "parentTaskId"> | null): boolean {
  if (!ch) return false;
  return Boolean(ch.parentTaskId) || ch.id.startsWith(SIDE_CHAT_CHANNEL_PREFIX);
}

export function createSideChatChannelId(): string {
  return `${SIDE_CHAT_CHANNEL_PREFIX}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function deriveSideChatTitle(rawText: string, fallback = "侧边聊天"): string {
  const cleaned = rawText
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 36 ? `${cleaned.slice(0, 35)}…` : cleaned;
}

export interface BuildTaskSideChatPromptBlockInput {
  parentTask: Pick<BackgroundTask, "id" | "title" | "text" | "status" | "matterPhase" | "workspacePath" | "assigneeAgentId">;
  ownerAgentName?: string;
  project?: Pick<TaskProject, "id" | "name" | "defaultCwd"> | null;
  cwd?: string;
  workingLedger?: MatterWorkingLedger | null;
  documents?: readonly Pick<MatterDocument, "title" | "kind" | "status">[];
}

function truncateBlock(text: string | undefined, maxChars: number): string {
  const clean = (text ?? "").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * Builds a concise, token-efficient context block injected into every turn of a
 * task-attached Side Chat so the partner knows the parent task, workspace,
 * progress ledger, and deliverables without touching or blocking the main task.
 */
export function buildTaskSideChatPromptBlock(input: BuildTaskSideChatPromptBlockInput): string {
  const { parentTask, ownerAgentName, project, cwd, workingLedger, documents } = input;
  const lines: string[] = [
    "【任务侧边聊天（Side Chat）上下文】",
    "你正在当前任务的侧边聊天中与用户并肩交流。这是独立于主任务流的并行对话，不会阻塞或自动改写主任务进度；请基于以下主任务与工作区上下文，直接解答问题、查阅代码/资料、分析方案或按需使用工具协助用户。用户如采纳你的结论，会通过界面一键引用回主任务或转为新任务。",
    `- 关联主任务：${parentTask.title}（taskId: ${parentTask.id}）`,
  ];
  const phase = parentTask.matterPhase ?? parentTask.status;
  if (phase) lines.push(`- 主任务状态：${phase}`);
  if (ownerAgentName) lines.push(`- 主任务负责人：${ownerAgentName}`);
  if (project?.name) lines.push(`- 所属项目：${project.name}（projectId: ${project.id}）`);
  const effectiveCwd = cwd ?? parentTask.workspacePath ?? project?.defaultCwd;
  if (effectiveCwd) lines.push(`- 工作区目录：${effectiveCwd}`);

  const brief = truncateBlock(parentTask.text, 700);
  if (brief) {
    lines.push(`- 主任务目标摘要：\n${brief}`);
  }

  if (workingLedger) {
    const ledgerSummary: string[] = [];
    if (workingLedger.goalSummary?.trim()) {
      ledgerSummary.push(`目标：${truncateBlock(workingLedger.goalSummary, 220)}`);
    }
    const items = (workingLedger.items ?? []).slice(0, 8);
    if (items.length > 0) {
      ledgerSummary.push(
        ...items.map((item) => `  - [${item.status}] ${truncateBlock(item.title, 120)}`),
      );
    }
    if (ledgerSummary.length > 0) {
      lines.push(`- 主任务工作账本：\n${ledgerSummary.join("\n")}`);
    }
  }

  const visibleDocs = (documents ?? []).slice(0, 8);
  if (visibleDocs.length > 0) {
    const docList = visibleDocs
      .map((doc) => `「${truncateBlock(doc.title, 80)}」(${doc.kind}${doc.status ? `/${doc.status}` : ""})`)
      .join("、");
    lines.push(`- 主任务文档与产物：${docList}`);
  }

  return lines.join("\n");
}
