/** Host-local work signals. Evidence and sample text are never provided to extensions. */
export type ProactiveKind = "partner" | "calculator" | "tool" | "shortcut" | "skill" | "schedule" | "watcher";

export interface ProactiveSample {
  id: string;
  text: string;
  at: number;
  result?: string;
  taskId?: string;
  channelId?: string;
  conversationId?: string;
  agentId?: string;
  projectId?: string;
  toolId?: string;
  names?: string[];
  correction?: boolean;
}

export interface ProactiveHint {
  kind: ProactiveKind;
  title: string;
  brief: string;
  reason?: string;
  cadence?: string;
  time?: string;
  slug?: string;
}

export interface ProactiveResource {
  id: string;
  slug?: string;
  title: string;
  description?: string;
  kind: ProactiveKind;
  projectId?: string;
  toolId?: string;
  input?: string;
  enabled?: boolean;
}

export interface ProactiveInput {
  current: ProactiveSample;
  history: ProactiveSample[];
  resources: ProactiveResource[];
  hint?: ProactiveHint;
  locale?: string;
  now?: number;
}

export interface ProactiveSuggestion {
  /** Stable across equivalent tasks. Keep titles, filenames and text out of this key. */
  key: string;
  kind: ProactiveKind;
  title: string;
  reason: string;
  brief: string;
  /** IDs only, including the current sample. */
  evidence: string[];
  time?: string;
  cadence?: "daily" | "weekly" | "monthly" | "weekdays";
  /** Local weekday, 0 = Sunday. */
  weekday?: number;
  slug?: string;
  toolId?: string;
  agentId?: string;
  /** Calculator price, cost, shipping, rate (5 = 5%), refund, ads. */
  variables?: Record<string, number>;
  existingId?: string;
  source?: string;
  confidence?: number;
}
