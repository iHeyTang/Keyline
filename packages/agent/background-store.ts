import { canonicalJsonStringify } from "./sync-conflicts.ts";
import { localRuntimePath } from "./windows-path.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { assertScheduleReady, scheduleBrief, scheduleConfig } from "./schedule-config.ts";
import {
  DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, DEFAULT_EXECUTION_SAFETY_MODE, boundText, MAX_TEXT_BYTES,
  type AutomationRuleKind, type AutomationTaskCursor, type AutomationTaskSource, type AutomationToolGateMode,
  type BackgroundTask, type ExecutionSafetyMode, type FolderWatcher, type FolderWatcherInput,
  type GitHubWatcher, type GitHubWatcherInput, type GitHubWatchEventType, type GitHubWatchReplyMode,
  type MatterDisposition, type MatterExecutionPlan, type MatterPhase, type MatterRole, type MatterTitleSource, type MatterWaitingMeta, type MatterWorkingLedger,
  type ReasoningEffortLevel, type RunStatus, type RuntimeRoutingMeta, type ScheduleWorkflowMode,
  type TaskKind, type TaskSchedule, type TaskScheduleCadence, type TaskScheduleInput, type TaskTargetNodeSpec, type WorkspacePolicy,
} from "./protocol.ts";

export type BackgroundTaskInput = Pick<BackgroundTask,
  "orgId" | "projectId" | "title" | "titleSource" | "text" | "sourceRunId" | "sourceMessageId" | "channelId" | "assigneeAgentId" |
  "reviewerRuntimeProviderId" | "reviewerModel" | "parentTaskId" |
  "taskKind" | "matterRole" | "sourceMatterId" | "rootTaskId" | "matterPhase" | "disposition" |
  "maxRecoveryAttempts" | "bossSummary" |
  "workspaceMode" | "workspacePath" | "executionSafetyMode" | "reasoningEffort" | "runtimeProviderId" | "runtimeModel" | "runtimeRoutingMeta" | "targetNode" | "maxReviewRounds" | "priority"
> & {
  /** Only assigned by the authenticated offline job consumer. */
  queuedMatterId?: string;
  requestId: string;
  attachments?: string[];
};

export type ScheduleInput = TaskScheduleInput;

interface WorkRun {
  id: string;
  status: RunStatus;
  updatedAt: number;
  error?: string | null;
}

type TaskRow = Omit<BackgroundTask,
  "orgId" | "projectId" | "titleSource" | "mode" | "discussionOnly" | "topicId" | "runId" | "sourceRunId" | "sourceMessageId" |
  "channelId" | "assigneeAgentId" | "reviewerRuntimeProviderId" | "reviewerModel" | "parentTaskId" |
  "taskKind" | "matterRole" | "sourceMatterId" | "rootTaskId" | "matterPhase" |
  "disposition" | "lastDeliveredAt" | "lastViewedAt" | "closedAt" | "waitingMeta" | "workingLedger" | "executionPlan" |
  "progressDone" | "progressTotal" | "recoveryAttempts" | "maxRecoveryAttempts" | "bossSummary" |
  "workspaceMode" | "workspacePath" | "executionSafetyMode" | "reasoningEffort" | "runtimeProviderId" | "runtimeModel" | "runtimeRoutingMeta" | "targetNode" | "reviewRound" | "maxReviewRounds" | "priority" | "dependsOn" |
  "scheduleId" | "scheduledAt" | "automationSource" | "scheduleListMode" | "finishedAt" | "error" | "attachmentIds"
> & {
  scheduleListMode?: BackgroundTask["scheduleListMode"] | null;
  requestId: string;
  orgId: string | null;
  projectId: string | null;
  titleSource: MatterTitleSource | null;
  mode: "foreground" | null;
  discussionOnly: number;
  topicId: string | null;
  sourceMessageId: string | null;
  runId: string | null;
  sourceRunId: string | null;
  channelId: string | null;
  assigneeAgentId: string | null;
  reviewerRuntimeProviderId: string | null;
  reviewerModel: string | null;
  parentTaskId: string | null;
  taskKind: TaskKind | null;
  matterRole: MatterRole | null;
  sourceMatterId: string | null;
  rootTaskId: string | null;
  matterPhase: MatterPhase | null;
  disposition: MatterDisposition | null;
  lastDeliveredAt: number | null;
  lastViewedAt: number | null;
  closedAt: number | null;
  waitingMetaJson: string | null;
  workingLedgerJson: string | null;
  executionPlanJson: string | null;
  progressDone: number | null;
  progressTotal: number | null;
  recoveryAttempts: number | null;
  maxRecoveryAttempts: number | null;
  bossSummary: string | null;
  workspaceMode: WorkspacePolicy | null;
  workspacePath: string | null;
  executionSafetyMode: ExecutionSafetyMode | null;
  reasoningEffort: ReasoningEffortLevel | null;
  runtimeProviderId: string | null;
  runtimeModel: string | null;
  runtimeRoutingMetaJson: string | null;
  targetNodeJson: string | null;
  reviewRound: number | null;
  maxReviewRounds: number | null;
  priority: number | null;
  scheduleId: string | null;
  scheduledAt: number | null;
  finishedAt: number | null;
  error: string | null;
  attachmentsJson: string | null;
};

type ScheduleRow = Omit<TaskSchedule,
  | "setupRequired" | "variableValues" | "useSavedPrompt"
  | "orgId" | "projectId" | "enabled" | "nextAt" | "channelId" | "workflowMode" | "requireApprovalOnWrite"
  | "playbookId" | "toolId" | "toolInputJson" | "toolGateMode" | "notifyConnectorBindingId" | "notifyExternalChatId" | "onlyNotifyOnChange"
  | "lastResultHash" | "lastToolOutputHash" | "lastSkippedUnchangedAt"
> & {
  scheduleConfigJson: string | null;
  orgId: string | null;
  projectId: string | null;
  enabled: number;
  nextAt: number | null;
  channelId: string | null;
  workflowMode: ScheduleWorkflowMode | null;
  requireApprovalOnWrite: number | null;
  playbookId: string | null;
  toolId: string | null;
  toolInputJson: string | null;
  toolGateMode: AutomationToolGateMode | null;
  notifyConnectorBindingId: string | null;
  notifyExternalChatId: string | null;
  onlyNotifyOnChange: number | null;
  lastResultHash: string | null;
  lastToolOutputHash: string | null;
  lastSkippedUnchangedAt: number | null;
};

type WatcherRow = {
  id: string;
  orgId: string | null;
  projectId: string | null;
  title: string;
  folderPath: string;
  extensionsJson: string;
  recursive: number | null;
  globPattern: string | null;
  promptTemplate: string;
  playbookId: string | null;
  toolId: string | null;
  toolGateMode: AutomationToolGateMode | null;
  channelId: string | null;
  notifyConnectorBindingId: string | null;
  notifyExternalChatId: string | null;
  runtimeProviderId: string | null;
  runtimeOverrideJson: string | null;
  enabled: number;
  triggerCount: number;
  lastTriggeredAt: number | null;
  lastFileName: string | null;
  createdAt: number;
  updatedAt: number;
};

const DISCUSSION_ONLY = "(background_tasks.mode IS 'foreground' AND substr(background_tasks.request_id, 1, 6) = 'topic:')";
const taskColumns = `id, request_id AS requestId, org_id AS orgId, project_id AS projectId, title, title_source AS titleSource, text, status, run_id AS runId, source_run_id AS sourceRunId,
  channel_id AS channelId, assignee_agent_id AS assigneeAgentId,
  reviewer_runtime_provider_id AS reviewerRuntimeProviderId, reviewer_model AS reviewerModel, parent_task_id AS parentTaskId,
  task_kind AS taskKind, matter_role AS matterRole, source_matter_id AS sourceMatterId, root_task_id AS rootTaskId, matter_phase AS matterPhase,
  disposition, last_delivered_at AS lastDeliveredAt, last_viewed_at AS lastViewedAt, closed_at AS closedAt,
  waiting_meta_json AS waitingMetaJson,
  working_ledger_json AS workingLedgerJson,
  execution_plan_json AS executionPlanJson,
  progress_done AS progressDone, progress_total AS progressTotal,
  recovery_attempts AS recoveryAttempts, max_recovery_attempts AS maxRecoveryAttempts,
  boss_summary AS bossSummary,
  workspace_mode AS workspaceMode,
  workspace_path AS workspacePath, execution_safety_mode AS executionSafetyMode, reasoning_effort AS reasoningEffort, runtime_provider_id AS runtimeProviderId, runtime_model AS runtimeModel, runtime_routing_meta_json AS runtimeRoutingMetaJson, target_node_json AS targetNodeJson, review_round AS reviewRound, max_review_rounds AS maxReviewRounds,
  priority,
  mode, COALESCE(source_message_id, (SELECT user_id FROM runs WHERE id = background_tasks.source_run_id)) AS sourceMessageId,
  ${DISCUSSION_ONLY} AS discussionOnly,
  (SELECT topic_id FROM runs WHERE id = background_tasks.source_run_id) AS topicId,
  schedule_id AS scheduleId, scheduled_at AS scheduledAt, error, finished_at AS finishedAt,
  attachments AS attachmentsJson,
  created_at AS createdAt, updated_at AS updatedAt`;
const HAS_VISIBLE_WORK = `NOT (
  ${DISCUSSION_ONLY} AND NOT EXISTS (
    SELECT 1 FROM runs r JOIN messages m ON m.id = r.user_id
    WHERE r.topic_id = background_tasks.id AND (trim(m.text) != '' OR m.attachments != '[]')
  )
)`;

export interface MatterListFilter {
  orgId?: string;
  projectId?: string;
  phase?: MatterPhase;
  channelId?: string;
  limit?: number;
  scheduleList?: "visible" | "include-history";
  activeCommandMatterIds?: string[];
}

// Keep the original disposition and delivery receipts. Task navigation only
// ranks ordinary completed timer occurrences, before applying the list limit.
const SCHEDULE_TASK_LIST = `WITH routine_schedule_runs AS (
  SELECT occurrence.id, occurrence.org_id, occurrence.schedule_id, occurrence.scheduled_at,
    COALESCE(result.history_only, 0) AS quiet
  FROM background_tasks occurrence
  LEFT JOIN schedule_run_results result ON result.task_id = occurrence.id
    AND result.run_key = COALESCE(occurrence.run_id, '')
  WHERE occurrence.task_kind = 'matter' AND occurrence.status = 'completed'
    AND occurrence.matter_phase = 'completed' AND occurrence.finished_at IS NOT NULL
    AND occurrence.disposition IN ('needs_action', 'in_progress', 'closed')
    AND occurrence.schedule_id IS NOT NULL
    AND occurrence.request_id = 'schedule:' || occurrence.schedule_id || ':' || occurrence.scheduled_at
    AND (? IS NULL OR occurrence.org_id = ?)
    AND occurrence.id NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (
      SELECT 1 FROM approval_requests approval WHERE approval.status = 'pending'
        AND (approval.root_task_id = occurrence.id OR approval.task_id = occurrence.id)
    )
    AND NOT EXISTS (
      SELECT 1 FROM background_tasks child WHERE child.root_task_id = occurrence.id
        AND child.id != occurrence.id AND child.status IN ('queued', 'running')
    )
    AND NOT EXISTS (
      SELECT 1 FROM wakeup_waits watch WHERE watch.status = 'active'
        AND (watch.root_task_id = occurrence.id OR watch.task_id = occurrence.id)
    )
    AND NOT EXISTS (
      SELECT 1 FROM staged_actions action WHERE action.matter_id = occurrence.id
        AND action.status IN ('staged', 'failed')
    )
    AND NOT EXISTS (
      SELECT 1 FROM agent_mailbox mail WHERE mail.root_task_id = occurrence.id
        AND mail.kind = 'boss_instruction' AND mail.from_agent_id IS NULL
        AND COALESCE(json_extract(mail.metadata_json, '$.triggerKind'), '')
          NOT IN ('async_command_completed', 'async_wakeup_triggered', 'signal_flow_wake')
    )
    AND COALESCE((SELECT status FROM automation_deliveries receipt
      WHERE receipt.task_id = occurrence.id ORDER BY receipt.id DESC LIMIT 1), '')
      NOT IN ('failed', 'unknown', 'sending')
), ranked_schedule_runs AS (
  SELECT id, quiet, ROW_NUMBER() OVER (
    PARTITION BY org_id, schedule_id, quiet ORDER BY scheduled_at DESC, id DESC
  ) AS position FROM routine_schedule_runs
)`;
const scheduleColumns = `id, org_id AS orgId, project_id AS projectId, title, text, starts_at AS startsAt, time_zone AS timeZone, cadence, enabled,
  schedule_config_json AS scheduleConfigJson,
  channel_id AS channelId, workflow_mode AS workflowMode,
  require_approval_on_write AS requireApprovalOnWrite,
  playbook_id AS playbookId, tool_id AS toolId, tool_input_json AS toolInputJson, tool_gate_mode AS toolGateMode,
  notify_connector_binding_id AS notifyConnectorBindingId,
  notify_external_chat_id AS notifyExternalChatId, only_notify_on_change AS onlyNotifyOnChange,
  last_result_hash AS lastResultHash, last_tool_output_hash AS lastToolOutputHash, last_skipped_unchanged_at AS lastSkippedUnchangedAt,
  next_at AS nextAt, created_at AS createdAt, updated_at AS updatedAt`;

const watcherColumns = `id, org_id AS orgId, project_id AS projectId, title, folder_path AS folderPath,
  extensions_json AS extensionsJson, recursive, glob_pattern AS globPattern,
  prompt_template AS promptTemplate,
  playbook_id AS playbookId, tool_id AS toolId, tool_gate_mode AS toolGateMode, channel_id AS channelId,
  notify_connector_binding_id AS notifyConnectorBindingId, notify_external_chat_id AS notifyExternalChatId,
  runtime_provider_id AS runtimeProviderId, runtime_override_json AS runtimeOverrideJson,
  enabled, trigger_count AS triggerCount, last_triggered_at AS lastTriggeredAt,
  last_file_name AS lastFileName, created_at AS createdAt, updated_at AS updatedAt`;

function parseStringList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as T : undefined;
  } catch {
    return undefined;
  }
}

export function deriveAutomationTaskSource(
  scheduleId: string | null | undefined,
  requestId: string | null | undefined,
): AutomationTaskSource | undefined {
  if (scheduleId && scheduleId.trim()) {
    return { kind: "schedule", ruleId: scheduleId.trim() };
  }
  const req = requestId?.trim();
  if (!req) return undefined;
  const watcherMatch = req.match(/^watcher:(watch:[^:]+|[^:]+):/);
  if (watcherMatch?.[1]) {
    return { kind: "watcher", ruleId: watcherMatch[1] };
  }
  const ghMatch = req.match(/^ghwatch:(ghwatch:[^:]+|[^:]+):/);
  if (ghMatch?.[1]) {
    return { kind: "github_watcher", ruleId: ghMatch[1] };
  }
  const sflowMatch =
    req.match(/^sflow:(.+):\d{10,16}:[0-9a-f]{8}$/)
    ?? req.match(/^sflow:(.+):[0-9a-f]{36}$/)
    ?? req.match(/^sflow:(flow:plugin:[a-f0-9]{64}|flow:[^:]+|[^:]+):/);
  if (sflowMatch?.[1]) {
    return { kind: "signal_flow", ruleId: sflowMatch[1] };
  }
  return undefined;
}

function taskFromRow({
  scheduleListMode,
  requestId, orgId, projectId, titleSource, mode, discussionOnly, topicId, runId, sourceRunId, sourceMessageId,
  channelId, assigneeAgentId, reviewerRuntimeProviderId, reviewerModel, parentTaskId,
  taskKind, matterRole, sourceMatterId, rootTaskId, matterPhase,
  disposition, lastDeliveredAt, lastViewedAt, closedAt, waitingMetaJson, workingLedgerJson, executionPlanJson,
  progressDone, progressTotal, recoveryAttempts, maxRecoveryAttempts, bossSummary,
  workspaceMode, workspacePath, executionSafetyMode, reasoningEffort, runtimeProviderId, runtimeModel, runtimeRoutingMetaJson, targetNodeJson, reviewRound, maxReviewRounds, priority,
  scheduleId, scheduledAt, finishedAt, error, attachmentsJson, ...task
}: TaskRow): BackgroundTask {
  const attachmentIds = parseStringList(attachmentsJson);
  const waitingMeta = parseJsonObject<MatterWaitingMeta>(waitingMetaJson);
  const workingLedger = parseJsonObject<MatterWorkingLedger>(workingLedgerJson);
  const executionPlan = parseJsonObject<MatterExecutionPlan>(executionPlanJson);
  const runtimeRoutingMeta = parseJsonObject<RuntimeRoutingMeta>(runtimeRoutingMetaJson);
  const targetNode = parseJsonObject<TaskTargetNodeSpec>(targetNodeJson);
  const automationSource = deriveAutomationTaskSource(scheduleId, requestId);
  return {
    ...task,
    ...(orgId ? { orgId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(titleSource ? { titleSource } : {}),
    ...(mode ? { mode } : {}),
    ...(discussionOnly ? { discussionOnly: true } : {}),
    ...(topicId ? { topicId } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(runId ? { runId } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(channelId ? { channelId } : {}),
    ...(assigneeAgentId ? { assigneeAgentId } : {}),
    ...(reviewerRuntimeProviderId ? { reviewerRuntimeProviderId } : {}),
    ...(reviewerModel ? { reviewerModel } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(taskKind ? { taskKind } : {}),
    ...(matterRole === "global_lobby" ? { matterRole } : {}),
    ...(sourceMatterId ? { sourceMatterId } : {}),
    ...(rootTaskId ? { rootTaskId } : {}),
    ...(matterPhase ? { matterPhase } : {}),
    ...(disposition ? { disposition } : {}),
    ...(lastDeliveredAt !== null ? { lastDeliveredAt } : {}),
    ...(lastViewedAt !== null ? { lastViewedAt } : {}),
    ...(closedAt !== null ? { closedAt } : {}),
    ...(waitingMeta ? { waitingMeta } : {}),
    ...(workingLedger ? { workingLedger } : {}),
    ...(executionPlan ? { executionPlan } : {}),
    ...(progressDone !== null ? { progressDone } : {}),
    ...(progressTotal !== null ? { progressTotal } : {}),
    ...(recoveryAttempts ? { recoveryAttempts } : {}),
    ...(maxRecoveryAttempts !== null ? { maxRecoveryAttempts } : {}),
    ...(bossSummary ? { bossSummary } : {}),
    ...(workspaceMode ? { workspaceMode } : {}),
    ...(workspacePath ? { workspacePath: localRuntimePath(workspacePath) } : {}),
    ...(executionSafetyMode ? { executionSafetyMode } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(runtimeProviderId ? { runtimeProviderId } : {}),
    ...(runtimeModel ? { runtimeModel } : {}),
    ...(runtimeRoutingMeta ? { runtimeRoutingMeta } : {}),
    ...(targetNode ? { targetNode } : {}),
    ...(reviewRound ? { reviewRound } : {}),
    ...(maxReviewRounds !== null ? { maxReviewRounds } : {}),
    ...(priority ? { priority } : {}),
    ...(scheduleId ? { scheduleId } : {}),
    ...(scheduleListMode ? { scheduleListMode } : {}),
    ...(scheduledAt !== null ? { scheduledAt } : {}),
    ...(automationSource ? { automationSource } : {}),
    ...(finishedAt !== null ? { finishedAt } : {}),
    ...(error ? { error } : {}),
    ...(attachmentIds.length ? { attachmentIds } : {}),
  };
}

function scheduleFromRow({
  scheduleConfigJson,
  orgId, projectId, enabled, nextAt, channelId, workflowMode, requireApprovalOnWrite,
  playbookId, toolId, toolInputJson, toolGateMode, notifyConnectorBindingId, notifyExternalChatId, onlyNotifyOnChange,
  lastResultHash, lastToolOutputHash, lastSkippedUnchangedAt, ...schedule
}: ScheduleRow): TaskSchedule {
  const config = scheduleConfigJson ? JSON.parse(scheduleConfigJson) : {};
  return {
    ...schedule,
    ...scheduleConfig(config),
    ...(typeof config.packRuleId === "string" ? { packRuleId: config.packRuleId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(projectId ? { projectId } : {}),
    enabled: Boolean(enabled),
    ...(channelId ? { channelId } : {}),
    ...(workflowMode ? { workflowMode } : {}),
    ...(requireApprovalOnWrite !== null ? { requireApprovalOnWrite: Boolean(requireApprovalOnWrite) } : {}),
    ...(playbookId ? { playbookId } : {}),
    ...(toolId ? { toolId } : {}),
    ...(toolInputJson ? { toolInputJson } : {}),
    ...(toolGateMode ? { toolGateMode } : {}),
    ...(notifyConnectorBindingId ? { notifyConnectorBindingId } : {}),
    ...(notifyExternalChatId ? { notifyExternalChatId } : {}),
    ...(onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
    ...(lastResultHash ? { lastResultHash } : {}),
    ...(lastToolOutputHash ? { lastToolOutputHash } : {}),
    ...(lastSkippedUnchangedAt !== null ? { lastSkippedUnchangedAt } : {}),
    ...(nextAt !== null ? { nextAt } : {}),
  };
}

function watcherFromRow(row: WatcherRow): FolderWatcher {
  return {
    id: row.id,
    ...(row.orgId ? { orgId: row.orgId } : {}),
    ...(row.projectId ? { projectId: row.projectId } : {}),
    title: row.title,
    folderPath: row.folderPath,
    extensions: parseStringList(row.extensionsJson),
    ...(row.recursive ? { recursive: true } : {}),
    ...(row.globPattern ? { globPattern: row.globPattern } : {}),
    promptTemplate: row.promptTemplate,
    ...(row.playbookId ? { playbookId: row.playbookId } : {}),
    ...(row.toolId ? { toolId: row.toolId } : {}),
    ...(row.toolGateMode ? { toolGateMode: row.toolGateMode } : {}),
    ...(row.channelId ? { channelId: row.channelId } : {}),
    ...(row.notifyConnectorBindingId ? { notifyConnectorBindingId: row.notifyConnectorBindingId } : {}),
    ...(row.notifyExternalChatId ? { notifyExternalChatId: row.notifyExternalChatId } : {}),
    ...(row.runtimeProviderId ? { runtimeProviderId: row.runtimeProviderId } : {}),
    ...(parseJsonObject<Record<string, unknown>>(row.runtimeOverrideJson)
      ? { runtimeOverride: parseJsonObject<Record<string, unknown>>(row.runtimeOverrideJson) }
      : {}),
    enabled: Boolean(row.enabled),
    triggerCount: Number(row.triggerCount ?? 0),
    ...(row.lastTriggeredAt !== null ? { lastTriggeredAt: row.lastTriggeredAt } : {}),
    ...(row.lastFileName ? { lastFileName: row.lastFileName } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const PAGE_SIZE = 48;
const MAX_QUEUED_TASKS = 24;
const MAX_SCHEDULES = 48;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const VALID_CADENCES = new Set<TaskScheduleCadence>(["once", "hourly", "daily", "weekdays", "weekly"]);

export function scheduleClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  });
  return (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    const local = new Date(0);
    local.setUTCFullYear(parts.year!, parts.month! - 1, parts.day!);
    local.setUTCHours(parts.hour!, parts.minute!, parts.second!, ((instant % 1000) + 1000) % 1000);
    return local.getTime();
  };
}

function assertSchedule(input: ScheduleInput) {
  if (!Number.isSafeInteger(input.startsAt) || input.startsAt < 0 || input.startsAt > Date.UTC(9999, 0, 1)) {
    throw new Error("请选择有效的任务时间。");
  }
  if (!VALID_CADENCES.has(input.cadence)) {
    throw new Error("请选择有效的重复方式。");
  }
  try {
    scheduleClock(input.timeZone);
  } catch {
    throw new Error("请选择有效的时区。");
  }
}

export function instantForLocalTime(clock: ReturnType<typeof scheduleClock>, local: number) {
  // Probe both sides of a possible offset transition. Repeated times use the first occurrence.
  // A skipped time keeps its minutes by moving forward by the size of the gap.
  const probes = [local - DAY, local, local + DAY];
  const candidates = [...new Set(probes.map((probe) => local + probe - clock(probe)))];
  const exact = candidates.filter((candidate) => clock(candidate) === local);
  if (exact.length) return Math.min(...exact);
  return candidates.filter((candidate) => clock(candidate) > local)
    .sort((left, right) => clock(left) - clock(right))[0]!;
}

function isWeekdayLocal(localMs: number): boolean {
  const dow = new Date(localMs).getUTCDay();
  return dow >= 1 && dow <= 5;
}

export function computeScheduleOccurrences(
  schedule: Pick<ScheduleInput, "startsAt" | "cadence" | "timeZone">,
  now: number,
): { dueAt?: number; nextAt?: number } {
  const { startsAt, cadence, timeZone } = schedule;
  if (cadence === "once") {
    return startsAt > now ? { nextAt: startsAt } : { dueAt: startsAt };
  }
  if (cadence === "hourly") {
    if (startsAt > now) return { nextAt: startsAt };
    const index = Math.max(0, Math.floor((now - startsAt) / HOUR));
    return { dueAt: startsAt + index * HOUR, nextAt: startsAt + (index + 1) * HOUR };
  }
  const clock = scheduleClock(timeZone);
  const anchor = clock(startsAt);
  if (cadence === "weekdays") {
    const occurrence = (dayIndex: number) =>
      dayIndex === 0 ? startsAt : instantForLocalTime(clock, anchor + dayIndex * DAY);
    if (startsAt > now) {
      let dayIndex = 0;
      while (!isWeekdayLocal(anchor + dayIndex * DAY) && dayIndex < 7) dayIndex += 1;
      return { nextAt: occurrence(dayIndex) };
    }
    let dayIndex = Math.max(0, Math.floor((clock(now) - anchor) / DAY));
    while (dayIndex > 0 && occurrence(dayIndex) > now) dayIndex -= 1;
    while (occurrence(dayIndex + 1) <= now) dayIndex += 1;
    let dueIndex = dayIndex;
    while (dueIndex >= 0 && !isWeekdayLocal(anchor + dueIndex * DAY)) dueIndex -= 1;
    let nextIndex = dayIndex + 1;
    while (!isWeekdayLocal(anchor + nextIndex * DAY) && nextIndex < dayIndex + 10) nextIndex += 1;
    return {
      ...(dueIndex >= 0 ? { dueAt: occurrence(dueIndex) } : {}),
      nextAt: occurrence(nextIndex),
    };
  }
  if (startsAt > now) return { nextAt: startsAt };
  const interval = (cadence === "daily" ? 1 : 7) * DAY;
  const occurrence = (index: number) => index === 0 ? startsAt : instantForLocalTime(clock, anchor + index * interval);
  let index = Math.max(0, Math.floor((clock(now) - anchor) / interval));
  if (index > 0 && occurrence(index) > now) index--;
  if (occurrence(index + 1) <= now) index++;
  return { dueAt: occurrence(index), nextAt: occurrence(index + 1) };
}

const occurrences = computeScheduleOccurrences;

/** A preview and the eventual write must agree on whether the next result is a new baseline. */
export function scheduleResetsBaseline(current: TaskSchedule, next: ScheduleInput): boolean {
  return current.text !== next.text
    || current.projectId !== (next.projectId ?? undefined) || current.toolId !== next.toolId
    || current.toolInputJson !== next.toolInputJson || current.toolGateMode !== next.toolGateMode
    || current.playbookId !== next.playbookId || !!current.useSavedPrompt !== !!next.useSavedPrompt
    || JSON.stringify(current.variableValues ?? {}) !== JSON.stringify(next.variableValues ?? {})
    || current.notifyConnectorBindingId !== next.notifyConnectorBindingId
    || current.notifyExternalChatId !== next.notifyExternalChatId;
}

export class BackgroundStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize(options?: { deferPostV11Indexes?: boolean }) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_schedules (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        starts_at INTEGER NOT NULL,
        time_zone TEXT NOT NULL,
        cadence TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        next_at INTEGER,
        channel_id TEXT,
        workflow_mode TEXT NOT NULL DEFAULT 'single',
        require_approval_on_write INTEGER NOT NULL DEFAULT 1,
        org_id TEXT,
        project_id TEXT,
        playbook_id TEXT,
        tool_id TEXT,
        tool_input_json TEXT,
        tool_gate_mode TEXT,
        notify_connector_binding_id TEXT,
        notify_external_chat_id TEXT,
        only_notify_on_change INTEGER NOT NULL DEFAULT 0,
        last_result_hash TEXT,
        last_tool_output_hash TEXT,
        last_skipped_unchanged_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        schedule_config_json TEXT,
        result_config_revision INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS background_tasks (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments TEXT NOT NULL,
        status TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id),
        source_run_id TEXT REFERENCES runs(id),
        schedule_id TEXT,
        scheduled_at INTEGER,
        error TEXT,
        finished_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        mode TEXT,
        source_message_id TEXT,
        channel_id TEXT,
        assignee_agent_id TEXT,
        reviewer_runtime_provider_id TEXT,
        reviewer_model TEXT,
        parent_task_id TEXT,
        workspace_mode TEXT NOT NULL DEFAULT 'isolated_dir',
        workspace_path TEXT,
        review_round INTEGER NOT NULL DEFAULT 0,
        max_review_rounds INTEGER NOT NULL DEFAULT 3,
        priority INTEGER NOT NULL DEFAULT 0,
        task_kind TEXT NOT NULL DEFAULT 'matter',
        matter_role TEXT NOT NULL DEFAULT 'standard',
        source_matter_id TEXT,
        root_task_id TEXT,
        matter_phase TEXT,
        progress_done INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        recovery_attempts INTEGER NOT NULL DEFAULT 0,
        max_recovery_attempts INTEGER NOT NULL DEFAULT 3,
        boss_summary TEXT,
        org_id TEXT,
        project_id TEXT,
        execution_safety_mode TEXT,
        reasoning_effort TEXT,
        disposition TEXT,
        last_delivered_at INTEGER,
        last_viewed_at INTEGER,
        closed_at INTEGER,
        waiting_meta_json TEXT,
        handoff_brief_json TEXT,
        working_ledger_json TEXT,
        execution_plan_json TEXT,
        runtime_provider_id TEXT,
        runtime_model TEXT,
        runtime_routing_meta_json TEXT,
        target_node_json TEXT,
        title_source TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS folder_watchers (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        project_id TEXT,
        title TEXT NOT NULL,
        folder_path TEXT NOT NULL,
        extensions_json TEXT NOT NULL DEFAULT '[]',
        recursive INTEGER NOT NULL DEFAULT 0,
        glob_pattern TEXT,
        prompt_template TEXT NOT NULL,
        playbook_id TEXT,
        tool_id TEXT,
        tool_gate_mode TEXT,
        channel_id TEXT,
        notify_connector_binding_id TEXT,
        notify_external_chat_id TEXT,
        runtime_provider_id TEXT,
        runtime_override_json TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        processed_files_json TEXT NOT NULL DEFAULT '{}',
        trigger_count INTEGER NOT NULL DEFAULT 0,
        last_triggered_at INTEGER,
        last_file_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS github_watchers (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        project_id TEXT,
        title TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '["issues_opened","issue_comments"]',
        label_filter_json TEXT NOT NULL DEFAULT '[]',
        ignore_self INTEGER NOT NULL DEFAULT 0,
        poll_interval_sec INTEGER NOT NULL DEFAULT 120,
        reply_mode TEXT NOT NULL DEFAULT 'require_approval',
        prompt_template TEXT NOT NULL DEFAULT '',
        channel_id TEXT,
        notify_connector_binding_id TEXT,
        notify_external_chat_id TEXT,
        runtime_provider_id TEXT,
        runtime_override_json TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        seeded INTEGER NOT NULL DEFAULT 0,
        processed_events_json TEXT NOT NULL DEFAULT '{}',
        trigger_count INTEGER NOT NULL DEFAULT 0,
        last_triggered_at INTEGER,
        last_event_title TEXT,
        last_polled_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS background_tasks_queue_idx ON background_tasks(status, updated_at);
      CREATE INDEX IF NOT EXISTS background_tasks_run_idx ON background_tasks(run_id);
      CREATE INDEX IF NOT EXISTS background_tasks_source_idx ON background_tasks(source_run_id);
      CREATE INDEX IF NOT EXISTS background_tasks_updated_idx ON background_tasks(updated_at);
      CREATE INDEX IF NOT EXISTS task_schedules_due_idx ON task_schedules(enabled, next_at);
      CREATE INDEX IF NOT EXISTS folder_watchers_org_idx ON folder_watchers(org_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS github_watchers_org_idx ON github_watchers(org_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS github_watchers_endpoint_idx ON github_watchers(endpoint_id);
      CREATE INDEX IF NOT EXISTS background_tasks_org_idx ON background_tasks(org_id, task_kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS background_tasks_project_idx ON background_tasks(org_id, project_id, task_kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS background_tasks_channel_idx ON background_tasks(channel_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS background_tasks_assignee_idx ON background_tasks(assignee_agent_id, status);
      CREATE INDEX IF NOT EXISTS background_tasks_parent_idx ON background_tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS background_tasks_root_idx ON background_tasks(root_task_id, task_kind, created_at);
      CREATE INDEX IF NOT EXISTS background_tasks_kind_root_idx ON background_tasks(task_kind, root_task_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS background_tasks_disposition_idx ON background_tasks(org_id, task_kind, disposition, updated_at DESC);
      CREATE INDEX IF NOT EXISTS task_schedules_org_idx ON task_schedules(org_id, enabled, next_at);
      CREATE INDEX IF NOT EXISTS task_schedules_channel_idx ON task_schedules(channel_id, enabled, next_at);
    `);
    if (!options?.deferPostV11Indexes) {
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_background_tasks_global_lobby ON background_tasks(org_id) WHERE matter_role = 'global_lobby' AND org_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_background_tasks_source_matter ON background_tasks(source_matter_id) WHERE source_matter_id IS NOT NULL;
      `);
    }
  }

  task(id: string) {
    const task = this.findTask(id);
    if (!task) throw new Error("找不到这项后台任务。");
    return task;
  }

  findTask(id: string) {
    const row = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks WHERE id = ?`).get(id) as TaskRow | undefined;
    return row ? taskFromRow(row) : undefined;
  }

  findGlobalLobbyMatter(orgId: string) {
    const row = this.db.prepare(
      `SELECT ${taskColumns} FROM background_tasks WHERE org_id = ? AND matter_role = 'global_lobby' LIMIT 1`,
    ).get(orgId) as TaskRow | undefined;
    return row ? taskFromRow(row) : undefined;
  }

  ensureGlobalLobbyMatter(params: {
    orgId: string;
    title?: string;
    channelId?: string;
    assigneeAgentId?: string | null;
    at: number;
  }): BackgroundTask {
    const existing = this.findGlobalLobbyMatter(params.orgId);
    if (existing) return existing;
    const id = randomUUID();
    const requestId = `global-lobby:${params.orgId}`;
    const channelId = params.channelId ?? DEFAULT_CHANNEL_ID;
    const resolvedOrgId = params.orgId;
    let effectiveAssignee = params.assigneeAgentId ?? null;
    if (!effectiveAssignee) {
      const orgPrimary = (this.db.prepare("SELECT id FROM agents WHERE org_id = ? AND archived = 0 ORDER BY created_at ASC LIMIT 1").get(resolvedOrgId) as { id: string } | undefined)?.id;
      const anyPrimary = (this.db.prepare("SELECT id FROM agents WHERE archived = 0 ORDER BY (id = ?) DESC, created_at ASC LIMIT 1").get(DEFAULT_AGENT_ID) as { id: string } | undefined)?.id;
      effectiveAssignee = orgPrimary ?? anyPrimary ?? DEFAULT_AGENT_ID;
    }
    this.db.prepare(`INSERT OR IGNORE INTO background_tasks
      (id, org_id, project_id, request_id, title, title_source, text, attachments, status,
       channel_id, assignee_agent_id, task_kind, matter_role, source_matter_id, root_task_id,
       matter_phase, disposition, last_viewed_at, progress_done, progress_total,
       recovery_attempts, max_recovery_attempts, workspace_mode, execution_safety_mode,
       max_review_rounds, priority, created_at, updated_at)
      VALUES (?, ?, NULL, ?, ?, 'user', '', '[]', 'completed', ?, ?, 'matter', 'global_lobby', NULL, ?, 'completed', 'in_progress', ?, 0, 1, 0, 3, 'shared', ?, 3, 0, ?, ?)`)
      .run(
        id,
        resolvedOrgId,
        requestId,
        boundText(params.title?.trim() || "对话", 120),
        channelId,
        effectiveAssignee,
        id,
        params.at,
        DEFAULT_EXECUTION_SAFETY_MODE,
        params.at,
        params.at,
      );
    return this.findGlobalLobbyMatter(params.orgId) ?? this.findRequest(requestId)!;
  }

  visibleTask(id: string) {
    const row = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks WHERE id = ? AND ${HAS_VISIBLE_WORK}`)
      .get(id) as TaskRow | undefined;
    return row ? taskFromRow(row) : undefined;
  }

  findRequest(requestId: string) {
    const row = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks WHERE request_id = ?`)
      .get(requestId) as TaskRow | undefined;
    return row ? taskFromRow(row) : undefined;
  }

  createTask(input: BackgroundTaskInput, at: number, schedule?: { id: string; at: number }) {
    return this.insertTask(input, at, DEFAULT_AGENT_ID, schedule);
  }

  private insertTask(input: BackgroundTaskInput, at: number, defaultAssignee: string | null, schedule?: { id: string; at: number }) {
    const {
      orgId, projectId, requestId, title, titleSource, text, sourceRunId, sourceMessageId, attachments = [],
      channelId = DEFAULT_CHANNEL_ID, assigneeAgentId, reviewerRuntimeProviderId, reviewerModel,
      parentTaskId, workspaceMode = "isolated_dir", workspacePath, executionSafetyMode, reasoningEffort, runtimeProviderId, runtimeModel, runtimeRoutingMeta, targetNode, maxReviewRounds = 3, priority = 0,
      maxRecoveryAttempts = 3, bossSummary,
    } = input;
    const id = input.queuedMatterId ?? randomUUID();
    const taskKind: TaskKind = input.taskKind ?? (parentTaskId ? "subtask" : "matter");
    const matterRole: MatterRole = input.matterRole ?? "standard";
    const sourceMatterId = input.sourceMatterId?.trim() || null;
    let resolvedRootTaskId = input.rootTaskId ?? null;
    let resolvedOrgId: string | null = orgId ?? null;
    let resolvedProjectId: string | null = projectId?.trim() || null;
    let resolvedSafetyMode: ExecutionSafetyMode | null = executionSafetyMode ?? null;
    let resolvedReasoningEffort: ReasoningEffortLevel | null = reasoningEffort ?? null;
    let resolvedRuntimeProviderId: string | null = runtimeProviderId?.trim() || null;
    let resolvedRuntimeModel: string | null = runtimeModel?.trim() || null;
    if (parentTaskId) {
      const parent = this.db.prepare(
        "SELECT root_task_id AS rootTaskId, org_id AS orgId, project_id AS projectId, execution_safety_mode AS executionSafetyMode, reasoning_effort AS reasoningEffort, runtime_provider_id AS runtimeProviderId, runtime_model AS runtimeModel, id FROM background_tasks WHERE id = ?",
      ).get(parentTaskId) as {
        rootTaskId: string | null;
        orgId: string | null;
        projectId: string | null;
        executionSafetyMode: ExecutionSafetyMode | null;
        reasoningEffort: ReasoningEffortLevel | null;
        runtimeProviderId: string | null;
        runtimeModel: string | null;
        id: string;
      } | undefined;
      if (!resolvedRootTaskId) resolvedRootTaskId = parent?.rootTaskId ?? parent?.id ?? parentTaskId;
      if (!resolvedOrgId && parent?.orgId) resolvedOrgId = parent.orgId;
      if (!resolvedProjectId && parent?.projectId) resolvedProjectId = parent.projectId;
      if (!resolvedSafetyMode && parent?.executionSafetyMode) resolvedSafetyMode = parent.executionSafetyMode;
      if (!resolvedReasoningEffort && parent?.reasoningEffort) resolvedReasoningEffort = parent.reasoningEffort;
      if (!resolvedRuntimeProviderId && parent?.runtimeProviderId) resolvedRuntimeProviderId = parent.runtimeProviderId;
      if (!resolvedRuntimeModel && !runtimeProviderId && parent?.runtimeModel) resolvedRuntimeModel = parent.runtimeModel;
    }
    if ((!resolvedSafetyMode || !resolvedReasoningEffort || !resolvedRuntimeProviderId || (!resolvedRuntimeModel && !runtimeProviderId)) && resolvedRootTaskId && resolvedRootTaskId !== id) {
      const rootRow = this.db.prepare(
        "SELECT execution_safety_mode AS executionSafetyMode, reasoning_effort AS reasoningEffort, runtime_provider_id AS runtimeProviderId, runtime_model AS runtimeModel FROM background_tasks WHERE id = ?",
      ).get(resolvedRootTaskId) as {
        executionSafetyMode: ExecutionSafetyMode | null;
        reasoningEffort: ReasoningEffortLevel | null;
        runtimeProviderId: string | null;
        runtimeModel: string | null;
      } | undefined;
      if (!resolvedSafetyMode && rootRow?.executionSafetyMode) resolvedSafetyMode = rootRow.executionSafetyMode;
      if (!resolvedReasoningEffort && rootRow?.reasoningEffort) resolvedReasoningEffort = rootRow.reasoningEffort;
      if (!resolvedRuntimeProviderId && rootRow?.runtimeProviderId) resolvedRuntimeProviderId = rootRow.runtimeProviderId;
      if (!resolvedRuntimeModel && !runtimeProviderId && rootRow?.runtimeModel) resolvedRuntimeModel = rootRow.runtimeModel;
    }
    if (!resolvedSafetyMode) {
      resolvedSafetyMode = DEFAULT_EXECUTION_SAFETY_MODE;
    }
    if (!resolvedOrgId && channelId) {
      const ch = this.db.prepare("SELECT org_id AS orgId FROM channels WHERE id = ?").get(channelId) as { orgId: string | null } | undefined;
      if (ch?.orgId) resolvedOrgId = ch.orgId;
    }
    if (!resolvedOrgId && assigneeAgentId) {
      const ag = this.db.prepare("SELECT org_id AS orgId FROM agents WHERE id = ?").get(assigneeAgentId) as { orgId: string | null } | undefined;
      if (ag?.orgId) resolvedOrgId = ag.orgId;
    }
    if (!resolvedRootTaskId && taskKind === "matter") {
      resolvedRootTaskId = id;
    }
    let effectiveAssignee = assigneeAgentId ?? null;
    if (!effectiveAssignee && defaultAssignee !== null) {
      const orgPrimary = resolvedOrgId
        ? (this.db.prepare("SELECT id FROM agents WHERE org_id = ? AND archived = 0 ORDER BY created_at ASC LIMIT 1").get(resolvedOrgId) as { id: string } | undefined)?.id
        : undefined;
      const anyPrimary = !resolvedOrgId
        ? (this.db.prepare("SELECT id FROM agents WHERE archived = 0 ORDER BY (id = ?) DESC, created_at ASC LIMIT 1").get(DEFAULT_AGENT_ID) as { id: string } | undefined)?.id
        : undefined;
      effectiveAssignee = orgPrimary ?? anyPrimary ?? defaultAssignee;
    }
    const matterPhase: MatterPhase | null = taskKind === "matter" ? (input.matterPhase ?? "running") : null;
    const defaultDisposition: MatterDisposition = (
      matterPhase === "completed" || matterPhase === "stopped" || matterPhase === "needs_boss" || matterPhase === "interrupted"
    )
      ? "needs_action"
      : matterPhase === "cancelled"
        ? "closed"
        : "in_progress";
    const disposition: MatterDisposition | null = taskKind === "matter"
      ? (input.disposition ?? defaultDisposition)
      : null;
    const lastDeliveredAt = taskKind === "matter" && disposition === "needs_action" ? at : null;
    const closedAt = taskKind === "matter" && disposition === "closed" ? at : null;
    const progressTotal = taskKind === "matter" ? 1 : 0;

    const inserted = this.db.prepare(`INSERT INTO background_tasks
      (id, org_id, project_id, request_id, title, title_source, text, attachments, status, source_run_id, source_message_id,
       channel_id, assignee_agent_id, reviewer_runtime_provider_id, reviewer_model, parent_task_id,
       task_kind, matter_role, source_matter_id, root_task_id, matter_phase, disposition,
       last_delivered_at, closed_at,
       progress_done, progress_total, recovery_attempts, max_recovery_attempts, boss_summary,
       workspace_mode, workspace_path, execution_safety_mode, reasoning_effort, runtime_provider_id, runtime_model, runtime_routing_meta_json, target_node_json, max_review_rounds, priority,
       schedule_id, scheduled_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING`)
      .run(id, resolvedOrgId, resolvedProjectId, requestId, title, titleSource ?? null, text, JSON.stringify(attachments), sourceRunId ?? null,
        sourceMessageId ?? null, channelId, effectiveAssignee ?? null,
        reviewerRuntimeProviderId?.trim() || null, reviewerModel?.trim() || null, parentTaskId ?? null,
        taskKind, matterRole, sourceMatterId, resolvedRootTaskId, matterPhase, disposition,
        lastDeliveredAt, closedAt,
        progressTotal, Math.max(1, Math.min(10, Math.round(maxRecoveryAttempts))), bossSummary ?? null,
        workspaceMode, workspacePath ?? null, resolvedSafetyMode, resolvedReasoningEffort, resolvedRuntimeProviderId, resolvedRuntimeModel,
        runtimeRoutingMeta ? JSON.stringify(runtimeRoutingMeta) : null,
        targetNode ? JSON.stringify(targetNode) : null,
        maxReviewRounds, priority, schedule?.id ?? null, schedule?.at ?? null, at, at);
    const created = this.findRequest(requestId)!;
    if (inserted.changes === 1 && created.taskKind === "subtask" && created.rootTaskId && created.rootTaskId !== created.id) {
      this.recomputeMatterProgress(created.rootTaskId, at);
    }
    return created;
  }

  listAllTasks(limit = 80, orgId?: string): BackgroundTask[] {
    const cap = Math.max(1, Math.min(200, limit));
    const rows = (orgId
      ? this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
          WHERE ${HAS_VISIBLE_WORK} AND org_id = ?
          ORDER BY CASE WHEN status = 'running' THEN 0 WHEN status = 'queued' THEN 1 ELSE 2 END, updated_at DESC
          LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
          WHERE ${HAS_VISIBLE_WORK}
          ORDER BY CASE WHEN status = 'running' THEN 0 WHEN status = 'queued' THEN 1 ELSE 2 END, updated_at DESC
          LIMIT ?`).all(cap)) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  listMatters(filter: MatterListFilter = {}): BackgroundTask[] {
    const conditions = ["task_kind = 'matter'", HAS_VISIBLE_WORK];
    const params: (string | number)[] = [];
    const scheduleParams = filter.scheduleList
      ? [filter.orgId ?? null, filter.orgId ?? null, JSON.stringify(filter.activeCommandMatterIds ?? [])]
      : [];
    if (filter.scheduleList === "visible") {
      conditions.push("id NOT IN (SELECT id FROM ranked_schedule_runs WHERE quiet = 1 OR position > 1)");
    }
    if (filter.orgId) {
      conditions.push("org_id = ?");
      params.push(filter.orgId);
    }
    if (filter.projectId === "__unassigned__") {
      conditions.push("project_id IS NULL");
    } else if (filter.projectId) {
      conditions.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.phase) {
      conditions.push("matter_phase = ?");
      params.push(filter.phase);
    }
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(filter.channelId);
    }
    params.push(Math.max(1, Math.min(200, filter.limit ?? 80)));
    const rows = this.db.prepare(`${filter.scheduleList ? SCHEDULE_TASK_LIST : ""}
      SELECT ${taskColumns}${filter.scheduleList ? `, (SELECT CASE WHEN quiet = 1 THEN 'quiet' ELSE 'routine' END
        FROM ranked_schedule_runs WHERE ranked_schedule_runs.id = background_tasks.id) AS scheduleListMode` : ""}
      FROM background_tasks
      WHERE ${conditions.join(" AND ")}
      ORDER BY CASE
        WHEN matter_phase = 'needs_boss' THEN 0
        WHEN matter_phase = 'interrupted' THEN 1
        WHEN matter_phase = 'recovering' THEN 2
        WHEN matter_phase = 'running' THEN 3
        WHEN EXISTS (
          SELECT 1 FROM wakeup_waits w
          WHERE w.status = 'active'
            AND (w.root_task_id = background_tasks.id OR w.task_id = background_tasks.id)
        ) THEN 3
        WHEN matter_phase = 'planning' THEN 4
        WHEN matter_phase = 'triaged' THEN 5
        WHEN matter_phase = 'finalizing' THEN 6
        WHEN matter_phase = 'stopped' THEN 7
        WHEN matter_phase = 'completed' THEN 8
        ELSE 9
      END, updated_at DESC
      LIMIT ?`).all(...scheduleParams, ...params) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  setMatterProject(rootTaskId: string, projectId: string | null): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    this.db.prepare("UPDATE background_tasks SET project_id = ? WHERE id = ? OR root_task_id = ?")
      .run(projectId, rootId, rootId);
    return this.findTask(rootId);
  }

  setMatterOwner(root: BackgroundTask, assigneeAgentId: string, at: number): BackgroundTask {
    this.db.prepare(`UPDATE background_tasks
      SET updated_at = ?,
          assignee_agent_id = CASE WHEN status = 'queued' THEN ? ELSE assignee_agent_id END
      WHERE id = ?`).run(at, assigneeAgentId, root.id);
    return this.task(root.id);
  }

  setMatterSafetyMode(rootTaskId: string, mode: ExecutionSafetyMode | null): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    this.db.prepare("UPDATE background_tasks SET execution_safety_mode = ? WHERE id = ? OR root_task_id = ?")
      .run(mode, rootId, rootId);
    return this.findTask(rootId);
  }

  setMatterReasoningEffort(rootTaskId: string, effort: ReasoningEffortLevel | null): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    this.db.prepare("UPDATE background_tasks SET reasoning_effort = ? WHERE id = ? OR root_task_id = ?")
      .run(effort, rootId, rootId);
    return this.findTask(rootId);
  }

  setMatterRuntime(
    rootTaskId: string,
    patch: {
      runtimeProviderId?: string | null;
      runtimeModel?: string | null;
      reasoningEffort?: ReasoningEffortLevel | null;
      runtimeRoutingMeta?: RuntimeRoutingMeta | null;
    },
  ): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    const root = rootId === existing.id ? existing : this.findTask(rootId);
    if (!root) return undefined;
    const nextProviderId = patch.runtimeProviderId !== undefined
      ? (patch.runtimeProviderId && patch.runtimeProviderId.trim() ? patch.runtimeProviderId.trim() : null)
      : (root.runtimeProviderId ?? null);
    const nextModel = patch.runtimeModel !== undefined
      ? (patch.runtimeModel && patch.runtimeModel.trim() ? patch.runtimeModel.trim() : null)
      : (root.runtimeModel ?? null);
    const nextEffort = patch.reasoningEffort !== undefined
      ? (patch.reasoningEffort ?? null)
      : (root.reasoningEffort ?? null);
    const nextMeta = patch.runtimeRoutingMeta !== undefined
      ? (patch.runtimeRoutingMeta ? JSON.stringify(patch.runtimeRoutingMeta) : null)
      : (root.runtimeRoutingMeta ? JSON.stringify(root.runtimeRoutingMeta) : null);
    this.db.prepare(
      `UPDATE background_tasks
       SET runtime_provider_id = ?, runtime_model = ?, reasoning_effort = ?, runtime_routing_meta_json = ?
       WHERE id = ? OR (root_task_id = ? AND status = 'queued')`,
    ).run(nextProviderId, nextModel, nextEffort, nextMeta, rootId, rootId);
    return this.findTask(rootId);
  }

  setMatterWorkspacePath(rootTaskId: string, workspacePath: string | null): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    const clean = workspacePath && workspacePath.trim() ? workspacePath.trim() : null;
    this.db.prepare("UPDATE background_tasks SET workspace_path = ? WHERE id = ? OR root_task_id = ?")
      .run(clean, rootId, rootId);
    return this.findTask(rootId);
  }

  renameMatter(rootTaskId: string, title: string): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    this.db.prepare("UPDATE background_tasks SET title = ?, title_source = 'user' WHERE id = ?")
      .run(title, rootId);
    return this.findTask(rootId);
  }

  applyAutoGeneratedMatterTitle(rootTaskId: string, title: string): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    const updated = this.db.prepare(
      "UPDATE background_tasks SET title = ?, title_source = 'auto' WHERE id = ? AND title_source = 'auto_pending'",
    ).run(title, rootId);
    if (updated.changes === 0) return undefined;
    return this.findTask(rootId);
  }

  listSubtasksForMatter(rootTaskId: string, includeInternal = false, window?: {
    since?: number;
    before?: number;
    followupIds: readonly string[];
  }): BackgroundTask[] {
    const kindFilter = includeInternal
      ? "task_kind IN ('subtask', 'review', 'recovery', 'followup')"
      : "task_kind IN ('subtask', 'review')";
    const bounds = window ? `AND (
        ((? IS NULL OR created_at >= ?) AND (? IS NULL OR created_at < ?))
        OR parent_task_id IN (SELECT value FROM json_each(?))
        OR (? IS NULL AND status IN ('queued', 'running'))
      )` : "";
    const params = window
      ? [window.since ?? null, window.since ?? null, window.before ?? null, window.before ?? null,
        JSON.stringify(window.followupIds), window.before ?? null]
      : [];
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE root_task_id = ? AND id != ? AND ${kindFilter} ${bounds}
      ORDER BY created_at ASC, rowid ASC`).all(rootTaskId, rootTaskId, ...params) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  listMatterSubtaskMetadata(rootTaskId: string): BackgroundTask[] {
    const rows = this.db.prepare(`SELECT id, title, status, task_kind AS taskKind, parent_task_id AS parentTaskId,
      root_task_id AS rootTaskId, assignee_agent_id AS assigneeAgentId, run_id AS runId, review_round AS reviewRound,
      created_at AS createdAt, updated_at AS updatedAt, finished_at AS finishedAt
      FROM background_tasks WHERE root_task_id = ? AND id != ? AND task_kind IN ('subtask', 'review')
      ORDER BY created_at ASC, rowid ASC`).all(rootTaskId, rootTaskId) as unknown as (Pick<BackgroundTask,
        "id" | "title" | "status" | "taskKind" | "rootTaskId" | "createdAt" | "updatedAt"> & {
        parentTaskId: string | null;
        assigneeAgentId: string | null;
        runId: string | null;
        reviewRound: number | null;
        finishedAt: number | null;
      })[];
    return rows.map(({ parentTaskId, assigneeAgentId, runId, reviewRound, finishedAt, ...row }) => ({
      ...row,
      text: "",
      detailsDeferred: true,
      ...(parentTaskId ? { parentTaskId } : {}),
      ...(assigneeAgentId ? { assigneeAgentId } : {}),
      ...(runId ? { runId } : {}),
      ...(reviewRound !== null ? { reviewRound } : {}),
      ...(finishedAt !== null ? { finishedAt } : {}),
    }));
  }

  hasPartnerContinuation(rootTaskId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM background_tasks WHERE root_task_id = ? AND task_kind = 'followup' LIMIT 1").get(rootTaskId));
  }

  listFollowupsForMatter(rootTaskId: string): BackgroundTask[] {
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE root_task_id = ? AND id != ?
        AND (task_kind = 'followup' OR substr(request_id, 1, 14) = 'boss-instruct:')
      ORDER BY created_at ASC, rowid ASC`).all(rootTaskId, rootTaskId) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  listFollowupPage(rootTaskId: string, before: string | undefined, limit: number) {
    const followup = "(task_kind = 'followup' OR substr(request_id, 1, 14) = 'boss-instruct:')";
    const cursor = before ? this.db.prepare(`SELECT created_at AS createdAt, rowid AS sequence
      FROM background_tasks WHERE root_task_id = ? AND id = ? AND id != root_task_id AND ${followup}`)
      .get(rootTaskId, before) as { createdAt: number; sequence: number } | undefined : undefined;
    if (before && !cursor) throw new Error("找不到任务进展分页位置。");
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE root_task_id = ? AND id != ? AND ${followup}
        AND (? IS NULL OR (created_at, rowid) < (?, ?))
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(
        rootTaskId, rootTaskId, cursor?.createdAt ?? null, cursor?.createdAt ?? null, cursor?.sequence ?? null, limit,
      ) as unknown as TaskRow[];
    const hasRootTurn = rows.length < limit;
    const oldest = rows.at(-1);
    return {
      followups: rows.reverse().map(taskFromRow),
      rootTurnIncluded: hasRootTurn,
      nextCursor: hasRootTurn ? undefined : oldest?.id,
      since: hasRootTurn ? undefined : oldest?.createdAt,
      beforeAt: cursor?.createdAt,
    };
  }

  hasRunningFollowup(rootTaskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ?
        AND (task_kind = 'followup' OR substr(request_id, 1, 14) = 'boss-instruct:')
        AND status = 'running'
      LIMIT 1`).get(rootTaskId, rootTaskId));
  }

  /**
   * True when the Matter's lead owner already has a running root/followup/recovery turn.
   * Used to enforce strict single-flight execution for lead-owner turns within the same Matter.
   */
  hasActiveMatterTurn(rootTaskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE (id = ? OR root_task_id = ?)
        AND COALESCE(task_kind, 'matter') IN ('matter', 'followup', 'recovery')
        AND status = 'running'
      LIMIT 1`).get(rootTaskId, rootTaskId));
  }

  hasActiveMatterAgentTurn(rootTaskId: string, agentId: string): boolean {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks bt
      LEFT JOIN runs r ON r.id = bt.run_id
      WHERE (bt.id = ? OR bt.root_task_id = ?)
        AND COALESCE(bt.task_kind, 'matter') IN ('matter', 'followup', 'recovery', 'review', 'subtask')
        AND bt.status = 'running'
        AND COALESCE(NULLIF(trim(bt.assignee_agent_id), ''), r.agent_id) = ?
      LIMIT 1`).get(rootTaskId, rootTaskId, cleanAgentId));
  }

  /**
   * Counts running parallel read-only subtasks for a (Matter, Agent) pair.
   * Read-only exploration/research subtasks may run concurrently up to a safe cap
   * instead of serializing behind the strict single-flight write lock.
   */
  countRunningReadOnlySubtasks(rootTaskId: string, agentId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM background_tasks
      WHERE root_task_id = ?
        AND task_kind = 'subtask'
        AND status = 'running'
        AND execution_safety_mode = 'readonly'
        AND assignee_agent_id = ?`).get(rootTaskId, agentId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  hasActiveMutatingMatterAgentTurn(rootTaskId: string, agentId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE (id = ? OR root_task_id = ?)
        AND COALESCE(task_kind, 'matter') IN ('matter', 'followup', 'recovery', 'review', 'subtask')
        AND status = 'running'
        AND NOT (COALESCE(task_kind, 'matter') = 'subtask' AND COALESCE(execution_safety_mode, '') = 'readonly')
        AND assignee_agent_id = ?
      LIMIT 1`).get(rootTaskId, rootTaskId, agentId));
  }

  listRunningWorkspacePaths(rootTaskId: string): string[] {
    const rows = this.db.prepare(`SELECT workspace_path AS wp FROM background_tasks
      WHERE (id = ? OR root_task_id = ?)
        AND status = 'running'
        AND workspace_path IS NOT NULL AND workspace_path != ''
        AND COALESCE(execution_safety_mode, '') != 'readonly'`).all(rootTaskId, rootTaskId) as { wp: string }[];
    return rows.map((r) => resolve(r.wp));
  }

  listRunningLeadTaskIds(rootTaskId: string, blockingAgentId?: string): string[] {
    const cleanAgentId = blockingAgentId?.trim();
    const rows = cleanAgentId
      ? this.db.prepare(`SELECT bt.id FROM background_tasks bt
          LEFT JOIN runs r ON r.id = bt.run_id
          WHERE (bt.id = ? OR bt.root_task_id = ?)
            AND bt.status = 'running'
            AND (
              COALESCE(bt.task_kind, 'matter') IN ('matter', 'followup', 'recovery')
              OR (
                COALESCE(bt.task_kind, 'matter') IN ('subtask', 'review')
                AND COALESCE(NULLIF(trim(bt.assignee_agent_id), ''), r.agent_id) = ?
              )
            )`).all(rootTaskId, rootTaskId, cleanAgentId) as { id: string }[]
      : this.db.prepare(`SELECT id FROM background_tasks
          WHERE (id = ? OR root_task_id = ?)
            AND COALESCE(task_kind, 'matter') IN ('matter', 'followup', 'recovery')
            AND status = 'running'`).all(rootTaskId, rootTaskId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  listRunningConversationTaskIds(rootTaskId: string): string[] {
    const rows = this.db.prepare(`SELECT id FROM background_tasks
      WHERE (id = ? OR root_task_id = ?)
        AND COALESCE(task_kind, 'matter') IN ('matter', 'followup', 'recovery', 'review', 'subtask')
        AND status = 'running'`).all(rootTaskId, rootTaskId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  listQueuedConversationTaskIds(rootTaskId: string): string[] {
    const rows = this.db.prepare(`SELECT id FROM background_tasks
      WHERE (id = ? OR root_task_id = ?)
        AND COALESCE(task_kind, 'matter') IN ('matter', 'followup', 'recovery', 'review', 'subtask')
        AND status = 'queued'
      ORDER BY priority DESC, created_at ASC, rowid ASC`).all(rootTaskId, rootTaskId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  boostTaskPriority(taskId: string, rootTaskId: string, at: number): void {
    const maxRow = this.db.prepare(`SELECT COALESCE(MAX(priority), 0) AS maxPriority
      FROM background_tasks
      WHERE id = ? OR root_task_id = ?`).get(rootTaskId, rootTaskId) as { maxPriority?: number } | undefined;
    const nextPriority = Number(maxRow?.maxPriority ?? 0) + 10;
    this.db.prepare(`UPDATE background_tasks SET priority = ?, updated_at = ? WHERE id = ?`)
      .run(nextPriority, at, taskId);
  }

  hasActiveFollowupOrRecovery(rootTaskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ?
        AND (
          task_kind IN ('followup', 'recovery')
          OR substr(request_id, 1, 14) = 'boss-instruct:'
          OR substr(request_id, 1, 9) = 'decision:'
        )
        AND status IN ('queued', 'running')
      LIMIT 1`).get(rootTaskId, rootTaskId));
  }

  hasActiveRecovery(rootTaskId: string, excludeTaskId?: string, failedTaskId?: string): boolean {
    const clauses: string[] = [];
    const params: (string | number)[] = [rootTaskId, rootTaskId];
    if (excludeTaskId) {
      clauses.push("AND id != ?");
      params.push(excludeTaskId);
    }
    if (failedTaskId) {
      const prefix = `recovery:${failedTaskId}:`;
      clauses.push("AND substr(request_id, 1, ?) = ?");
      params.push(prefix.length, prefix);
    }
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ?
        ${clauses.join("\n        ")}
        AND task_kind = 'recovery'
        AND status IN ('queued', 'running')
      LIMIT 1`).get(...params));
  }

  listActiveRecoveries(rootTaskId: string, failedTaskId?: string, excludeTaskId?: string): BackgroundTask[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [rootTaskId, rootTaskId];
    if (excludeTaskId) {
      clauses.push("AND id != ?");
      params.push(excludeTaskId);
    }
    if (failedTaskId) {
      const prefix = `recovery:${failedTaskId}:`;
      clauses.push("AND substr(request_id, 1, ?) = ?");
      params.push(prefix.length, prefix);
    }
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE root_task_id = ? AND id != ?
        ${clauses.join("\n        ")}
        AND task_kind = 'recovery'
        AND status IN ('queued', 'running')
      ORDER BY created_at ASC, rowid ASC`).all(...params) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  hasDispatchedRelayChildSince(
    rootTaskId: string,
    parentTaskId: string,
    sinceAt: number,
    opts?: { includeInterrupted?: boolean },
  ): boolean {
    const statusClause = opts?.includeInterrupted
      ? "status IN ('queued', 'running', 'completed', 'interrupted')"
      : "status IN ('queued', 'running', 'completed')";
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ?
        AND parent_task_id = ?
        AND id != ?
        AND id != ?
        AND created_at >= ?
        AND ${statusClause}
        AND (
          task_kind = 'review'
          OR substr(request_id, 1, 6) = 'relay:'
          OR substr(request_id, 1, 5) = 'mail:'
        )
      LIMIT 1`).get(rootTaskId, parentTaskId, rootTaskId, parentTaskId, sinceAt));
  }

  supersedeInterruptedTask(id: string, nextStatus: "completed" | "stopped", at: number): boolean {
    const info = this.db.prepare(`UPDATE background_tasks
      SET status = ?, error = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ?
      WHERE id = ? AND status = 'interrupted'`).run(nextStatus, at, at, id);
    return Number(info.changes ?? 0) > 0;
  }

  hasActiveReviews(rootTaskId: string, excludeTaskId?: string): boolean {
    const excludeClause = excludeTaskId ? "AND id != ?" : "";
    const params = excludeTaskId ? [rootTaskId, rootTaskId, excludeTaskId] : [rootTaskId, rootTaskId];
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ?
        ${excludeClause}
        AND task_kind = 'review'
        AND status IN ('queued', 'running')
      LIMIT 1`).get(...params));
  }

  cancelQueuedRecoveries(rootTaskId: string, reason: string, at: number, failedTaskId?: string): number {
    if (failedTaskId) {
      const prefix = `recovery:${failedTaskId}:`;
      return Number(this.db.prepare(`UPDATE background_tasks
        SET status = 'stopped', error = ?, finished_at = ?, updated_at = ?
        WHERE root_task_id = ? AND id != ? AND task_kind = 'recovery' AND status = 'queued'
          AND substr(request_id, 1, ?) = ?`)
        .run(reason, at, at, rootTaskId, rootTaskId, prefix.length, prefix).changes ?? 0);
    }
    return Number(this.db.prepare(`UPDATE background_tasks
      SET status = 'stopped', error = ?, finished_at = ?, updated_at = ?
      WHERE root_task_id = ? AND id != ? AND task_kind = 'recovery' AND status = 'queued'`)
      .run(reason, at, at, rootTaskId, rootTaskId).changes ?? 0);
  }

  /**
   * True when any task in the Matter tree (root matter, subtasks, reviews,
   * recoveries, or followups) is currently running OR queued with all DAG
   * dependencies satisfied (i.e. actually schedulable by the orchestrator).
   */
  hasActiveMatterWork(rootTaskId: string, excludeTaskIds?: string | readonly string[]): boolean {
    const excluded = typeof excludeTaskIds === "string"
      ? (excludeTaskIds ? [excludeTaskIds] : [])
      : Array.isArray(excludeTaskIds)
        ? excludeTaskIds.filter(Boolean)
        : [];
    const excludeClause = excluded.length > 0
      ? `AND t.id NOT IN (${excluded.map(() => "?").join(", ")})`
      : "";
    const params = [rootTaskId, rootTaskId, ...excluded];
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks t
      WHERE (t.id = ? OR t.root_task_id = ?)
        ${excludeClause}
        AND (
          t.status = 'running'
          OR (
            t.status = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM task_dependencies d
              JOIN background_tasks dep ON dep.id = d.depends_on_task_id
              WHERE d.task_id = t.id AND dep.status != 'completed'
            )
          )
        )
      LIMIT 1`).get(...params));
  }

  /**
   * Same as `hasActiveMatterWork`, scoped strictly to child tasks (`subtask`,
   * `review`, `recovery`, `followup`) under `rootTaskId`.
   */
  hasActiveChildWork(rootTaskId: string, excludeTaskId?: string): boolean {
    const excludeClause = excludeTaskId ? "AND t.id != ?" : "";
    const params = excludeTaskId
      ? [rootTaskId, rootTaskId, excludeTaskId]
      : [rootTaskId, rootTaskId];
    return Boolean(this.db.prepare(`SELECT 1 FROM background_tasks t
      WHERE t.root_task_id = ? AND t.id != ?
        ${excludeClause}
        AND (
          t.status = 'running'
          OR (
            t.status = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM task_dependencies d
              JOIN background_tasks dep ON dep.id = d.depends_on_task_id
              WHERE d.task_id = t.id AND dep.status != 'completed'
            )
          )
        )
      LIMIT 1`).get(...params));
  }

  hasBlockedQueuedSubtask(rootTaskId: string): {
    blocked: boolean;
    hasFailed: boolean;
    hasInterrupted: boolean;
  } {
    const blocked = Boolean(this.db.prepare(`SELECT 1 FROM background_tasks t
      WHERE t.root_task_id = ? AND t.id != ? AND t.task_kind = 'subtask' AND t.status = 'queued'
        AND EXISTS (
          SELECT 1 FROM task_dependencies d
          JOIN background_tasks dep ON dep.id = d.depends_on_task_id
          WHERE d.task_id = t.id AND dep.status != 'completed'
        )
      LIMIT 1`).get(rootTaskId, rootTaskId));
    if (!blocked) return { blocked: false, hasFailed: false, hasInterrupted: false };
    const hasFailed = Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ? AND task_kind = 'subtask' AND status = 'failed' LIMIT 1`)
      .get(rootTaskId, rootTaskId));
    const hasInterrupted = Boolean(this.db.prepare(`SELECT 1 FROM background_tasks
      WHERE root_task_id = ? AND id != ? AND task_kind = 'subtask' AND status = 'interrupted' LIMIT 1`)
      .get(rootTaskId, rootTaskId));
    return { blocked: true, hasFailed, hasInterrupted };
  }

  listWaitingMatters(orgId?: string): BackgroundTask[] {
    const rows = (orgId
      ? this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
          WHERE task_kind = 'matter' AND disposition = 'waiting' AND org_id = ? AND ${HAS_VISIBLE_WORK}
          ORDER BY updated_at DESC LIMIT 200`).all(orgId)
      : this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
          WHERE task_kind = 'matter' AND disposition = 'waiting' AND ${HAS_VISIBLE_WORK}
          ORDER BY updated_at DESC LIMIT 200`).all()) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  markMatterViewed(rootTaskId: string, at: number): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const rootId = existing.taskKind === "matter" ? existing.id : (existing.rootTaskId ?? existing.id);
    this.db.prepare(`UPDATE background_tasks
      SET last_viewed_at = MAX(COALESCE(last_viewed_at, 0), ?)
      WHERE id = ?`).run(at, rootId);
    return this.findTask(rootId);
  }

  updateMatterMeta(
    rootTaskId: string,
    patch: {
      matterPhase?: MatterPhase;
      disposition?: MatterDisposition;
      lastDeliveredAt?: number | null;
      lastViewedAt?: number | null;
      closedAt?: number | null;
      waitingMeta?: MatterWaitingMeta | null;
      workingLedger?: MatterWorkingLedger | null;
      executionPlan?: MatterExecutionPlan | null;
      bossSummary?: string | null;
      recoveryAttempts?: number;
      maxRecoveryAttempts?: number;
      status?: BackgroundTask["status"];
      error?: string | null;
      finishedAt?: number | null;
      touchUpdatedAt?: boolean;
    },
    at: number,
  ): BackgroundTask | undefined {
    const existing = this.findTask(rootTaskId);
    if (!existing) return undefined;
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.touchUpdatedAt !== false) {
      sets.push("updated_at = ?");
      params.push(at);
    }
    if (patch.matterPhase !== undefined) {
      sets.push("matter_phase = ?");
      params.push(patch.matterPhase);
    }
    if (patch.disposition !== undefined) {
      sets.push("disposition = ?");
      params.push(patch.disposition);
    }
    if (patch.lastDeliveredAt !== undefined) {
      sets.push("last_delivered_at = ?");
      params.push(patch.lastDeliveredAt);
    }
    if (patch.lastViewedAt !== undefined) {
      sets.push("last_viewed_at = ?");
      params.push(patch.lastViewedAt);
    }
    if (patch.closedAt !== undefined) {
      sets.push("closed_at = ?");
      params.push(patch.closedAt);
    }
    if (patch.waitingMeta !== undefined) {
      sets.push("waiting_meta_json = ?");
      params.push(patch.waitingMeta ? JSON.stringify(patch.waitingMeta) : null);
    }
    if (patch.workingLedger !== undefined) {
      sets.push("working_ledger_json = ?");
      params.push(patch.workingLedger ? JSON.stringify(patch.workingLedger) : null);
    }
    if (patch.executionPlan !== undefined) {
      sets.push("execution_plan_json = ?");
      params.push(patch.executionPlan ? JSON.stringify(patch.executionPlan) : null);
    }
    if (patch.bossSummary !== undefined) {
      sets.push("boss_summary = ?");
      params.push(patch.bossSummary);
    }
    if (patch.recoveryAttempts !== undefined) {
      sets.push("recovery_attempts = ?");
      params.push(Math.max(0, Math.round(patch.recoveryAttempts)));
    }
    if (patch.maxRecoveryAttempts !== undefined) {
      sets.push("max_recovery_attempts = ?");
      params.push(Math.max(1, Math.min(10, Math.round(patch.maxRecoveryAttempts))));
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(patch.error);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      params.push(patch.finishedAt);
    }
    if (sets.length === 0) return existing;
    params.push(rootTaskId);
    this.db.prepare(`UPDATE background_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return this.findTask(rootTaskId);
  }

  incrementRecoveryAttempts(rootTaskId: string, at: number): { attempts: number; maxAttempts: number; exceeded: boolean } {
    const existing = this.findTask(rootTaskId);
    if (!existing) return { attempts: 1, maxAttempts: 3, exceeded: false };
    const attempts = (existing.recoveryAttempts ?? 0) + 1;
    const maxAttempts = existing.maxRecoveryAttempts ?? 3;
    this.db.prepare("UPDATE background_tasks SET recovery_attempts = ?, updated_at = ? WHERE id = ?")
      .run(attempts, at, rootTaskId);
    return { attempts, maxAttempts, exceeded: attempts > maxAttempts };
  }

  recomputeMatterProgress(rootTaskId: string, at: number): BackgroundTask | undefined {
    const matter = this.findTask(rootTaskId);
    if (!matter || matter.taskKind !== "matter") return matter;
    const subtasks = this.db.prepare(`SELECT status
      FROM background_tasks
      WHERE root_task_id = ? AND id != ? AND task_kind = 'subtask'`)
      .all(rootTaskId, rootTaskId) as { status: string }[];

    let progressTotal = 1;
    let progressDone = matter.status === "completed" ? 1 : 0;

    const effectiveSubtasks = subtasks.filter((s) => s.status !== "stopped");
    if (effectiveSubtasks.length > 0) {
      progressTotal = effectiveSubtasks.length;
      progressDone = effectiveSubtasks.filter((s) => s.status === "completed").length;
    }

    this.db.prepare(`UPDATE background_tasks
      SET progress_done = ?, progress_total = ?, updated_at = MAX(updated_at, ?)
      WHERE id = ?`)
      .run(progressDone, progressTotal, at, rootTaskId);
    return this.findTask(rootTaskId);
  }

  reassignTask(id: string, assigneeAgentId: string, feedback: string | undefined, at: number): BackgroundTask {
    const task = this.task(id);
    if (task.status === "running") {
      throw new Error("该步骤正在执行中，无法覆盖重排。");
    }
    const updatedText = feedback ? `${task.text}\n\n---\n${feedback}` : task.text;
    this.db.prepare(`UPDATE background_tasks
      SET assignee_agent_id = ?, status = 'queued', run_id = NULL, error = NULL, finished_at = NULL,
          text = ?, updated_at = ?
      WHERE id = ?`).run(assigneeAgentId, updatedText, at, id);
    const updated = this.task(id);
    if (updated.rootTaskId && updated.rootTaskId !== updated.id) {
      this.recomputeMatterProgress(updated.rootTaskId, at);
    }
    return updated;
  }

  markSkipped(id: string, note: string, at: number): BackgroundTask {
    this.db.prepare(`UPDATE background_tasks
      SET status = 'completed', reviewer_runtime_provider_id = NULL, reviewer_model = NULL, error = ?, finished_at = ?, updated_at = ?
      WHERE id = ?`).run(note || "已按决定跳过该步骤", at, at, id);
    const updated = this.task(id);
    if (updated.rootTaskId && updated.rootTaskId !== updated.id) {
      this.recomputeMatterProgress(updated.rootTaskId, at);
    }
    return updated;
  }

  createForegroundTask(input: BackgroundTaskInput, run: WorkRun, at: number) {
    const task = this.createTask(input, at);
    this.db.prepare(`UPDATE background_tasks
      SET mode = 'foreground', run_id = ?, status = ?, error = ?, finished_at = ? WHERE id = ?`)
      .run(run.id, run.status, run.error ?? null, run.status === "running" ? null : run.updatedAt, task.id);
    return this.task(task.id);
  }

  continueForegroundTask(id: string, runId: string, at: number) {
    this.db.prepare(`UPDATE background_tasks
      SET source_run_id = COALESCE(source_run_id, (SELECT run_id FROM messages WHERE id = source_message_id), run_id),
      run_id = ?, status = 'running', error = NULL,
      finished_at = NULL, updated_at = ? WHERE id = ? AND mode = 'foreground'
      AND NOT ${DISCUSSION_ONLY} AND status NOT IN ('running', 'queued')`).run(runId, at, id);
    return this.task(id);
  }

  recordDiscussionActivity(id: string, at: number) {
    this.db.prepare(`UPDATE background_tasks SET updated_at = MAX(updated_at, ?) WHERE id = ? AND ${DISCUSSION_ONLY}`)
      .run(at, id);
  }

  moveForegroundTask(id: string, runId: string, input: { text: string; attachments: string[] }, at: number) {
    const moved = this.db.prepare(`UPDATE background_tasks
      SET mode = NULL, run_id = ?, status = 'running', error = NULL, finished_at = NULL,
        text = ?, attachments = ?, updated_at = ?
      WHERE id = ? AND mode = 'foreground' AND (run_id = ? OR status NOT IN ('running', 'queued'))`)
      .run(runId, input.text, JSON.stringify(input.attachments), at, id, runId);
    return moved.changes === 1 ? this.task(id) : undefined;
  }

  searchWork(query: string) {
    const terms = [...new Set([...new Intl.Segmenter(undefined, { granularity: "word" }).segment(query)]
      .filter(({ isWordLike, segment }) => isWordLike && segment.length > 1).map(({ segment }) => segment.toLowerCase()))].slice(0, 8);
    const rows = this.db.prepare(`WITH matches AS (
      SELECT rowid AS chronology, ${taskColumns},
        5 * (instr(id, ?) = 1) + 4 * (instr(lower(title), lower(?)) > 0) + 2 * (instr(lower(text), lower(?)) > 0)
        + 6 * (length(title) > 1 AND instr(lower(?), lower(title)) > 0)
        + COALESCE((SELECT SUM(2 * (instr(lower(title), value) > 0) + (instr(lower(text), value) > 0))
                    FROM json_each(?)), 0) AS relevance
      FROM background_tasks WHERE ${HAS_VISIBLE_WORK}
    )
    SELECT * FROM matches WHERE ? = '' OR relevance > 0 ORDER BY relevance DESC, updatedAt DESC, chronology DESC LIMIT 8`)
      .all(query, query, query, query, JSON.stringify(terms), query) as unknown as (TaskRow & { chronology: number; relevance: number })[];
    return rows.map(({ chronology: _, relevance: _score, ...task }) => taskFromRow(task));
  }

  fromSourceRun(runId: string) {
    return (this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE source_run_id = ? AND ${HAS_VISIBLE_WORK} ORDER BY rowid DESC LIMIT 4`).all(runId) as unknown as TaskRow[]).map(taskFromRow);
  }

  foregroundAtMessage(runId: string, messageId: string) {
    const row = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE source_run_id = ? AND mode = 'foreground' AND source_message_id = ?
      ORDER BY rowid DESC LIMIT 1`).get(runId, messageId) as TaskRow | undefined;
    return row ? taskFromRow(row) : undefined;
  }

  linkedTaskIdsForSourceRuns(runIds: string[]) {
    return this.db.prepare(`SELECT id FROM background_tasks
      WHERE source_run_id IN (SELECT value FROM json_each(?))
        AND mode = 'foreground' AND EXISTS (SELECT 1 FROM runs WHERE topic_id = background_tasks.id)`)
      .all(JSON.stringify(runIds)).map(({ id }) => String(id));
  }

  fromTopic(topicId: string) {
    return (this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE mode IS NULL AND source_run_id IN (SELECT id FROM runs WHERE topic_id = ?)
      ORDER BY rowid`).all(topicId) as unknown as TaskRow[]).map(taskFromRow);
  }

  nextTask() {
    const row = this.db.prepare(`SELECT ${taskColumns}, attachments FROM background_tasks
      WHERE status = 'queued' ORDER BY priority DESC, updated_at, rowid LIMIT 1`).get() as (TaskRow & { attachments: string }) | undefined;
    if (!row) return undefined;
    const { attachments, ...task } = row;
    return { task: taskFromRow(task), attachments: JSON.parse(attachments) as string[] };
  }

  queuedTasks(limit = 32) {
    const rows = this.db.prepare(`SELECT ${taskColumns}, attachments FROM background_tasks
      WHERE status = 'queued'
        AND (COALESCE(task_kind, 'matter') NOT IN ('matter', 'followup', 'recovery') OR NOT EXISTS (
          SELECT 1 FROM background_tasks AS root
          WHERE root.id = COALESCE(background_tasks.root_task_id, background_tasks.id)
            AND json_extract(root.waiting_meta_json, '$.lockedRuntimeTaskId') IS NOT NULL
        ))
      ORDER BY priority DESC, updated_at, rowid LIMIT ?`)
      .all(limit) as unknown as (TaskRow & { attachments: string })[];
    return rows.map(({ attachments, ...task }) => ({
      task: taskFromRow(task),
      attachments: JSON.parse(attachments) as string[],
    }));
  }

  requeueWithFeedback(id: string, feedback: string, at: number) {
    const task = this.task(id);
    if (task.status === "running") {
      throw new Error("该步骤正在执行中，无法覆盖重排。");
    }
    const updatedText = `${task.text}\n\n---\n${feedback}`;
    this.db.prepare(`UPDATE background_tasks
      SET status = 'queued', run_id = NULL, error = NULL, finished_at = NULL, text = ?, updated_at = ?
      WHERE id = ?`).run(updatedText, at, id);
    this.db.prepare("DELETE FROM schedule_run_results WHERE task_id = ?").run(id);
    return this.task(id);
  }

  markEscalated(id: string, reason: string, at: number) {
    this.db.prepare(`UPDATE background_tasks
      SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ?`)
      .run(reason, at, at, id);
    return this.task(id);
  }

  private availableQueueSlots() {
    const count = this.db.prepare("SELECT count(*) AS count FROM background_tasks WHERE status = 'queued'").get();
    return MAX_QUEUED_TASKS - Number(count?.count ?? 0);
  }

  ensureQueueCapacity() {
    if (this.availableQueueSlots() < 1) throw new Error("等待中的后台任务太多了，等几个任务结束后再添加。");
  }

  start(id: string, runId: string, at: number) {
    const started = this.db.prepare(`UPDATE background_tasks
      SET status = 'running',
          run_id = ?,
          matter_phase = CASE
            WHEN task_kind = 'matter' AND matter_phase IN ('cancelled', 'interrupted', 'stopped', 'needs_boss', 'planning', 'triaged')
              THEN 'running'
            ELSE matter_phase
          END,
          boss_summary = CASE
            WHEN task_kind = 'matter' AND boss_summary IN ('已停止该事项', '已停止当前回复', '已重启任务，等待执行')
              THEN '伙伴正在推进执行'
            ELSE boss_summary
          END,
          updated_at = ?
      WHERE id = ? AND status = 'queued'`).run(runId, at, id);
    if (started.changes !== 1) throw new Error("这项后台任务已不在队列中。");
    const task = this.findTask(id);
    if (task?.taskKind === "followup" && task.rootTaskId && task.rootTaskId !== task.id) {
      this.db.prepare(`UPDATE background_tasks
        SET matter_phase = CASE
              WHEN matter_phase IN ('cancelled', 'interrupted', 'stopped', 'needs_boss', 'completed', 'planning', 'triaged')
                THEN 'running'
              ELSE matter_phase
            END,
            boss_summary = CASE
              WHEN boss_summary IN ('已停止当前跟进', '已停止当前回复', '已重启跟进任务，等待执行', '已重启任务，等待执行')
                THEN '负责人正在跟进执行'
              ELSE boss_summary
            END,
            updated_at = ?
        WHERE id = ? AND task_kind = 'matter'`).run(at, task.rootTaskId);
    }
  }

  finishRun(runId: string, status: Exclude<RunStatus, "running">, at: number, error?: string) {
    return this.db.prepare(`UPDATE background_tasks SET status = ?, updated_at = ?, finished_at = ?, error = ?
      WHERE run_id = ? AND status = 'running'`).run(status, at, at, error ?? null, runId).changes === 1;
  }

  finishQueued(id: string, status: "stopped" | "failed", at: number, error?: string) {
    const finished = this.db.prepare(`UPDATE background_tasks SET status = ?, updated_at = ?, finished_at = ?, error = ?
      WHERE id = ? AND status = 'queued'`).run(status, at, at, error ?? null, id);
    if (finished.changes !== 1) throw new Error("这项后台任务已不在队列中。");
  }

  forceStopTask(id: string, at: number): boolean {
    const finished = this.db.prepare(`UPDATE background_tasks SET status = 'stopped', updated_at = ?, finished_at = ?, error = NULL
      WHERE id = ? AND status IN ('queued', 'running')`).run(at, at, id);
    return finished.changes === 1;
  }

  hasTaskByRequestId(requestId: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM background_tasks WHERE request_id = ? LIMIT 1").get(requestId);
    return Boolean(row);
  }

  getTaskRequestId(id: string): string | undefined {
    const row = this.db.prepare("SELECT request_id AS requestId FROM background_tasks WHERE id = ?").get(id) as
      | { requestId?: string | null }
      | undefined;
    return typeof row?.requestId === "string" && row.requestId ? row.requestId : undefined;
  }

  retry(id: string, at: number) {
    this.ensureQueueCapacity();
    let targetId = id;
    const direct = this.findTask(id);
    if (direct && direct.taskKind === "matter" && direct.status === "completed") {
      // If the root matter already finished round 1 and a follow-up (or child task) failed/stopped/interrupted, retry that child.
      const retryableChild = this.db.prepare(`SELECT id FROM background_tasks
        WHERE root_task_id = ? AND id != ? AND mode IS NULL
          AND status IN ('stopped', 'failed', 'interrupted')
        ORDER BY CASE WHEN task_kind = 'followup' THEN 0 ELSE 1 END, created_at DESC, rowid DESC
        LIMIT 1`).get(direct.id, direct.id) as { id: string } | undefined;
      if (retryableChild) {
        targetId = retryableChild.id;
      }
    }
    const queued = this.db.prepare(`UPDATE background_tasks
      SET status = 'queued',
          run_id = NULL,
          error = NULL,
          finished_at = NULL,
          matter_phase = CASE WHEN task_kind = 'matter' THEN 'running' ELSE matter_phase END,
          boss_summary = CASE WHEN task_kind = 'matter' THEN '已重启任务，等待执行' ELSE boss_summary END,
          updated_at = ?
      WHERE id = ? AND mode IS NULL AND status IN ('stopped', 'failed', 'interrupted')`).run(at, targetId);
    if (queued.changes !== 1) throw new Error("只能重试已停止、失败或中断的后台任务。");
    this.db.prepare("DELETE FROM schedule_run_results WHERE task_id = ?").run(targetId);
    const retried = this.findTask(targetId);
    if (retried && retried.rootTaskId && retried.rootTaskId !== retried.id && retried.taskKind === "followup") {
      this.db.prepare(`UPDATE background_tasks
        SET matter_phase = 'running',
            boss_summary = '已重启跟进任务，等待执行',
            updated_at = ?
        WHERE id = ? AND task_kind = 'matter'`).run(at, retried.rootTaskId);
    }
    return targetId;
  }

  recentStatuses() {
    return this.db.prepare(`SELECT title, status FROM background_tasks
      WHERE ${HAS_VISIBLE_WORK}
      ORDER BY updated_at DESC, rowid DESC LIMIT 3`).all() as Pick<BackgroundTask, "title" | "status">[];
  }

  taskPage(beforeTaskId?: string, channelId?: string) {
    const channelFilter = channelId ? "AND channel_id = ?" : "";
    const channelParams = channelId ? [channelId] : [];
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE ${HAS_VISIBLE_WORK} ${channelFilter}
        AND (? IS NULL OR (updated_at, rowid) < (SELECT updated_at, rowid FROM background_tasks WHERE id = ?))
      ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...channelParams, beforeTaskId ?? null, beforeTaskId ?? null, PAGE_SIZE + 1) as unknown as TaskRow[];
    const hasEarlierTasks = rows.length > PAGE_SIZE;
    const page = rows.slice(0, PAGE_SIZE).map(taskFromRow);
    const tasks = new Map(page.map((task) => [task.id, task]));
    if (!beforeTaskId) {
      const active = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
        WHERE status IN ('queued', 'running') ${channelFilter} AND ${HAS_VISIBLE_WORK} ORDER BY updated_at DESC, rowid DESC`)
        .all(...channelParams) as unknown as TaskRow[];
      for (const row of active) if (!tasks.has(row.id)) tasks.set(row.id, taskFromRow(row));
    }
    return { tasks: [...tasks.values()], hasEarlierTasks, ...(hasEarlierTasks ? { nextTaskCursor: page.at(-1)!.id } : {}) };
  }

  schedules(channelId?: string, orgId?: string) {
    const conditions: string[] = [];
    const params: string[] = [];
    if (orgId) {
      conditions.push("org_id = ?");
      params.push(orgId);
    }
    if (channelId) {
      conditions.push("channel_id = ?");
      params.push(channelId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT ${scheduleColumns} FROM task_schedules ${where}
      ORDER BY enabled DESC, next_at, rowid DESC`).all(...params) as unknown as ScheduleRow[];
    return rows.map(scheduleFromRow);
  }

  schedule(id: string) {
    const row = this.db.prepare(`SELECT ${scheduleColumns} FROM task_schedules WHERE id = ?`).get(id) as ScheduleRow | undefined;
    if (!row) throw new Error("找不到这项定时任务。");
    return scheduleFromRow(row);
  }

  createSchedule(input: ScheduleInput & { requestId: string; startPaused?: boolean; packRuleId?: string }, at: number) {
    const {
      orgId, requestId, title, text, startsAt, timeZone, cadence,
      channelId = DEFAULT_CHANNEL_ID, workflowMode = "single", requireApprovalOnWrite = true,
    } = input;
    const existing = this.db.prepare(`SELECT ${scheduleColumns} FROM task_schedules WHERE request_id = ?`)
      .get(requestId) as ScheduleRow | undefined;
    if (existing) return scheduleFromRow(existing);
    assertSchedule(input);
    const count = this.db.prepare("SELECT count(*) AS count FROM task_schedules").get();
    if (Number(count?.count ?? 0) >= MAX_SCHEDULES) throw new Error("定时任务已达上限，删除不再需要的任务后可以继续添加。");
    let resolvedOrgId: string | null = orgId ?? null;
    if (!resolvedOrgId && channelId) {
      const ch = this.db.prepare("SELECT org_id AS orgId FROM channels WHERE id = ?").get(channelId) as { orgId: string | null } | undefined;
      if (ch?.orgId) resolvedOrgId = ch.orgId;
    }
    const initialNextAt = cadence === "weekdays" && startsAt > at
      ? (occurrences(input, at).nextAt ?? startsAt)
      : startsAt;
    const playbookId = input.playbookId?.trim() || null;
    const projectId = input.projectId?.trim() || null;
    const toolId = input.toolId?.trim() || null;
    const toolInputJson = input.toolInputJson?.trim() || null;
    const toolGateMode = input.toolGateMode ?? null;
    const notifyConnectorBindingId = input.notifyConnectorBindingId?.trim() || null;
    const notifyExternalChatId = input.notifyExternalChatId?.trim() || null;
    const onlyNotifyOnChange = input.onlyNotifyOnChange === true ? 1 : 0;
    const config = {
      ...scheduleConfig({ ...input }),
      ...(input.startPaused && input.packRuleId ? { packRuleId: input.packRuleId } : {}),
    };
    const ready = !config.setupRequired?.length;
    if (ready) assertScheduleReady(input);
    const enabled = ready && !input.startPaused;
    this.db.prepare(`INSERT INTO task_schedules
      (id, org_id, project_id, request_id, title, text, starts_at, time_zone, cadence, enabled, next_at,
       channel_id, workflow_mode, require_approval_on_write,
       playbook_id, tool_id, tool_input_json, tool_gate_mode, notify_connector_binding_id, notify_external_chat_id, only_notify_on_change,
       schedule_config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`)
      .run(randomUUID(), resolvedOrgId, projectId, requestId, title, text, startsAt, timeZone, cadence, Number(enabled), enabled ? initialNextAt : null,
        channelId, workflowMode, Number(requireApprovalOnWrite),
        playbookId, toolId, toolInputJson, toolGateMode, notifyConnectorBindingId, notifyExternalChatId, onlyNotifyOnChange,
        Object.keys(config).length ? JSON.stringify(config) : null, at, at);
    const row = this.db.prepare(`SELECT ${scheduleColumns} FROM task_schedules WHERE request_id = ?`).get(requestId) as ScheduleRow;
    return scheduleFromRow(row);
  }

  // Versions of the same imported rule can coexist for different projects or inputs.
  assertDistinctSchedule(schedule: TaskSchedule) {
    if (!schedule.packRuleId) return;
    const source = (s: TaskSchedule) => {
      const input = s.toolInputJson || "{}";
      let parsed: unknown;
      try { parsed = JSON.parse(input); } catch { parsed = input; }
      return canonicalJsonStringify([s.projectId ?? "", parsed, s.variableValues ?? {}]);
    };
    const key = source(schedule);
    const active = this.schedules(undefined, schedule.orgId).find(s => s.enabled && s.id !== schedule.id
      && s.orgId === schedule.orgId && s.packRuleId === schedule.packRuleId && source(s) === key);
    if (active) throw new Error("同一套装的「" + active.title + "」正在使用相同数据。请先暂停原规则，或更换项目、数据或变量。");
  }

  setScheduleEnabled(id: string, enabled: boolean, at: number) {
    const schedule = this.schedule(id);
    if (enabled) assertScheduleReady(schedule);
    if (schedule.enabled === enabled) return;
    if (enabled) this.assertDistinctSchedule(schedule);
    let nextAt: number | null = null;
    if (enabled) {
      if (schedule.cadence === "once") {
        const used = this.db.prepare(`SELECT 1 FROM background_tasks
          WHERE request_id = ?`).get(this.occurrenceKey(id, schedule.startsAt));
        if (used) throw new Error("这项定时任务已经触发。可以修改时间后再启用。");
        nextAt = schedule.startsAt;
      } else {
        nextAt = occurrences(schedule, at).nextAt ?? null;
      }
    }
    this.db.prepare(`UPDATE task_schedules SET enabled = ?, next_at = ?, updated_at = ?,
      result_config_revision = result_config_revision + 1 WHERE id = ?`)
      .run(Number(enabled), nextAt, at, id);
  }

  updateSchedule(id: string, input: ScheduleInput, at: number, options?: { replaceConfig: true }) {
    const schedule = this.schedule(id);
    assertSchedule(input);
    const timingChanged = schedule.startsAt !== input.startsAt || schedule.timeZone !== input.timeZone ||
      schedule.cadence !== input.cadence;
    let nextAt = schedule.nextAt;
    if (schedule.enabled && timingChanged) {
      if (input.cadence === "once") {
        nextAt = input.startsAt;
      } else {
        nextAt = occurrences(input, at).nextAt ?? input.startsAt;
      }
    }
    const channelId = input.channelId ?? schedule.channelId ?? DEFAULT_CHANNEL_ID;
    // Ordinary editor patches inherit omitted fields. A historical configuration
    // is complete, including the absence of a tool, variables or destination.
    const fallback: Partial<ScheduleInput> = options?.replaceConfig ? {} : schedule;
    const workflowMode = input.workflowMode ?? schedule.workflowMode ?? "single";
    const requireApprovalOnWrite = input.requireApprovalOnWrite ?? schedule.requireApprovalOnWrite ?? true;
    const playbookId = input.playbookId !== undefined
      ? (input.playbookId?.trim() || null)
      : (fallback.playbookId ?? null);
    const projectId = input.projectId !== undefined
      ? (input.projectId?.trim() || null)
      : (schedule.projectId ?? null);
    const toolId = input.toolId !== undefined
      ? (input.toolId?.trim() || null)
      : (fallback.toolId ?? null);
    const toolInputJson = input.toolInputJson !== undefined
      ? (input.toolInputJson?.trim() || null)
      : (fallback.toolInputJson ?? null);
    const toolGateMode = input.toolGateMode !== undefined
      ? (input.toolGateMode ?? null)
      : (fallback.toolGateMode ?? null);
    const notifyConnectorBindingId = input.notifyConnectorBindingId !== undefined
      ? (input.notifyConnectorBindingId?.trim() || null)
      : (fallback.notifyConnectorBindingId ?? null);
    const notifyExternalChatId = input.notifyExternalChatId !== undefined
      ? (input.notifyExternalChatId?.trim() || null)
      : (fallback.notifyExternalChatId ?? null);
    const onlyNotifyOnChange = input.onlyNotifyOnChange !== undefined
      ? Number(Boolean(input.onlyNotifyOnChange))
      : Number(Boolean(fallback.onlyNotifyOnChange));
    const config = {
      ...scheduleConfig({ ...fallback, ...input }),
      ...(schedule.packRuleId ? { packRuleId: schedule.packRuleId } : {}),
    };
    if (schedule.enabled) this.assertDistinctSchedule({
      ...schedule, ...config, projectId: projectId ?? undefined, toolInputJson: toolInputJson ?? undefined,
    });
    if (!config.setupRequired?.length || schedule.enabled) {
      if (schedule.setupRequired?.includes("tool") && !toolId) throw new Error("请先为导入的规则选择小工具。");
      if (schedule.setupRequired?.includes("input") && !toolInputJson) throw new Error("请先配置小工具输入。");
      assertScheduleReady({ ...config, text: input.text, toolId: toolId ?? undefined });
    }
    const clearBaseline = Number(scheduleResetsBaseline(schedule, {
      ...input, ...config, projectId, toolId: toolId ?? undefined,
      toolInputJson: toolInputJson ?? undefined, toolGateMode: toolGateMode ?? undefined,
      playbookId: playbookId ?? undefined, notifyConnectorBindingId: notifyConnectorBindingId ?? undefined,
      notifyExternalChatId: notifyExternalChatId ?? undefined,
    }));
    this.db.prepare(`UPDATE task_schedules SET title = ?, text = ?, starts_at = ?, time_zone = ?, cadence = ?,
      project_id = ?, channel_id = ?, workflow_mode = ?, require_approval_on_write = ?,
      playbook_id = ?, tool_id = ?, tool_input_json = ?, tool_gate_mode = ?, notify_connector_binding_id = ?, notify_external_chat_id = ?, only_notify_on_change = ?,
      schedule_config_json = ?,
      last_tool_output_hash = CASE WHEN ? THEN NULL ELSE last_tool_output_hash END,
      last_result_hash = CASE WHEN ? THEN NULL ELSE last_result_hash END,
      last_skipped_unchanged_at = CASE WHEN ? THEN NULL ELSE last_skipped_unchanged_at END,
      next_at = ?, updated_at = ?, result_config_revision = result_config_revision + 1 WHERE id = ?`)
      .run(input.title, input.text, input.startsAt, input.timeZone, input.cadence,
        projectId, channelId, workflowMode, Number(requireApprovalOnWrite),
        playbookId, toolId, toolInputJson, toolGateMode, notifyConnectorBindingId, notifyExternalChatId, onlyNotifyOnChange,
        Object.keys(config).length ? JSON.stringify(config) : null,
        clearBaseline, clearBaseline, clearBaseline,
        nextAt ?? null, at, id);
    return this.schedule(id);
  }

  recordScheduleResultFingerprint(id: string, hash: string, skippedUnchanged: boolean, at: number) {
    if (skippedUnchanged) {
      this.db.prepare("UPDATE task_schedules SET last_skipped_unchanged_at = ?, updated_at = ? WHERE id = ?")
        .run(at, at, id);
    } else {
      this.db.prepare("UPDATE task_schedules SET last_result_hash = ?, updated_at = ? WHERE id = ?")
        .run(hash, at, id);
    }
  }

  recordScheduleToolOutputHash(id: string, hash: string, skippedByGate: boolean, at: number) {
    if (skippedByGate) {
      this.db.prepare("UPDATE task_schedules SET last_tool_output_hash = ?, last_skipped_unchanged_at = ?, updated_at = ? WHERE id = ?")
        .run(hash, at, at, id);
    } else {
      this.db.prepare("UPDATE task_schedules SET last_tool_output_hash = ?, updated_at = ? WHERE id = ?")
        .run(hash, at, id);
    }
  }

  listWatchers(orgId?: string, enabledOnly = false): FolderWatcher[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (orgId) {
      clauses.push("(org_id = ? OR org_id IS NULL)");
      params.push(orgId);
    }
    if (enabledOnly) {
      clauses.push("enabled = 1");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT ${watcherColumns} FROM folder_watchers ${where} ORDER BY created_at DESC`)
      .all(...params) as unknown as WatcherRow[];
    return rows.map(watcherFromRow);
  }

  watcher(id: string): FolderWatcher {
    const row = this.db.prepare(`SELECT ${watcherColumns} FROM folder_watchers WHERE id = ?`)
      .get(id) as WatcherRow | undefined;
    if (!row) throw new Error("找不到这项文件夹监听规则。");
    return watcherFromRow(row);
  }

  createWatcher(input: FolderWatcherInput & { startPaused?: boolean }, at: number): FolderWatcher {
    const count = this.db.prepare("SELECT count(*) AS count FROM folder_watchers").get();
    if (Number(count?.count ?? 0) >= 32) throw new Error("文件夹监听规则已达上限（最多 32 条）。");
    const id = `watch:${randomUUID().slice(0, 12)}`;
    const exts = (input.extensions ?? [])
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.startsWith(".") ? s : `.${s}`));
    const runtimeProviderId = input.runtimeProviderId?.trim() || null;
    const runtimeOverrideJson = input.runtimeOverride && typeof input.runtimeOverride === "object" && !Array.isArray(input.runtimeOverride) && Object.keys(input.runtimeOverride).length > 0
      ? JSON.stringify(input.runtimeOverride)
      : null;
    this.db.prepare(`INSERT INTO folder_watchers
      (id, org_id, project_id, title, folder_path, extensions_json, recursive, glob_pattern, prompt_template, playbook_id, tool_id, tool_gate_mode,
       channel_id, notify_connector_binding_id, notify_external_chat_id, runtime_provider_id, runtime_override_json,
       enabled, processed_files_json, trigger_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?, ?)`)
      .run(
        id,
        input.orgId?.trim() || null,
        input.projectId?.trim() || null,
        input.title.trim(),
        input.folderPath.trim(),
        JSON.stringify([...new Set(exts)]),
        input.recursive ? 1 : 0,
        input.globPattern?.trim() || null,
        (input.promptTemplate ?? "").trim(),
        input.playbookId?.trim() || null,
        input.toolId?.trim() || null,
        input.toolGateMode ?? null,
        input.channelId?.trim() || DEFAULT_CHANNEL_ID,
        input.notifyConnectorBindingId?.trim() || null,
        input.notifyExternalChatId?.trim() || null,
        runtimeProviderId,
        runtimeOverrideJson,
        input.startPaused ? 0 : 1,
        at,
        at,
      );
    return this.watcher(id);
  }

  updateWatcher(id: string, input: FolderWatcherInput, at: number, options?: { replaceConfig: true }): FolderWatcher {
    const existing = this.watcher(id);
    // An editor patch inherits omitted fields. A full revision also restores
    // the absence of filters, tools, and external delivery.
    const fallback: Partial<FolderWatcherInput> = options?.replaceConfig ? {} : existing;
    const exts = (input.extensions ?? fallback.extensions ?? [])
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.startsWith(".") ? s : `.${s}`));
    const folderChanged = existing.folderPath.trim() !== input.folderPath.trim();
    const recursive = Boolean(input.recursive ?? fallback.recursive);
    const toolId = input.toolId !== undefined ? (input.toolId?.trim() || null) : (fallback.toolId ?? null);
    const binding = input.notifyConnectorBindingId !== undefined
      ? (input.notifyConnectorBindingId?.trim() || null) : (fallback.notifyConnectorBindingId ?? null);
    const nextRuntimeProviderId = input.runtimeProviderId !== undefined
      ? (input.runtimeProviderId?.trim() || null)
      : (fallback.runtimeProviderId?.trim() || null);
    const nextRuntimeOverrideRaw = input.runtimeOverride !== undefined
      ? input.runtimeOverride
      : fallback.runtimeOverride;
    const nextRuntimeOverrideJson = nextRuntimeOverrideRaw && typeof nextRuntimeOverrideRaw === "object" && !Array.isArray(nextRuntimeOverrideRaw) && Object.keys(nextRuntimeOverrideRaw).length > 0
      ? JSON.stringify(nextRuntimeOverrideRaw)
      : null;
    this.db.prepare(`UPDATE folder_watchers SET
      project_id = ?, title = ?, folder_path = ?, extensions_json = ?, recursive = ?, glob_pattern = ?, prompt_template = ?,
      playbook_id = ?, tool_id = ?, tool_gate_mode = ?, channel_id = ?,
      notify_connector_binding_id = ?, notify_external_chat_id = ?,
      runtime_provider_id = ?, runtime_override_json = ?,
      ${folderChanged ? "processed_files_json = '{}'," : ""}
      updated_at = ?
      WHERE id = ?`)
      .run(
        input.projectId !== undefined ? (input.projectId?.trim() || null) : (existing.projectId ?? null),
        input.title.trim(),
        input.folderPath.trim(),
        JSON.stringify([...new Set(exts)]),
        Number(recursive),
        input.globPattern !== undefined ? (input.globPattern?.trim() || null) : (fallback.globPattern ?? null),
        (input.promptTemplate ?? "").trim(),
        input.playbookId !== undefined ? (input.playbookId?.trim() || null) : (fallback.playbookId ?? null),
        toolId,
        !toolId && existing.toolId ? null : (input.toolGateMode ?? fallback.toolGateMode ?? null),
        input.channelId?.trim() || existing.channelId || DEFAULT_CHANNEL_ID,
        binding,
        !binding ? null : input.notifyExternalChatId !== undefined
          ? (input.notifyExternalChatId?.trim() || null)
          : binding === fallback.notifyConnectorBindingId ? (fallback.notifyExternalChatId ?? null) : null,
        nextRuntimeProviderId,
        nextRuntimeOverrideJson,
        at,
        id,
      );
    return this.watcher(id);
  }

  setWatcherEnabled(id: string, enabled: boolean, at: number): FolderWatcher {
    this.watcher(id);
    this.db.prepare("UPDATE folder_watchers SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(Number(enabled), at, id);
    return this.watcher(id);
  }

  deleteWatcher(id: string) {
    const res = this.db.prepare("DELETE FROM folder_watchers WHERE id = ?").run(id);
    if (res.changes !== 1) throw new Error("找不到这项文件夹监听规则。");
  }

  taskRequestId(taskId: string): string | undefined {
    const row = this.db.prepare("SELECT request_id AS requestId FROM background_tasks WHERE id = ?")
      .get(taskId) as { requestId?: string | null } | undefined;
    return typeof row?.requestId === "string" ? row.requestId : undefined;
  }

  isWatcherFileProcessed(id: string, signature: string): boolean {
    const row = this.db.prepare("SELECT processed_files_json AS json FROM folder_watchers WHERE id = ?")
      .get(id) as { json?: string } | undefined;
    if (!row?.json) return false;
    try {
      const map = JSON.parse(row.json) as Record<string, number>;
      return Boolean(map && Object.prototype.hasOwnProperty.call(map, signature));
    } catch {
      return false;
    }
  }

  markWatcherFileProcessed(id: string, signature: string, fileName: string, countIncrement: boolean, at: number) {
    const row = this.db.prepare("SELECT processed_files_json AS json, trigger_count AS cnt FROM folder_watchers WHERE id = ?")
      .get(id) as { json?: string; cnt?: number } | undefined;
    if (!row) return;
    let map: Record<string, number> = {};
    try {
      const parsed = JSON.parse(row.json ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        map = parsed as Record<string, number>;
      }
    } catch { /* ignore */ }
    map[signature] = at;
    const keys = Object.keys(map);
    if (keys.length > 300) {
      keys.sort((a, b) => (map[a] ?? 0) - (map[b] ?? 0));
      for (const old of keys.slice(0, keys.length - 300)) delete map[old];
    }
    if (countIncrement) {
      this.db.prepare(`UPDATE folder_watchers
        SET processed_files_json = ?, trigger_count = trigger_count + 1, last_triggered_at = ?, last_file_name = ?, updated_at = ?
        WHERE id = ?`)
        .run(JSON.stringify(map), at, fileName.slice(0, 180), at, id);
    } else {
      this.db.prepare("UPDATE folder_watchers SET processed_files_json = ? WHERE id = ?")
        .run(JSON.stringify(map), id);
    }
  }

  // --- GitHub Repository Watchers ---

  private rowToGitHubWatcher(row: Record<string, unknown>): GitHubWatcher {
    let rawEvents: unknown = [];
    try { rawEvents = JSON.parse(String(row.events_json ?? "[]")); } catch { rawEvents = []; }
    const validEvents = Array.isArray(rawEvents)
      ? rawEvents.filter((e): e is GitHubWatchEventType =>
          e === "issues_opened" || e === "issue_comments" || e === "pr_opened" || e === "pr_comments",
        )
      : [];
    let rawLabels: unknown = [];
    try { rawLabels = JSON.parse(String(row.label_filter_json ?? "[]")); } catch { rawLabels = []; }
    const labelFilter = Array.isArray(rawLabels)
      ? rawLabels.filter((s): s is string => typeof s === "string" && Boolean(s.trim())).map((s) => s.trim())
      : [];
    const replyMode: GitHubWatchReplyMode =
      row.reply_mode === "auto_reply" || row.reply_mode === "notify_only" ? row.reply_mode : "require_approval";
    return {
      id: String(row.id),
      ...(row.org_id ? { orgId: String(row.org_id) } : {}),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      title: String(row.title),
      endpointId: String(row.endpoint_id),
      repo: String(row.repo),
      events: validEvents.length ? validEvents : ["issues_opened", "issue_comments"],
      labelFilter,
      ignoreSelf: Boolean(row.ignore_self),
      pollIntervalSec: Math.max(30, Math.min(3600, Number(row.poll_interval_sec ?? 120) || 120)),
      replyMode,
      promptTemplate: String(row.prompt_template ?? ""),
      ...(row.channel_id ? { channelId: String(row.channel_id) } : {}),
      ...(row.notify_connector_binding_id ? { notifyConnectorBindingId: String(row.notify_connector_binding_id) } : {}),
      ...(row.notify_external_chat_id ? { notifyExternalChatId: String(row.notify_external_chat_id) } : {}),
      ...(row.runtime_provider_id ? { runtimeProviderId: String(row.runtime_provider_id) } : {}),
      ...(typeof row.runtime_override_json === "string" && parseJsonObject<Record<string, unknown>>(row.runtime_override_json)
        ? { runtimeOverride: parseJsonObject<Record<string, unknown>>(row.runtime_override_json) }
        : {}),
      enabled: Boolean(row.enabled),
      triggerCount: Number(row.trigger_count ?? 0),
      ...(typeof row.last_triggered_at === "number" ? { lastTriggeredAt: row.last_triggered_at } : {}),
      ...(row.last_event_title ? { lastEventTitle: String(row.last_event_title) } : {}),
      ...(typeof row.last_polled_at === "number" ? { lastPolledAt: row.last_polled_at } : {}),
      ...(row.last_error ? { lastError: String(row.last_error) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listGitHubWatchers(orgId?: string): GitHubWatcher[] {
    const rows = (orgId
      ? this.db.prepare("SELECT * FROM github_watchers WHERE org_id = ? OR org_id IS NULL ORDER BY updated_at DESC").all(orgId)
      : this.db.prepare("SELECT * FROM github_watchers ORDER BY updated_at DESC").all()) as Record<string, unknown>[];
    return rows.map((r) => this.rowToGitHubWatcher(r));
  }

  countGitHubWatchersForEndpoint(endpointId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM github_watchers WHERE endpoint_id = ?").get(endpointId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  githubWatcher(id: string): GitHubWatcher {
    const row = this.db.prepare("SELECT * FROM github_watchers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error("找不到这项 GitHub 仓库监听规则。");
    return this.rowToGitHubWatcher(row);
  }

  createGitHubWatcher(input: GitHubWatcherInput, at: number): GitHubWatcher {
    const id = `ghwatch:${randomUUID().slice(0, 12)}`;
    const events: GitHubWatchEventType[] = input.events?.length
      ? [...new Set(input.events)]
      : ["issues_opened", "issue_comments"];
    const labels = [...new Set((input.labelFilter ?? []).map((s) => s.trim()).filter(Boolean))];
    const pollIntervalSec = Math.max(30, Math.min(3600, Math.round(input.pollIntervalSec ?? 120)));
    const replyMode: GitHubWatchReplyMode =
      input.replyMode === "auto_reply" || input.replyMode === "notify_only" ? input.replyMode : "require_approval";
    const runtimeProviderId = input.runtimeProviderId?.trim() || null;
    const runtimeOverrideJson = input.runtimeOverride && typeof input.runtimeOverride === "object" && !Array.isArray(input.runtimeOverride) && Object.keys(input.runtimeOverride).length > 0
      ? JSON.stringify(input.runtimeOverride)
      : null;
    this.db.prepare(`INSERT INTO github_watchers
      (id, org_id, project_id, title, endpoint_id, repo, events_json, label_filter_json,
       ignore_self, poll_interval_sec, reply_mode, prompt_template, channel_id,
       notify_connector_binding_id, notify_external_chat_id, runtime_provider_id, runtime_override_json,
       enabled, seeded, processed_events_json,
       trigger_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, '{}', 0, ?, ?)`)
      .run(
        id,
        input.orgId?.trim() || null,
        input.projectId?.trim() || null,
        input.title.trim(),
        input.endpointId.trim(),
        input.repo.trim(),
        JSON.stringify(events),
        JSON.stringify(labels),
        input.ignoreSelf ? 1 : 0,
        pollIntervalSec,
        replyMode,
        (input.promptTemplate ?? "").trim(),
        input.channelId?.trim() || DEFAULT_CHANNEL_ID,
        input.notifyConnectorBindingId?.trim() || null,
        input.notifyExternalChatId?.trim() || null,
        runtimeProviderId,
        runtimeOverrideJson,
        at,
        at,
      );
    return this.githubWatcher(id);
  }

  updateGitHubWatcher(id: string, input: GitHubWatcherInput, at: number): GitHubWatcher {
    const existing = this.githubWatcher(id);
    const events: GitHubWatchEventType[] = input.events?.length
      ? [...new Set(input.events)]
      : existing.events;
    const labels = input.labelFilter !== undefined
      ? [...new Set(input.labelFilter.map((s) => s.trim()).filter(Boolean))]
      : existing.labelFilter;
    const pollIntervalSec = input.pollIntervalSec !== undefined
      ? Math.max(30, Math.min(3600, Math.round(input.pollIntervalSec)))
      : existing.pollIntervalSec;
    const replyMode: GitHubWatchReplyMode = input.replyMode !== undefined
      ? (input.replyMode === "auto_reply" || input.replyMode === "notify_only" ? input.replyMode : "require_approval")
      : existing.replyMode;
    const targetChanged = existing.endpointId !== input.endpointId.trim()
      || existing.repo.toLowerCase() !== input.repo.trim().toLowerCase();
    const nextRuntimeProviderId = input.runtimeProviderId !== undefined
      ? (input.runtimeProviderId?.trim() || null)
      : (existing.runtimeProviderId ?? null);
    const nextRuntimeOverrideRaw = input.runtimeOverride !== undefined
      ? input.runtimeOverride
      : existing.runtimeOverride;
    const nextRuntimeOverrideJson = nextRuntimeOverrideRaw && typeof nextRuntimeOverrideRaw === "object" && !Array.isArray(nextRuntimeOverrideRaw) && Object.keys(nextRuntimeOverrideRaw).length > 0
      ? JSON.stringify(nextRuntimeOverrideRaw)
      : null;
    this.db.prepare(`UPDATE github_watchers SET
      project_id = ?, title = ?, endpoint_id = ?, repo = ?, events_json = ?, label_filter_json = ?,
      ignore_self = ?, poll_interval_sec = ?, reply_mode = ?, prompt_template = ?,
      channel_id = ?, notify_connector_binding_id = ?, notify_external_chat_id = ?,
      runtime_provider_id = ?, runtime_override_json = ?,
      ${targetChanged ? "seeded = 0, processed_events_json = '{}'," : ""}
      updated_at = ?
      WHERE id = ?`)
      .run(
        input.projectId !== undefined ? (input.projectId?.trim() || null) : (existing.projectId ?? null),
        input.title.trim(),
        input.endpointId.trim(),
        input.repo.trim(),
        JSON.stringify(events),
        JSON.stringify(labels),
        input.ignoreSelf !== undefined ? (input.ignoreSelf ? 1 : 0) : (existing.ignoreSelf ? 1 : 0),
        pollIntervalSec,
        replyMode,
        input.promptTemplate !== undefined ? input.promptTemplate.trim() : existing.promptTemplate,
        input.channelId?.trim() || existing.channelId || DEFAULT_CHANNEL_ID,
        input.notifyConnectorBindingId !== undefined
          ? (input.notifyConnectorBindingId?.trim() || null)
          : (existing.notifyConnectorBindingId ?? null),
        input.notifyExternalChatId !== undefined
          ? (input.notifyExternalChatId?.trim() || null)
          : (existing.notifyExternalChatId ?? null),
        nextRuntimeProviderId,
        nextRuntimeOverrideJson,
        at,
        id,
      );
    return this.githubWatcher(id);
  }

  setGitHubWatcherEnabled(id: string, enabled: boolean, at: number): GitHubWatcher {
    this.githubWatcher(id);
    this.db.prepare("UPDATE github_watchers SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(Number(enabled), at, id);
    return this.githubWatcher(id);
  }

  deleteGitHubWatcher(id: string) {
    const res = this.db.prepare("DELETE FROM github_watchers WHERE id = ?").run(id);
    if (res.changes !== 1) throw new Error("找不到这项 GitHub 仓库监听规则。");
  }

  isGitHubWatcherSeeded(id: string): boolean {
    const row = this.db.prepare("SELECT seeded FROM github_watchers WHERE id = ?").get(id) as { seeded?: number } | undefined;
    return Boolean(row?.seeded);
  }

  isGitHubWatcherEventProcessed(id: string, signature: string): boolean {
    const row = this.db.prepare("SELECT processed_events_json AS json FROM github_watchers WHERE id = ?")
      .get(id) as { json?: string } | undefined;
    if (!row?.json) return false;
    try {
      const map = JSON.parse(row.json) as Record<string, number>;
      return Boolean(map && Object.prototype.hasOwnProperty.call(map, signature));
    } catch {
      return false;
    }
  }

  markGitHubWatcherEventProcessed(id: string, signature: string, eventTitle: string, countIncrement: boolean, at: number) {
    const row = this.db.prepare("SELECT processed_events_json AS json FROM github_watchers WHERE id = ?")
      .get(id) as { json?: string } | undefined;
    if (!row) return;
    let map: Record<string, number> = {};
    try {
      const parsed = JSON.parse(row.json ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        map = parsed as Record<string, number>;
      }
    } catch { /* ignore */ }
    map[signature] = at;
    const keys = Object.keys(map);
    if (keys.length > 500) {
      keys.sort((a, b) => (map[a] ?? 0) - (map[b] ?? 0));
      for (const old of keys.slice(0, keys.length - 500)) delete map[old];
    }
    if (countIncrement) {
      this.db.prepare(`UPDATE github_watchers
        SET processed_events_json = ?, trigger_count = trigger_count + 1, last_triggered_at = ?, last_event_title = ?, updated_at = ?
        WHERE id = ?`)
        .run(JSON.stringify(map), at, eventTitle.slice(0, 180), at, id);
    } else {
      this.db.prepare("UPDATE github_watchers SET processed_events_json = ? WHERE id = ?")
        .run(JSON.stringify(map), id);
    }
  }

  recordGitHubWatcherPollState(id: string, status: { polledAt: number; error?: string | null }) {
    this.db.prepare(`UPDATE github_watchers
      SET seeded = 1, last_polled_at = ?, last_error = ?
      WHERE id = ?`)
      .run(status.polledAt, status.error ?? null, id);
  }

  scheduleHistory(scheduleId: string, limit = 16): BackgroundTask[] {
    this.schedule(scheduleId);
    const cap = Math.max(1, Math.min(50, Math.round(limit)));
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE schedule_id = ? AND ${HAS_VISIBLE_WORK}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(scheduleId, cap) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  isQuietScheduleRun(taskId: string) {
    return Boolean(this.db.prepare(`${SCHEDULE_TASK_LIST}
      SELECT 1 FROM routine_schedule_runs WHERE id = ? AND quiet = 1`).get(null, null, "[]", taskId));
  }

  listAutomationMatters(filter: {
    orgId?: string;
    projectId?: string;
    ruleKind?: AutomationRuleKind;
    ruleId?: string;
    limit?: number;
    page?: { after?: AutomationTaskCursor };
  } = {}): BackgroundTask[] {
    const conditions = ["task_kind = 'matter'", HAS_VISIBLE_WORK];
    const params: (string | number)[] = [];
    if (filter.orgId) {
      conditions.push("org_id = ?");
      params.push(filter.orgId);
    }
    if (filter.projectId === "__unassigned__") {
      conditions.push("project_id IS NULL");
    } else if (filter.projectId) {
      conditions.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.ruleKind === "schedule") {
      if (filter.ruleId) {
        conditions.push("schedule_id = ?");
        params.push(filter.ruleId);
      } else {
        conditions.push("schedule_id IS NOT NULL");
      }
    } else if (filter.ruleKind === "watcher") {
      const prefix = filter.ruleId ? `watcher:${filter.ruleId}:` : "watcher:";
      conditions.push("substr(request_id, 1, ?) = ?");
      params.push(prefix.length, prefix);
    } else if (filter.ruleKind === "github_watcher") {
      const prefix = filter.ruleId ? `ghwatch:${filter.ruleId}:` : "ghwatch:";
      conditions.push("substr(request_id, 1, ?) = ?");
      params.push(prefix.length, prefix);
    } else if (filter.ruleKind === "signal_flow") {
      const prefix = filter.ruleId ? `sflow:${filter.ruleId}:` : "sflow:";
      conditions.push("substr(request_id, 1, ?) = ?");
      params.push(prefix.length, prefix);
    } else {
      conditions.push("(schedule_id IS NOT NULL OR substr(request_id, 1, 8) = 'watcher:' OR substr(request_id, 1, 8) = 'ghwatch:' OR substr(request_id, 1, 6) = 'sflow:')");
    }
    const runTime = "COALESCE(scheduled_at, created_at)";
    const after = filter.page?.after;
    if (after) {
      conditions.push(`(${runTime}, id) < (?, ?)`);
      params.push(after.runAt, after.taskId);
    }
    const cap = Math.max(1, Math.min(120, Math.round(filter.limit ?? 60)));
    params.push(filter.page ? cap + 1 : cap);
    const rows = this.db.prepare(`SELECT ${taskColumns} FROM background_tasks
      WHERE ${conditions.join(" AND ")}
      ORDER BY ${runTime} DESC, ${filter.page ? "id" : "rowid"} DESC
      LIMIT ?`).all(...params) as unknown as TaskRow[];
    return rows.map(taskFromRow);
  }

  private primaryPartnerIdForOrg(orgId?: string): string | undefined {
    const cleanOrgId = orgId?.trim();
    if (!cleanOrgId) return undefined;
    try {
      const row = this.db.prepare(
        "SELECT id FROM agents WHERE org_id = ? AND archived = 0 ORDER BY created_at ASC, rowid ASC LIMIT 1",
      ).get(cleanOrgId) as { id?: string } | undefined;
      return typeof row?.id === "string" && row.id.trim() ? row.id.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  runScheduleNow(id: string, at: number): BackgroundTask {
    const schedule = this.schedule(id);
    assertScheduleReady(schedule);
    const primaryPartnerId = this.primaryPartnerIdForOrg(schedule.orgId);
    return this.createTask({
      orgId: schedule.orgId,
      ...(schedule.projectId ? { projectId: schedule.projectId } : {}),
      ...(primaryPartnerId ? { assigneeAgentId: primaryPartnerId } : {}),
      ...(schedule.runtimeProviderId ? { runtimeProviderId: schedule.runtimeProviderId } : {}),
      ...(schedule.runtimeModel ? { runtimeModel: schedule.runtimeModel } : {}),
      ...(schedule.reasoningEffort ? { reasoningEffort: schedule.reasoningEffort } : {}),
      ...(schedule.runtimeProviderId || schedule.runtimeModel || schedule.reasoningEffort
        ? { runtimeRoutingMeta: { source: "automation" as const, ruleId: schedule.id, decidedAt: at } }
        : {}),
      requestId: `schedule-manual:${schedule.id}:${at}:${randomUUID().slice(0, 8)}`,
      title: schedule.title,
      text: boundText(scheduleBrief(schedule, at, "〔本次小工具结果〕"), MAX_TEXT_BYTES),
      channelId: schedule.channelId ?? DEFAULT_CHANNEL_ID,
    }, at, { id: schedule.id, at });
  }

  deleteSchedule(id: string) {
    const deleted = this.db.prepare("DELETE FROM task_schedules WHERE id = ?").run(id);
    if (deleted.changes !== 1) throw new Error("找不到这项定时任务。");
  }

  hasDueSchedule(now: number) {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_schedules WHERE enabled = 1 AND next_at <= ? LIMIT 1`).get(now))
      && this.availableQueueSlots() > 0;
  }

  materializeSchedules(now: number) {
    const available = this.availableQueueSlots();
    if (available < 1) return false;
    const due = this.db.prepare(`SELECT ${scheduleColumns} FROM task_schedules
      WHERE enabled = 1 AND next_at <= ? ORDER BY next_at, rowid LIMIT ?`).all(now, available) as unknown as ScheduleRow[];
    for (const row of due) {
      const schedule = scheduleFromRow(row);
      const { dueAt, nextAt } = occurrences(schedule, now);
      if (dueAt !== undefined && dueAt >= row.nextAt!) {
        const primaryPartnerId = this.primaryPartnerIdForOrg(schedule.orgId);
        const task = this.createTask({
          orgId: schedule.orgId,
          ...(schedule.projectId ? { projectId: schedule.projectId } : {}),
          ...(primaryPartnerId ? { assigneeAgentId: primaryPartnerId } : {}),
          ...(schedule.runtimeProviderId ? { runtimeProviderId: schedule.runtimeProviderId } : {}),
          ...(schedule.runtimeModel ? { runtimeModel: schedule.runtimeModel } : {}),
          ...(schedule.reasoningEffort ? { reasoningEffort: schedule.reasoningEffort } : {}),
          ...(schedule.runtimeProviderId || schedule.runtimeModel || schedule.reasoningEffort
            ? { runtimeRoutingMeta: { source: "automation" as const, ruleId: schedule.id, decidedAt: now } }
            : {}),
          requestId: this.occurrenceKey(schedule.id, dueAt), title: schedule.title,
          text: boundText(scheduleBrief(schedule, now, "〔本次小工具结果〕"), MAX_TEXT_BYTES),
          channelId: schedule.channelId ?? DEFAULT_CHANNEL_ID,
        }, now, { id: schedule.id, at: dueAt });
        this.db.prepare(`INSERT INTO schedule_run_results(task_id, schedule_id, rule_revision)
          SELECT ?, id, result_config_revision FROM task_schedules WHERE id = ?
          ON CONFLICT(task_id) DO NOTHING`).run(task.id, schedule.id);
      }
      this.db.prepare("UPDATE task_schedules SET enabled = ?, next_at = ?, updated_at = ? WHERE id = ?")
        .run(Number(nextAt !== undefined), nextAt ?? null, now, schedule.id);
    }
    return due.length > 0;
  }

  private occurrenceKey(scheduleId: string, at: number) {
    return `schedule:${scheduleId}:${at}`;
  }
}
