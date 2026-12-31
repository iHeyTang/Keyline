import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_ENGAGEMENT_SCORE,
  adjustEngagementScore,
  clampEngagementScore,
  computeAmbientStatus,
  computeEffectiveDailyBudget,
  evaluatePresenceGate,
} from "./gatekeeper.ts";
import type {
  PresenceActivityInput,
  PresenceCue,
  PresenceGeneratedCuePayload,
  PresenceInflectionKind,
  PresenceLevel,
  PresenceMood,
  PresencePersistedState,
  PresenceQuickReply,
  PresenceRespondInput,
  PresenceSettings,
  PresenceStateSnapshot,
  RhythmSnapshot,
} from "./types.ts";

const DEFAULT_CUE_TTL_MS = 15 * 60_000;
const TICK_INTERVAL_MS = 60_000;
const BREAK_RESET_IDLE_SECONDS = 5 * 60;
const HEAVY_TASK_MIN_MS = 3 * 60_000;
const HEAVY_TASK_MEMORY_MS = 15 * 60_000;

const VALID_LEVELS = new Set<PresenceLevel>(["quiet", "balanced", "active"]);
const VALID_MOODS = new Set<PresenceMood>(["calm", "warm", "focused", "playful", "gentle"]);

export interface PresencePartnerInfo {
  agentId: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  channelId: string;
}

export interface PresenceEngineDeps {
  dataDir: string;
  getPrimaryPartner: () => PresencePartnerInfo | null;
  getWorkPulse: () => {
    activeRunningTasks: number;
    pendingAttentionCount: number;
    recentHighlights?: string[];
  };
  completeCueJson?: (
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal,
    agentId: string,
  ) => Promise<string | null>;
  onStateChanged?: (snapshot: PresenceStateSnapshot) => void;
  now?: () => number;
  disableTimer?: boolean;
}

function localDateKeyOf(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function createDefaultPersistedState(): PresencePersistedState {
  return {
    version: 1,
    settings: {
      level: "balanced",
      learnSchedule: true,
      snoozedUntil: null,
    },
    engagementScore: DEFAULT_ENGAGEMENT_SCORE,
    lastCueAt: null,
    cuesTodayDate: null,
    cuesTodayCount: 0,
    lastSignalAtByKind: {},
    todayDateKey: null,
    todayFirstActiveAt: null,
    todayLastActiveAt: null,
    typicalStartMinute: null,
    typicalEndMinute: null,
    observedDays: 0,
  };
}

function readPersistedState(filePath: string): PresencePersistedState {
  const fallback = createDefaultPersistedState();
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PresencePersistedState>;
    const level = raw.settings?.level && VALID_LEVELS.has(raw.settings.level)
      ? raw.settings.level
      : fallback.settings.level;
    return {
      ...fallback,
      ...raw,
      version: 1,
      settings: {
        level,
        learnSchedule: raw.settings?.learnSchedule ?? true,
        snoozedUntil: typeof raw.settings?.snoozedUntil === "number" ? raw.settings.snoozedUntil : null,
      },
      engagementScore: clampEngagementScore(
        typeof raw.engagementScore === "number" ? raw.engagementScore : DEFAULT_ENGAGEMENT_SCORE,
      ),
      lastSignalAtByKind:
        raw.lastSignalAtByKind && typeof raw.lastSignalAtByKind === "object"
          ? { ...raw.lastSignalAtByKind }
          : {},
    };
  } catch {
    return fallback;
  }
}

function writePersistedState(filePath: string, state: PresencePersistedState): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    // Non-fatal: local presence state persistence failure must never crash the runtime.
  }
}

function parseJsonObjectFromText(raw: string): PresenceGeneratedCuePayload | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as PresenceGeneratedCuePayload;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeQuickReplies(
  raw: PresenceGeneratedCuePayload["quickReplies"],
): PresenceQuickReply[] {
  const items: PresenceQuickReply[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry.label !== "string") continue;
      const label = entry.label.trim().slice(0, 10);
      if (!label) continue;
      const action =
        entry.action === "snooze" || entry.action === "dismiss" ? entry.action : "reply";
      items.push({
        id: randomUUID(),
        label,
        action,
        snoozeMinutes: action === "snooze"
          ? Math.max(15, Math.min(240, Number(entry.snoozeMinutes) || 90))
          : undefined,
      });
      if (items.length >= 2) break;
    }
  }
  if (items.length === 0) {
    items.push(
      { id: randomUUID(), label: "聊两句", action: "reply" },
      { id: randomUUID(), label: "先忙会儿", action: "snooze", snoozeMinutes: 90 },
    );
  }
  return items;
}

export class PresenceEngine {
  private readonly filePath: string;
  private readonly deps: PresenceEngineDeps;
  private readonly nowFn: () => number;
  private state: PresencePersistedState;
  private activeCue: PresenceCue | null = null;
  private continuousActiveStartAt: number | null = null;
  private lastObservedActivityAt: number | null = null;
  private lastIdleSeconds = 0;
  private isWindowFocused = true;
  private isFullscreenOrMeeting = false;
  private returnedAfterBreakMinutes: number | null = null;
  private lastChatTurnAt: number | null = null;
  private recentHeavyTask: { title: string; durationMin: number; completedAt: number } | null = null;
  private evaluating = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(deps: PresenceEngineDeps) {
    this.deps = deps;
    this.nowFn = deps.now ?? (() => Date.now());
    this.filePath = join(deps.dataDir, "presence-state.json");
    this.state = readPersistedState(this.filePath);

    if (!deps.disableTimer) {
      this.timer = setInterval(() => {
        void this.tick();
      }, TICK_INTERVAL_MS);
      if (typeof this.timer.unref === "function") {
        this.timer.unref();
      }
    }
  }

  private rollDayIfNeeded(now: number): void {
    const todayKey = localDateKeyOf(now);
    if (this.state.todayDateKey && this.state.todayDateKey !== todayKey) {
      // Fold yesterday's first/last active timestamps into the local rolling schedule baseline.
      if (
        this.state.settings.learnSchedule
        && this.state.todayFirstActiveAt
        && this.state.todayLastActiveAt
      ) {
        const startDate = new Date(this.state.todayFirstActiveAt);
        const endDate = new Date(this.state.todayLastActiveAt);
        const startMin = startDate.getHours() * 60 + startDate.getMinutes();
        const endMin = endDate.getHours() * 60 + endDate.getMinutes();
        const alpha = 0.25;
        this.state.typicalStartMinute = this.state.typicalStartMinute === null
          ? startMin
          : Math.round(this.state.typicalStartMinute * (1 - alpha) + startMin * alpha);
        this.state.typicalEndMinute = this.state.typicalEndMinute === null
          ? endMin
          : Math.round(this.state.typicalEndMinute * (1 - alpha) + endMin * alpha);
        this.state.observedDays = Math.min(365, this.state.observedDays + 1);
      }
      this.state.todayDateKey = todayKey;
      this.state.todayFirstActiveAt = null;
      this.state.todayLastActiveAt = null;
    } else if (!this.state.todayDateKey) {
      this.state.todayDateKey = todayKey;
    }

    if (this.state.cuesTodayDate !== todayKey) {
      this.state.cuesTodayDate = todayKey;
      this.state.cuesTodayCount = 0;
    }
  }

  private expireActiveCueIfNeeded(now: number): boolean {
    if (!this.activeCue || now < this.activeCue.expiresAt) return false;
    this.activeCue = null;
    this.state.engagementScore = adjustEngagementScore(this.state.engagementScore, "ignored");
    this.persist();
    return true;
  }

  private buildRhythmSnapshot(now: number): RhythmSnapshot {
    this.rollDayIfNeeded(now);
    const d = new Date(now);
    const work = this.deps.getWorkPulse();

    if (this.recentHeavyTask && now - this.recentHeavyTask.completedAt > HEAVY_TASK_MEMORY_MS) {
      this.recentHeavyTask = null;
    }

    const continuousActiveMinutes =
      this.continuousActiveStartAt !== null && this.lastIdleSeconds < BREAK_RESET_IDLE_SECONDS
        ? Math.max(0, Math.floor((now - this.continuousActiveStartAt) / 60_000))
        : 0;

    const isFirstActiveToday =
      this.state.todayFirstActiveAt !== null
      && now - this.state.todayFirstActiveAt <= 10 * 60_000;

    return {
      now,
      localDateKey: localDateKeyOf(now),
      hourOfDay: d.getHours(),
      minuteOfDay: d.getHours() * 60 + d.getMinutes(),
      dayOfWeek: d.getDay(),
      isFirstActiveToday,
      continuousActiveMinutes,
      idleSeconds: this.lastIdleSeconds,
      returnedAfterBreakMinutes: this.returnedAfterBreakMinutes,
      isFullscreenOrMeeting: this.isFullscreenOrMeeting,
      isWindowFocused: this.isWindowFocused,
      activeRunningTasks: work.activeRunningTasks,
      pendingAttentionCount: work.pendingAttentionCount,
      justCompletedHeavyTaskTitle: this.recentHeavyTask?.title,
      justCompletedHeavyTaskDurationMin: this.recentHeavyTask?.durationMin,
      lastChatTurnMinutesAgo:
        this.lastChatTurnAt !== null ? Math.floor((now - this.lastChatTurnAt) / 60_000) : null,
      typicalStartMinute: this.state.typicalStartMinute,
      typicalEndMinute: this.state.typicalEndMinute,
      observedDays: this.state.observedDays,
    };
  }

  getSnapshot(): PresenceStateSnapshot {
    const now = this.nowFn();
    const expired = this.expireActiveCueIfNeeded(now);
    const rhythm = this.buildRhythmSnapshot(now);
    const dailyBudget = computeEffectiveDailyBudget(
      this.state.settings.level,
      this.state.engagementScore,
    );
    const cuesToday = this.state.cuesTodayDate === rhythm.localDateKey
      ? this.state.cuesTodayCount
      : 0;
    const snap: PresenceStateSnapshot = {
      settings: { ...this.state.settings },
      ambient: computeAmbientStatus(rhythm),
      activeCue: this.activeCue ? { ...this.activeCue } : null,
      engagementScore: this.state.engagementScore,
      cuesToday,
      dailyBudget,
    };
    if (expired) {
      this.deps.onStateChanged?.(snap);
    }
    return snap;
  }

  reportActivity(input: PresenceActivityInput): PresenceStateSnapshot {
    const now = input.now ?? this.nowFn();
    this.rollDayIfNeeded(now);

    if (typeof input.isWindowFocused === "boolean") {
      this.isWindowFocused = input.isWindowFocused;
    }
    if (typeof input.isFullscreenOrMeeting === "boolean") {
      this.isFullscreenOrMeeting = input.isFullscreenOrMeeting;
    }
    if (typeof input.idleSeconds === "number" && Number.isFinite(input.idleSeconds)) {
      this.lastIdleSeconds = Math.max(0, Math.floor(input.idleSeconds));
    }

    const isActivelyUsing = this.lastIdleSeconds < BREAK_RESET_IDLE_SECONDS;
    if (isActivelyUsing) {
      if (this.state.todayFirstActiveAt === null) {
        this.state.todayFirstActiveAt = now;
      }
      if (
        this.lastObservedActivityAt !== null
        && now - this.lastObservedActivityAt >= 45 * 60_000
      ) {
        this.returnedAfterBreakMinutes = Math.floor((now - this.lastObservedActivityAt) / 60_000);
        this.continuousActiveStartAt = now;
      } else if (this.continuousActiveStartAt === null) {
        this.continuousActiveStartAt = now;
        this.returnedAfterBreakMinutes = null;
      }
      this.lastObservedActivityAt = now;
      this.state.todayLastActiveAt = now;
      this.persist();
    } else {
      this.continuousActiveStartAt = null;
    }

    return this.getSnapshot();
  }

  onChatTurn(now = this.nowFn()): void {
    this.lastChatTurnAt = now;
    this.reportActivity({ now, idleSeconds: 0 });
  }

  onTaskCompleted(input: { title: string; durationMs: number; now?: number }): void {
    const now = input.now ?? this.nowFn();
    if (input.durationMs >= HEAVY_TASK_MIN_MS && input.title.trim()) {
      this.recentHeavyTask = {
        title: input.title.trim().slice(0, 80),
        durationMin: Math.max(3, Math.round(input.durationMs / 60_000)),
        completedAt: now,
      };
    }
  }

  updateSettings(
    patch: Partial<PresenceSettings> & { resetSchedule?: boolean; snoozeMinutes?: number },
  ): PresenceStateSnapshot {
    const now = this.nowFn();
    if (patch.level && VALID_LEVELS.has(patch.level)) {
      this.state.settings.level = patch.level;
      if (patch.level === "quiet" && this.activeCue) {
        this.activeCue = null;
      }
    }
    if (typeof patch.learnSchedule === "boolean") {
      this.state.settings.learnSchedule = patch.learnSchedule;
    }
    if (typeof patch.snoozeMinutes === "number" && patch.snoozeMinutes > 0) {
      this.state.settings.snoozedUntil = now + Math.round(patch.snoozeMinutes * 60_000);
      this.activeCue = null;
    } else if (patch.snoozedUntil !== undefined) {
      this.state.settings.snoozedUntil = patch.snoozedUntil;
      if (patch.snoozedUntil && patch.snoozedUntil > now) {
        this.activeCue = null;
      }
    }
    if (patch.resetSchedule) {
      this.state.typicalStartMinute = null;
      this.state.typicalEndMinute = null;
      this.state.observedDays = 0;
    }
    this.persist();
    const snap = this.getSnapshot();
    this.deps.onStateChanged?.(snap);
    return snap;
  }

  respond(input: PresenceRespondInput): {
    materializedCue: PresenceCue | null;
    replyText: string | null;
    state: PresenceStateSnapshot;
  } {
    const now = this.nowFn();
    const cue = this.activeCue && this.activeCue.id === input.cueId ? this.activeCue : null;
    if (!cue) {
      return { materializedCue: null, replyText: null, state: this.getSnapshot() };
    }

    this.activeCue = null;

    if (input.action === "snooze") {
      const minutes = Math.max(15, Math.min(480, Number(input.snoozeMinutes) || 120));
      this.state.settings.snoozedUntil = now + minutes * 60_000;
      this.state.engagementScore = adjustEngagementScore(this.state.engagementScore, "snooze");
      this.persist();
      const state = this.getSnapshot();
      this.deps.onStateChanged?.(state);
      return { materializedCue: null, replyText: null, state };
    }

    if (input.action === "dismiss") {
      this.state.engagementScore = adjustEngagementScore(this.state.engagementScore, "dismiss");
      this.persist();
      const state = this.getSnapshot();
      this.deps.onStateChanged?.(state);
      return { materializedCue: null, replyText: null, state };
    }

    // L1 -> L2 materialization path
    this.state.engagementScore = adjustEngagementScore(this.state.engagementScore, "reply");
    this.lastChatTurnAt = now;
    this.persist();
    const replyText = (input.userText?.trim() || input.replyLabel?.trim() || "").slice(0, 4000) || null;
    const state = this.getSnapshot();
    this.deps.onStateChanged?.(state);
    return {
      materializedCue: cue,
      replyText,
      state,
    };
  }

  async tick(): Promise<PresenceCue | null> {
    if (this.closed) return null;
    const now = this.nowFn();
    const expired = this.expireActiveCueIfNeeded(now);
    if (expired) {
      this.deps.onStateChanged?.(this.getSnapshot());
    }
    return this.evaluateNow();
  }

  async triggerPreview(options?: { now?: number }): Promise<{
    ok: boolean;
    cue: PresenceCue | null;
    reason?: string;
    state: PresenceStateSnapshot;
  }> {
    if (this.closed) {
      return { ok: false, cue: null, reason: "运行态已关闭。", state: this.getSnapshot() };
    }
    if (this.evaluating) {
      return { ok: false, cue: null, reason: "正在生成中，请稍候。", state: this.getSnapshot() };
    }
    const partner = this.deps.getPrimaryPartner();
    if (!partner) {
      return { ok: false, cue: null, reason: "当前工作区尚未配置专属伙伴。", state: this.getSnapshot() };
    }
    if (!this.deps.completeCueJson) {
      return { ok: false, cue: null, reason: "当前未检测到可用模型，请先启用任意引擎。", state: this.getSnapshot() };
    }

    const now = options?.now ?? this.nowFn();
    const rhythm = this.buildRhythmSnapshot(now);
    const previewSignal: PresenceInflectionKind =
      rhythm.continuousActiveMinutes >= 60 ? "long_focus_stretch"
      : rhythm.hourOfDay >= 19 ? "late_work_hours"
      : rhythm.hourOfDay < 11 ? "first_active_today"
      : "return_after_break";

    this.evaluating = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const work = this.deps.getWorkPulse();
      const systemPrompt = [
        `你是用户在办公软件 Keyline 里的专属工作搭子「${partner.name}」。`,
        partner.description ? `简介：${partner.description}` : "",
        partner.systemPrompt ? `性格与习惯补充：${partner.systemPrompt.slice(0, 300)}` : "",
        "用户正在设置页点击「试着搭句话」体验你作为工作搭子的主动开口效果。请结合当前时段与工作节奏，自然轻声搭一句话（不要返回 skip: true）。",
        "风格要求：像坐在工位旁边的靠谱同事，克制、自然、有人味、不端着、不说教、不带感叹号轰炸。",
        "输出严格 JSON（不要附加解释）：",
        '{"skip":false,"mood":"warm|calm|focused|playful|gentle","text":"不超过24字的口语短句","quickReplies":[{"label":"2-5字回应","action":"reply"},{"label":"先忙会儿","action":"snooze","snoozeMinutes":90}]}',
      ].filter(Boolean).join("\n");

      const userPrompt = JSON.stringify({
        mode: "preview",
        signalKind: previewSignal,
        localTime: new Date(now).toTimeString().slice(0, 5),
        continuousActiveMinutes: rhythm.continuousActiveMinutes,
        ambientLabel: computeAmbientStatus(rhythm).label,
        recentHighlights: (work.recentHighlights ?? []).slice(0, 2),
      });

      const raw = await this.deps.completeCueJson(
        systemPrompt,
        userPrompt,
        controller.signal,
        partner.agentId,
      );
      const parsed = raw ? parseJsonObjectFromText(raw) : null;
      const text = typeof parsed?.text === "string" ? parsed.text.trim().slice(0, 48) : "";
      if (!text) {
        return {
          ok: false,
          cue: null,
          reason: "未能生成有效搭话，请确认当前模型引擎已就绪后重试。",
          state: this.getSnapshot(),
        };
      }

      const mood: PresenceMood = parsed?.mood && VALID_MOODS.has(parsed.mood) ? parsed.mood : "warm";
      const cue: PresenceCue = {
        id: randomUUID(),
        agentId: partner.agentId,
        channelId: partner.channelId,
        createdAt: now,
        expiresAt: now + DEFAULT_CUE_TTL_MS,
        mood,
        text,
        quickReplies: normalizeQuickReplies(parsed?.quickReplies),
        contextBrief: `preview=true, signal=${previewSignal}, activeMin=${rhythm.continuousActiveMinutes}`,
        signalKind: previewSignal,
      };
      this.activeCue = cue;
      const snap = this.getSnapshot();
      this.deps.onStateChanged?.(snap);
      return { ok: true, cue, state: snap };
    } catch {
      return {
        ok: false,
        cue: null,
        reason: "生成搭话超时或失败，请检查模型引擎状态。",
        state: this.getSnapshot(),
      };
    } finally {
      clearTimeout(timeout);
      this.evaluating = false;
    }
  }

  async evaluateNow(options?: {
    forceSignal?: PresenceInflectionKind;
    now?: number;
  }): Promise<PresenceCue | null> {
    if (this.closed || this.evaluating) return null;
    const partner = this.deps.getPrimaryPartner();
    if (!partner || !this.deps.completeCueJson) return null;

    const now = options?.now ?? this.nowFn();
    this.expireActiveCueIfNeeded(now);
    const rhythm = this.buildRhythmSnapshot(now);
    const decision = evaluatePresenceGate(rhythm, this.state, {
      hasActiveCue: Boolean(this.activeCue),
      forceSignal: options?.forceSignal,
    });
    if (!decision.allow || !decision.signalKind) {
      return null;
    }

    this.evaluating = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const work = this.deps.getWorkPulse();
      const systemPrompt = [
        `你是用户在办公软件 Keyline 里的专属工作搭子「${partner.name}」。`,
        partner.description ? `简介：${partner.description}` : "",
        partner.systemPrompt ? `性格与习惯补充：${partner.systemPrompt.slice(0, 300)}` : "",
        "现在系统捕捉到用户的一个自然工作节律节点。你可以选择轻声搭一句话，也可以判断此刻没必要打扰（返回 skip: true）。",
        "风格要求：像坐在工位旁边的靠谱同事，克制、自然、有人味、不端着、不说教、不带感叹号轰炸。",
        "输出严格 JSON（不要附加解释）：",
        '{"skip":false,"mood":"warm|calm|focused|playful|gentle","text":"不超过24字的口语短句","quickReplies":[{"label":"2-5字回应","action":"reply"},{"label":"先忙会儿","action":"snooze","snoozeMinutes":90}]}',
      ].filter(Boolean).join("\n");

      const userPrompt = JSON.stringify({
        signalKind: decision.signalKind,
        localTime: new Date(now).toTimeString().slice(0, 5),
        continuousActiveMinutes: rhythm.continuousActiveMinutes,
        isFirstActiveToday: rhythm.isFirstActiveToday,
        returnedAfterBreakMinutes: rhythm.returnedAfterBreakMinutes,
        justCompletedHeavyTask: rhythm.justCompletedHeavyTaskTitle
          ? {
            title: rhythm.justCompletedHeavyTaskTitle,
            durationMin: rhythm.justCompletedHeavyTaskDurationMin,
          }
          : null,
        typicalEndMinute: rhythm.typicalEndMinute,
        recentHighlights: (work.recentHighlights ?? []).slice(0, 2),
      });

      const raw = await this.deps.completeCueJson(
        systemPrompt,
        userPrompt,
        controller.signal,
        partner.agentId,
      );
      if (!raw) return null;

      const parsed = parseJsonObjectFromText(raw);
      if (!parsed || parsed.skip === true) {
        this.state.lastSignalAtByKind[decision.signalKind] = now;
        this.persist();
        return null;
      }

      const text = typeof parsed.text === "string" ? parsed.text.trim().slice(0, 48) : "";
      if (!text) return null;

      const mood: PresenceMood = parsed.mood && VALID_MOODS.has(parsed.mood) ? parsed.mood : "warm";
      const cue: PresenceCue = {
        id: randomUUID(),
        agentId: partner.agentId,
        channelId: partner.channelId,
        createdAt: now,
        expiresAt: now + DEFAULT_CUE_TTL_MS,
        mood,
        text,
        quickReplies: normalizeQuickReplies(parsed.quickReplies),
        contextBrief: `signal=${decision.signalKind}, activeMin=${rhythm.continuousActiveMinutes}`,
        signalKind: decision.signalKind,
      };

      this.activeCue = cue;
      this.state.lastCueAt = now;
      this.state.cuesTodayDate = rhythm.localDateKey;
      this.state.cuesTodayCount = (this.state.cuesTodayDate === rhythm.localDateKey ? this.state.cuesTodayCount : 0) + 1;
      this.state.lastSignalAtByKind[decision.signalKind] = now;
      if (decision.signalKind === "return_after_break") {
        this.returnedAfterBreakMinutes = null;
      }
      if (decision.signalKind === "heavy_task_finished") {
        this.recentHeavyTask = null;
      }
      this.persist();
      this.deps.onStateChanged?.(this.getSnapshot());
      return cue;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
      this.evaluating = false;
    }
  }

  private persist(): void {
    writePersistedState(this.filePath, this.state);
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
