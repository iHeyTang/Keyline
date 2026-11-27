export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_TEXT_BYTES = 32 * 1024;
export const MAX_ARTIFACT_READ_BYTES = 1024 * 1024;
export const MAX_COMMAND_IMAGE_BYTES = 12 * 1024 * 1024;
export const WEB_SEARCH_TOOL_NAME = "web_search";
export const CONTENT_FILTER_REASON = "provider finish_reason: content_filter";

export type RunStatus = "running" | "completed" | "stopped" | "failed" | "interrupted";
export function hasFilteredReply(status: RunStatus, error?: string | null) {
  return status === "failed" && error?.trim().toLowerCase() === CONTENT_FILTER_REASON;
}
export type RunPhase = "thinking" | "tool" | "answer";
export type ToolStatus = "running" | "completed" | "failed";
export type SideEffect = "read" | "write" | "external";

export interface Artifact {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
}

export interface ExtensionHandoff {
  extensionId: string;
  title: string;
  input: string;
  image?: Artifact;
}

export interface ConversationMessage {
  id: string;
  runId: string;
  role: "user" | "assistant";
  text: string;
  attachments: Artifact[];
  createdAt: number;
  replyTo?: MessageReference;
}

export interface MessageReference {
  id: string;
  role: ConversationMessage["role"];
  excerpt: string;
}

export interface ToolExecution {
  id: string;
  name: string;
  label?: string;
  status: ToolStatus;
  error?: string;
  input?: string;
  output?: string;
  outputDeferred?: true;
  startedAt?: number;
  finishedAt?: number;
  order?: number;
}

export interface ThinkingStep {
  id: number;
  startedAt: number;
  finishedAt?: number;
  detail?: string;
  order: number;
}

export interface Run {
  id: string;
  filteredReplyId?: string;
  status: RunStatus;
  error?: string;
  phase?: RunPhase;
  draftText?: string;
  createdAt: number;
  updatedAt: number;
  restartAfter?: number;
  backgroundTaskId?: string;
  taskId?: string;
  topicId?: string;
  thinking?: ThinkingStep[];
  tools: ToolExecution[];
  artifacts: Artifact[];
  extensions?: ExtensionHandoff[];
}

export interface Memory {
  scope: string;
  key: string;
  value: string;
  source: string;
  updatedAt: number;
}

export const MEMORY_KINDS = ["preference", "rule", "constraint", "fact", "goal", "situation"] as const;
export type MemoryKind = typeof MEMORY_KINDS[number];
export const MEMORY_TEMPORALITIES = ["ongoing", "recent", "unspecified"] as const;
export type MemoryTemporality = typeof MEMORY_TEMPORALITIES[number];

interface MemoryAttributes {
  kind: MemoryKind;
  temporality: MemoryTemporality;
  timeExpression: string | null;
  reportedAt: number;
  messageId: string | null;
  validUntil: number | null;
}

export interface MemoryGraphNode extends MemoryAttributes {
  id: string;
  scope: string;
  key: string;
  title: string;
  version: number;
  active: boolean;
}

export interface MemoryGraphLink {
  source: string;
  target: string;
  sourceVersion: number;
  targetVersion: number;
  kind: "caused_by" | "depends_on";
}

export interface MemoryGraph {
  nodes: MemoryGraphNode[];
  links: MemoryGraphLink[];
}

export interface MemoryGraphVersion extends Memory, MemoryAttributes {
  version: number;
  validFrom: number | null;
  corrected: number;
  quote: string | null;
}

export interface Snapshot {
  messages: ConversationMessage[];
  runs: Run[];
  memory: Memory[];
  hasEarlier: boolean;
  tasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  hasEarlierTasks?: boolean;
  nextTaskCursor?: string;
  activeTopicRun?: Run;
  latestTopicReply?: { runId: string; taskId: string };
  anchorTopicId?: string;
}

export interface BackgroundTask {
  id: string;
  title: string;
  text: string;
  status: RunStatus | "queued";
  createdAt: number;
  updatedAt: number;
  runId?: string;
  sourceRunId?: string;
  sourceMessageId?: string;
  mode?: "foreground";
  discussionOnly?: true;
  topicId?: string;
  topicReplyCount?: number;
  scheduleId?: string;
  scheduledAt?: number;
  finishedAt?: number;
  error?: string;
  result?: { text: string; artifacts: Artifact[]; extensions?: ExtensionHandoff[] };
  previousAttempts?: {
    runId: string;
    finishedAt: number;
    status: Exclude<RunStatus, "running">;
    error?: string;
    result?: BackgroundTask["result"];
  }[];
}

export interface BackgroundTaskDetail {
  task: BackgroundTask;
  run?: Run;
  messages: ConversationMessage[];
  relatedMessages?: ConversationMessage[];
  discussion?: {
    anchor?: ConversationMessage;
    runs: Run[];
    messages: ConversationMessage[];
    tasks?: BackgroundTask[];
  };
}

export type TaskScheduleCadence = "once" | "daily" | "weekly";

export interface TaskScheduleInput {
  title: string;
  text: string;
  startsAt: number;
  timeZone: string;
  cadence: TaskScheduleCadence;
}

export interface TaskSchedule extends TaskScheduleInput {
  id: string;
  enabled: boolean;
  nextAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  sideEffect: SideEffect;
  attachmentArguments?: string[];
}

export interface Connection {
  provider: "openai" | "anthropic" | "google" | "deepseek" | "compatible";
  model: string;
  apiKey: string | null;
  baseUrl?: string;
  primaryLanguage?: string;
  deepseekWebSearch?: boolean;
}

export interface Send {
  requestId: string;
  text: string;
  attachments?: (string | { name: string; mimeType: string; base64: string })[];
  connection: Connection;
  replyTo?: string;
  taskId?: string;
  topicAnchorId?: string;
}

export interface SendReceipt {
  runId: string;
  topicId?: string;
}

export interface HostToolResult {
  output: unknown;
  artifacts?: ({ name: string; mimeType: string } & ({ text: string } | { base64: string }))[];
}

export interface Checkpoint {
  range: { start: string; end: string };
  constraints: string[];
  exactValues: string[];
  completed: string[];
  unresolved: string[];
  refs: string[];
}

export function boundText(text: string, bytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.byteLength <= bytes) return text;
  return encoded.subarray(0, Math.max(0, bytes - 3)).toString("utf8").replace(/\uFFFD$/, "") + "…";
}

export function errorMessage(error: unknown, secret?: string): string {
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "操作失败。";
  if (secret) message = message.replaceAll(secret, "[已隐藏]");
  return boundText(message.replace(/\b(Bearer\s+)[^\s"'，。]+/gi, "$1[已隐藏]"), 1_200);
}
