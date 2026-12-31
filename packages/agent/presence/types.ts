export type PresenceLevel = "quiet" | "balanced" | "active";

export type PresenceMood = "calm" | "warm" | "focused" | "playful" | "gentle";

export type PresenceAmbientScene = "idle" | "thinking" | "responding" | "happy" | "sleepy" | "focused";

export type PresenceInflectionKind =
  | "first_active_today"
  | "long_focus_stretch"
  | "late_work_hours"
  | "heavy_task_finished"
  | "return_after_break";

export interface PresenceQuickReply {
  id: string;
  label: string;
  action: "reply" | "snooze" | "dismiss";
  snoozeMinutes?: number;
}

export interface PresenceCue {
  id: string;
  agentId: string;
  channelId: string;
  createdAt: number;
  expiresAt: number;
  mood: PresenceMood;
  text: string;
  quickReplies: PresenceQuickReply[];
  contextBrief: string;
  signalKind: PresenceInflectionKind;
}

export interface PresenceAmbientStatus {
  scene: PresenceAmbientScene;
  label: string;
  mood: PresenceMood;
  updatedAt: number;
}

export interface PresenceSettings {
  level: PresenceLevel;
  learnSchedule: boolean;
  snoozedUntil: number | null;
}

export interface PresenceStateSnapshot {
  settings: PresenceSettings;
  ambient: PresenceAmbientStatus;
  activeCue: PresenceCue | null;
  engagementScore: number;
  cuesToday: number;
  dailyBudget: number;
}

export interface RhythmSnapshot {
  now: number;
  localDateKey: string;
  hourOfDay: number;
  minuteOfDay: number;
  dayOfWeek: number;
  isFirstActiveToday: boolean;
  continuousActiveMinutes: number;
  idleSeconds: number;
  returnedAfterBreakMinutes: number | null;
  isFullscreenOrMeeting: boolean;
  isWindowFocused: boolean;
  activeRunningTasks: number;
  pendingAttentionCount: number;
  justCompletedHeavyTaskTitle?: string;
  justCompletedHeavyTaskDurationMin?: number;
  lastChatTurnMinutesAgo: number | null;
  typicalStartMinute: number | null;
  typicalEndMinute: number | null;
  observedDays: number;
}

export interface PresencePersistedState {
  version: 1;
  settings: PresenceSettings;
  engagementScore: number;
  lastCueAt: number | null;
  cuesTodayDate: string | null;
  cuesTodayCount: number;
  lastSignalAtByKind: Partial<Record<PresenceInflectionKind, number>>;
  todayDateKey: string | null;
  todayFirstActiveAt: number | null;
  todayLastActiveAt: number | null;
  typicalStartMinute: number | null;
  typicalEndMinute: number | null;
  observedDays: number;
}

export interface PresenceRespondInput {
  cueId: string;
  action: "reply" | "snooze" | "dismiss";
  replyLabel?: string;
  userText?: string;
  snoozeMinutes?: number;
}

export interface PresenceActivityInput {
  isWindowFocused?: boolean;
  idleSeconds?: number;
  isFullscreenOrMeeting?: boolean;
  now?: number;
}

export interface PresenceGeneratedCuePayload {
  skip?: boolean;
  mood?: PresenceMood;
  text?: string;
  quickReplies?: Array<{
    label: string;
    action: "reply" | "snooze" | "dismiss";
    snoozeMinutes?: number;
  }>;
}
