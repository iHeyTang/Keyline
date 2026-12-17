import {
  agentNamePinyinKeys,
  extractMentionTokens,
  matchAgentMentionQuery,
} from "./agent-mention.ts";
import type {
  ConnectorPlatform,
  ExternalChannelLink,
  PartnerConnectorRecord,
  ScheduleWorkflowMode,
  SignalFieldPredicate,
  SignalFlowRuleInput,
  StagedActionTemplate,
  TaskScheduleCadence,
} from "./protocol.ts";

export interface AutomationDraft {
  kind: "schedule" | "watcher" | "signal_flow";
  title: string;
  summary: string;          // Concise 1-sentence human summary of the automation
  triggerLabel: string;     // e.g. "每个工作日 09:00" or "监听 ~/Downloads（*.pdf）"
  usedAi: boolean;
  confidence: "high" | "medium";
  warnings?: string[];      // e.g. "未匹配到「微信」连接器，启用前请先绑定或取消推送"
  // Resolved associations (optional):
  targetAgentId?: string;
  targetAgentName?: string;
  projectId?: string;
  projectName?: string;
  playbookId?: string;
  playbookTitle?: string;
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  notifyChannelLabel?: string;
  // Schedule-specific fields (when kind === "schedule"):
  schedule?: {
    text: string;
    cadence: TaskScheduleCadence;
    hour: number;           // 0-23
    minute: number;         // 0-59
    weekdays?: number[];    // 0-6 (Sun=0 .. Sat=6) when cadence === "weekly"
    startsAt: number;
    timeZone: string;
    workflowMode: ScheduleWorkflowMode;
    onlyNotifyOnChange: boolean;
    requireApprovalOnWrite: boolean;
  };
  // Watcher-specific fields (when kind === "watcher"):
  watcher?: {
    folderPath: string;
    extensions: string[];
    recursive: boolean;
    globPattern?: string;
    promptTemplate: string;
  };
  // Composable Signal Flow fields (when kind === "signal_flow"):
  signalFlow?: SignalFlowRuleInput;
  schemaFields?: string[];
}

export interface AutomationDraftAgentCandidate {
  id: string;
  name: string;
  slug: string;
  roleTitle?: string;
  description?: string;
  isSecretary?: boolean;
  archived?: boolean;
}

export interface AutomationDraftProjectCandidate {
  id: string;
  name: string;
  description?: string;
  defaultAgentId?: string;
  defaultCwd?: string;
  archived?: boolean;
}

export interface AutomationDraftPlaybookCandidate {
  id: string;
  title: string;
  slashSlug?: string;
  description?: string;
  promptTemplate?: string;
  agentId?: string;
  kind?: string;
}

export interface AutomationDraftFeishuSchemaHint {
  urlOrToken: string;
  endpointId?: string;
  title?: string;
  tableId?: string;
  viewId?: string;
  fields: Array<{ fieldName: string; options?: string[] }>;
}

export interface AutomationDraftContext {
  agents: readonly AutomationDraftAgentCandidate[];
  projects: readonly AutomationDraftProjectCandidate[];
  playbooks: readonly AutomationDraftPlaybookCandidate[];
  connectors: readonly PartnerConnectorRecord[];
  externalChannelLinks: readonly ExternalChannelLink[];
  activeProjectId?: string | null;
  timeZone?: string;
  nowMs?: number;
  feishuBitableSchema?: AutomationDraftFeishuSchemaHint;
}

export interface DraftAutomationOptions {
  prompt: string;
  ctx: AutomationDraftContext;
  completeText?: (systemPrompt: string, userPrompt: string, signal?: AbortSignal) => Promise<string | null>;
  timeoutMs?: number;
}

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const VALID_CADENCES = new Set<TaskScheduleCadence>(["once", "hourly", "daily", "weekdays", "weekly"]);
const PUSH_PLATFORMS = new Set<ConnectorPlatform>(["feishu", "dingtalk", "wechat", "wecom", "slack", "telegram", "email", "webhook"]);

const PLATFORM_LABELS: Record<ConnectorPlatform, string> = {
  feishu: "飞书",
  dingtalk: "钉钉",
  wechat: "微信",
  wecom: "企业微信",
  slack: "Slack",
  telegram: "Telegram",
  email: "邮箱",
  caldav: "CalDAV",
  notion: "Notion",
  linear: "Linear",
  github: "GitHub",
  webhook: "Webhook",
  reddit: "Reddit",
};

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, "0");
}

export function resolveValidTimeZone(raw?: string): string {
  const candidate = raw?.trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: candidate });
      return candidate;
    } catch {
      // fall through
    }
  }
  try {
    const sys = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (sys) {
      new Intl.DateTimeFormat("en-GB", { timeZone: sys });
      return sys;
    }
  } catch {
    // fall through
  }
  return "Asia/Shanghai";
}

interface ZonedDateParts {
  year: number;
  month: number;   // 1-12
  day: number;     // 1-31
  hour: number;    // 0-23
  minute: number;  // 0-59
  second: number;  // 0-59
  weekday: number; // 0 (Sun) - 6 (Sat)
}

function makeZonedClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return (instant: number): number => {
    const parts = Object.fromEntries(
      formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]),
    );
    const local = new Date(0);
    local.setUTCFullYear(parts.year!, parts.month! - 1, parts.day!);
    local.setUTCHours(parts.hour!, parts.minute!, parts.second!, ((instant % 1000) + 1000) % 1000);
    return local.getTime();
  };
}

function getZonedParts(instantMs: number, timeZone: string): ZonedDateParts {
  const clock = makeZonedClock(timeZone);
  const localMs = clock(instantMs);
  const d = new Date(localMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

function zonedLocalMsToInstant(clock: (instant: number) => number, localMs: number): number {
  const probes = [localMs - DAY_MS, localMs, localMs + DAY_MS];
  const candidates = [...new Set(probes.map((probe) => localMs + probe - clock(probe)))];
  const exact = candidates.filter((candidate) => clock(candidate) === localMs);
  if (exact.length > 0) return Math.min(...exact);
  const after = candidates
    .filter((candidate) => clock(candidate) > localMs)
    .sort((left, right) => clock(left) - clock(right));
  return after[0] ?? candidates[0] ?? localMs;
}

export function computeScheduleStartsAt(params: {
  cadence: TaskScheduleCadence;
  hour: number;
  minute: number;
  timeZone: string;
  nowMs: number;
  weekdays?: number[];
  dayOffset?: number;
  explicitDate?: { year: number; month: number; day: number };
  relativeOffsetMs?: number;
}): { startsAt: number; hour: number; minute: number } {
  const { cadence, timeZone, nowMs } = params;
  const clock = makeZonedClock(timeZone);
  const hour = Math.max(0, Math.min(23, Math.round(params.hour)));
  const minute = Math.max(0, Math.min(59, Math.round(params.minute)));

  if (cadence === "once" && typeof params.relativeOffsetMs === "number" && params.relativeOffsetMs > 0) {
    const targetInstant = Math.round(nowMs + params.relativeOffsetMs);
    const parts = getZonedParts(targetInstant, timeZone);
    return { startsAt: targetInstant, hour: parts.hour, minute: parts.minute };
  }

  const nowParts = getZonedParts(nowMs, timeZone);
  const baseLocalMidnight = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day, 0, 0, 0, 0);

  if (cadence === "once") {
    let targetLocal: number;
    if (params.explicitDate) {
      targetLocal = Date.UTC(
        params.explicitDate.year,
        params.explicitDate.month - 1,
        params.explicitDate.day,
        hour,
        minute,
        0,
        0,
      );
    } else {
      const offsetDays = params.dayOffset ?? 0;
      targetLocal = baseLocalMidnight + offsetDays * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
    }
    let instant = zonedLocalMsToInstant(clock, targetLocal);
    if (instant <= nowMs) {
      if (!params.explicitDate && (params.dayOffset === undefined || params.dayOffset === 0)) {
        instant = zonedLocalMsToInstant(clock, targetLocal + DAY_MS);
      } else {
        instant = nowMs + MINUTE_MS;
      }
    }
    const finalParts = getZonedParts(instant, timeZone);
    return { startsAt: instant, hour: finalParts.hour, minute: finalParts.minute };
  }

  if (cadence === "hourly") {
    let targetLocal = baseLocalMidnight + nowParts.hour * HOUR_MS + minute * MINUTE_MS;
    let instant = zonedLocalMsToInstant(clock, targetLocal);
    if (instant <= nowMs) {
      targetLocal += HOUR_MS;
      instant = zonedLocalMsToInstant(clock, targetLocal);
    }
    const finalParts = getZonedParts(instant, timeZone);
    return { startsAt: instant, hour: finalParts.hour, minute: finalParts.minute };
  }

  if (cadence === "daily") {
    let targetLocal = baseLocalMidnight + hour * HOUR_MS + minute * MINUTE_MS;
    let instant = zonedLocalMsToInstant(clock, targetLocal);
    if (instant <= nowMs) {
      targetLocal += DAY_MS;
      instant = zonedLocalMsToInstant(clock, targetLocal);
    }
    return { startsAt: instant, hour, minute };
  }

  if (cadence === "weekdays") {
    let dayAdd = 0;
    for (; dayAdd <= 7; dayAdd += 1) {
      const targetLocal = baseLocalMidnight + dayAdd * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
      const dow = new Date(targetLocal).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const instant = zonedLocalMsToInstant(clock, targetLocal);
      if (instant > nowMs) return { startsAt: instant, hour, minute };
    }
    const fallbackLocal = baseLocalMidnight + DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
    return { startsAt: zonedLocalMsToInstant(clock, fallbackLocal), hour, minute };
  }

  // weekly
  const validDays = (params.weekdays ?? [])
    .map((d) => Math.round(d))
    .filter((d) => d >= 0 && d <= 6);
  const daySet = new Set(validDays.length > 0 ? validDays : [1]);
  for (let dayAdd = 0; dayAdd <= 8; dayAdd += 1) {
    const targetLocal = baseLocalMidnight + dayAdd * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
    const dow = new Date(targetLocal).getUTCDay();
    if (!daySet.has(dow)) continue;
    const instant = zonedLocalMsToInstant(clock, targetLocal);
    if (instant > nowMs) return { startsAt: instant, hour, minute };
  }
  const fallbackLocal = baseLocalMidnight + 7 * DAY_MS + hour * HOUR_MS + minute * MINUTE_MS;
  return { startsAt: zonedLocalMsToInstant(clock, fallbackLocal), hour, minute };
}

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseChineseOrArabicInt(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === "十") return 10;
  const tenIdx = s.indexOf("十");
  if (tenIdx >= 0) {
    const left = s.slice(0, tenIdx);
    const right = s.slice(tenIdx + 1);
    const tens = left ? CN_DIGIT_MAP[left] : 1;
    const ones = right ? CN_DIGIT_MAP[right] : 0;
    if (tens === undefined || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (s.length === 1 && CN_DIGIT_MAP[s] !== undefined) {
    return CN_DIGIT_MAP[s]!;
  }
  // e.g. "零五" -> 5
  if (s.length === 2 && (s[0] === "零" || s[0] === "〇") && CN_DIGIT_MAP[s[1]!] !== undefined) {
    return CN_DIGIT_MAP[s[1]!]!;
  }
  return null;
}

const WEEKDAY_CHAR_TO_NUM: Record<string, number> = {
  日: 0, 天: 0, 末: 0,
  一: 1, "1": 1,
  二: 2, "2": 2,
  三: 3, "3": 3,
  四: 4, "4": 4,
  五: 5, "5": 5,
  六: 6, "6": 6,
};

const EN_WEEKDAY_RE: readonly [RegExp, number][] = [
  [/\b(?:sun(?:day)?)\b/i, 0],
  [/\b(?:mon(?:day)?)\b/i, 1],
  [/\b(?:tue(?:s|sday)?)\b/i, 2],
  [/\b(?:wed(?:nesday)?)\b/i, 3],
  [/\b(?:thu(?:r|rs|rsday)?)\b/i, 4],
  [/\b(?:fri(?:day)?)\b/i, 5],
  [/\b(?:sat(?:urday)?)\b/i, 6],
];

function extractWeekdaysFromInput(input: string): number[] {
  const found = new Set<number>();

  // Match Chinese sequences like "每周一、三、五", "每周二和周四", "每星期五", "礼拜天", "周六周日"
  const cnSeriesRe = /(?:每)?(?:周|星期|礼拜|禮拜)\s*([一二三四五六日天1-6](?:[\s、,，和与及/]*(?:(?:周|星期|礼拜|禮拜)\s*)?[一二三四五六日天1-6])*)/gu;
  for (const m of input.matchAll(cnSeriesRe)) {
    const segment = m[1] ?? "";
    for (const ch of segment) {
      const num = WEEKDAY_CHAR_TO_NUM[ch];
      if (num !== undefined) found.add(num);
    }
  }

  if (/每?周末|weekends?/i.test(input)) {
    found.add(6);
    found.add(0);
  }

  for (const [re, dow] of EN_WEEKDAY_RE) {
    if (re.test(input)) found.add(dow);
  }

  // Sort Mon..Sat then Sun for clean presentation, or numeric 0..6?
  // Protocol comment says 0-6 (Sun=0 .. Sat=6). Sort ascending 0..6 for determinism.
  return [...found].sort((a, b) => a - b);
}

interface ParsedScheduleTiming {
  cadence: TaskScheduleCadence;
  hour: number;
  minute: number;
  weekdays?: number[];
  dayOffset?: number;
  explicitDate?: { year: number; month: number; day: number };
  relativeOffsetMs?: number;
  explicitCadence: boolean;
  explicitTime: boolean;
}

function applyPeriodToHour(hour: number, period?: string): number {
  if (!period) return hour;
  const p = period.trim().toLowerCase();
  if (/^(?:凌晨|深夜)$/.test(p)) {
    return hour === 12 ? 0 : hour;
  }
  if (/^(?:早上|早晨|清晨|早间|每早|今早|明早|上午|早|am|a\.m\.)$/.test(p)) {
    if (hour === 12 && /^a\.?m\.?$/.test(p)) return 0;
    return hour;
  }
  if (/^(?:中午|午间)$/.test(p)) {
    if (hour >= 1 && hour <= 5) return hour + 12;
    return hour;
  }
  if (/^(?:下午|午后|傍晚|晚上|晚间|每晚|今晚|明晚|夜里|夜间|睡前|pm|p\.m\.)$/.test(p)) {
    if (hour >= 1 && hour <= 11) return hour + 12;
    return hour;
  }
  return hour;
}

function parseClockTime(input: string): {
  hour: number;
  minute: number;
  explicit: boolean;
  hourlyMinute?: number;
} {
  // 1. Hourly explicit minute like "每小时 15 分", "每小时 :30", "每小时半点"
  const hourlyMinMatch = input.match(
    /每\s*(?:隔\s*)?(?:1|一)?\s*小时\s*(?:的)?\s*(?:第\s*)?(?:(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*分|:(\d{2})|(半点?|整点?))/u,
  );
  if (hourlyMinMatch) {
    if (hourlyMinMatch[3]) {
      const min = hourlyMinMatch[3].startsWith("半") ? 30 : 0;
      return { hour: 9, minute: min, explicit: true, hourlyMinute: min };
    }
    const rawMin = hourlyMinMatch[1] ?? hourlyMinMatch[2] ?? "";
    const parsedMin = parseChineseOrArabicInt(rawMin);
    if (parsedMin !== null && parsedMin >= 0 && parsedMin <= 59) {
      return { hour: 9, minute: parsedMin, explicit: true, hourlyMinute: parsedMin };
    }
  }

  // 2. Colon format: optional period + HH:MM + optional am/pm (e.g. "下午 3:30", "21:15", "9:00 am", "工作日 9:00")
  const colonMatch = input.match(
    /(凌晨|深夜|早上|早晨|清晨|早间|每早|今早|明早|上午|中午|午间|下午|午后|傍晚|晚上|晚间|每晚|今晚|明晚|夜里|夜间|睡前)?\s*(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*(am|pm|a\.m\.|p\.m\.))?/iu,
  );
  if (colonMatch) {
    const rawH = Number(colonMatch[2]);
    const rawM = Number(colonMatch[3]);
    if (rawH >= 0 && rawH <= 23 && rawM >= 0 && rawM <= 59) {
      const period = colonMatch[4] || colonMatch[1];
      const hour = Math.max(0, Math.min(23, applyPeriodToHour(rawH, period)));
      return { hour, minute: rawM, explicit: true };
    }
  }

  // 3. Chinese clock: "[period] X点 [半|一刻|三刻|整|YY分|MM]" or "[period] XX时 [YY分|半|整]"
  const cnClockMatch = input.match(
    /(凌晨|深夜|早上|早晨|清晨|早间|每早|今早|明早|上午|中午|午间|下午|午后|傍晚|晚上|晚间|每晚|今晚|明晚|夜里|夜间|睡前)?\s*(?:(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*(?:点|點)|(\d{1,2})\s*时)(?:\s*(半|整|一刻|三刻|(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*分|([0-5]\d)(?!\d)))?/u,
  );
  if (cnClockMatch) {
    const rawH = parseChineseOrArabicInt(cnClockMatch[2] ?? cnClockMatch[3] ?? "");
    if (rawH !== null && rawH >= 0 && rawH <= 23) {
      let minute = 0;
      const tail = cnClockMatch[4];
      if (tail === "半") minute = 30;
      else if (tail === "一刻") minute = 15;
      else if (tail === "三刻") minute = 45;
      else if (tail === "整") minute = 0;
      else if (cnClockMatch[5]) {
        const parsedM = parseChineseOrArabicInt(cnClockMatch[5]);
        if (parsedM !== null && parsedM >= 0 && parsedM <= 59) minute = parsedM;
      } else if (cnClockMatch[6]) {
        const parsedM = Number(cnClockMatch[6]);
        if (Number.isFinite(parsedM) && parsedM >= 0 && parsedM <= 59) minute = parsedM;
      }
      const hour = Math.max(0, Math.min(23, applyPeriodToHour(rawH, cnClockMatch[1])));
      return { hour, minute, explicit: true };
    }
  }

  // 4. English clock: "9am", "5 pm", "at 10"
  const enAmPmMatch = input.match(/\b(\d{1,2})\s*(am|pm|a\.m\.|p\.m\.)\b/i);
  if (enAmPmMatch) {
    const rawH = Number(enAmPmMatch[1]);
    if (rawH >= 1 && rawH <= 12) {
      const hour = applyPeriodToHour(rawH, enAmPmMatch[2]);
      return { hour, minute: 0, explicit: true };
    }
  }

  // 5. Period-only default times (e.g. "每早汇总", "每晚整理", "中午提醒")
  if (/凌晨/.test(input)) return { hour: 2, minute: 0, explicit: false };
  if (/每早|今早|明早|早上|早晨|清晨|早间|上午|morning/i.test(input)) return { hour: 9, minute: 0, explicit: false };
  if (/中午|午间|noon/i.test(input)) return { hour: 12, minute: 0, explicit: false };
  if (/下午|午后|afternoon/i.test(input)) return { hour: 15, minute: 0, explicit: false };
  if (/傍晚|下班前/.test(input)) return { hour: 18, minute: 0, explicit: false };
  if (/睡前/.test(input)) return { hour: 22, minute: 0, explicit: false };
  if (/每晚|今晚|明晚|晚上|晚间|夜里|夜间|tonight|evening/i.test(input)) return { hour: 20, minute: 0, explicit: false };

  return { hour: 9, minute: 0, explicit: false };
}

function parseScheduleTiming(input: string, nowMs: number, timeZone: string): ParsedScheduleTiming {
  const clock = parseClockTime(input);

  // Relative offset for one-shot ("30分钟后", "2小时后", "半小时后", "in 20 minutes", "in 2 hours")
  const relMinMatch = input.match(
    /(?:(\d+(?:\.\d+)?)|([一二两三四五六七八九十]{1,3}))\s*(?:分钟|分|mins?|minutes?)\s*(?:后|之后|以后)/iu,
  ) ?? input.match(/\bin\s+(\d+)\s*(?:mins?|minutes?)\b/i);
  if (relMinMatch && !/每隔|每\d/.test(input)) {
    const qty = relMinMatch[1] ? Number(relMinMatch[1]) : parseChineseOrArabicInt(relMinMatch[2] ?? "");
    if (qty && qty > 0 && qty <= 24 * 60) {
      return {
        cadence: "once",
        hour: clock.hour,
        minute: clock.minute,
        relativeOffsetMs: Math.round(qty * MINUTE_MS),
        explicitCadence: true,
        explicitTime: true,
      };
    }
  }
  const relHourMatch = input.match(
    /(?:(半)|(\d+(?:\.\d+)?)|([一二两三四五六七八九十]{1,3}))\s*(?:个?小时|钟头|hours?|hrs?)\s*(?:后|之后|以后)/iu,
  ) ?? input.match(/\bin\s+(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i);
  if (relHourMatch && !/每隔|每\s*(?:1|一)?\s*小时/.test(input)) {
    const qty = relHourMatch[1] === "半"
      ? 0.5
      : relHourMatch[2]
        ? Number(relHourMatch[2])
        : parseChineseOrArabicInt(relHourMatch[3] ?? "");
    if (qty && qty > 0 && qty <= 24 * 14) {
      return {
        cadence: "once",
        hour: clock.hour,
        minute: clock.minute,
        relativeOffsetMs: Math.round(qty * HOUR_MS),
        explicitCadence: true,
        explicitTime: true,
      };
    }
  }

  // 1. Hourly
  if (/每\s*(?:隔\s*)?(?:1|一)?\s*(?:个)?小时|每逢整点|\bhourly\b|\bevery\s+(?:1\s+)?hour\b/i.test(input)) {
    return {
      cadence: "hourly",
      hour: clock.hour,
      minute: clock.hourlyMinute ?? (clock.explicit ? clock.minute : 0),
      explicitCadence: true,
      explicitTime: clock.explicit || clock.hourlyMinute !== undefined,
    };
  }

  // 2. Weekdays (check before weekly so "周一到周五" isn't confused with weekly)
  if (
    /每(?:个)?工作日|工作日|周一[到至\-~]周五|星期一[到至\-~]星期五|礼拜一[到至\-~]礼拜五|\bweekdays?\b|\bevery\s+weekday\b|\bmon(?:day)?\s*(?:-|to|~)\s*fri(?:day)?\b/i.test(
      input,
    )
  ) {
    return {
      cadence: "weekdays",
      hour: clock.hour,
      minute: clock.minute,
      explicitCadence: true,
      explicitTime: clock.explicit,
    };
  }

  // 3. Weekly
  const hasWeeklyKeyword = /每周|每星期|每礼拜|每禮拜|逢周|\bweekly\b|\bevery\s+(?:sun|mon|tue|wed|thu|fri|sat|week|weekend)/i.test(
    input,
  );
  const extractedWeekdays = extractWeekdaysFromInput(input);
  if (hasWeeklyKeyword || (extractedWeekdays.length > 0 && !/下周|本周|这周|明天|后天|今天|今晚/.test(input))) {
    const fallbackDay = /周报|复盘|总结/.test(input) ? 5 : 1;
    return {
      cadence: "weekly",
      hour: clock.hour,
      minute: clock.minute,
      weekdays: extractedWeekdays.length > 0 ? extractedWeekdays : [fallbackDay],
      explicitCadence: true,
      explicitTime: clock.explicit,
    };
  }

  // 4. Daily
  const hasDailyKeyword = /每天|每日|每早|每晚|天天|\bdaily\b|\bevery\s*day\b|\beach\s+day\b/i.test(input);
  if (hasDailyKeyword) {
    return {
      cadence: "daily",
      hour: clock.hour,
      minute: clock.minute,
      explicitCadence: true,
      explicitTime: clock.explicit,
    };
  }

  // 5. One-shot (explicit date or tomorrow/tonight/today/once)
  const nowParts = getZonedParts(nowMs, timeZone);
  const isoDateMatch = input.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (isoDateMatch) {
    return {
      cadence: "once",
      hour: clock.hour,
      minute: clock.minute,
      explicitDate: {
        year: Number(isoDateMatch[1]),
        month: Number(isoDateMatch[2]),
        day: Number(isoDateMatch[3]),
      },
      explicitCadence: true,
      explicitTime: clock.explicit,
    };
  }
  const cnDateMatch = input.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/u);
  if (cnDateMatch) {
    const month = Number(cnDateMatch[1]);
    const day = Number(cnDateMatch[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      let year = nowParts.year;
      if (month < nowParts.month || (month === nowParts.month && day < nowParts.day)) {
        year += 1;
      }
      return {
        cadence: "once",
        hour: clock.hour,
        minute: clock.minute,
        explicitDate: { year, month, day },
        explicitCadence: true,
        explicitTime: clock.explicit,
      };
    }
  }

  if (/大后天/.test(input)) {
    return { cadence: "once", hour: clock.hour, minute: clock.minute, dayOffset: 3, explicitCadence: true, explicitTime: clock.explicit };
  }
  if (/后天/.test(input)) {
    return { cadence: "once", hour: clock.hour, minute: clock.minute, dayOffset: 2, explicitCadence: true, explicitTime: clock.explicit };
  }
  if (/明天|明早|明晚|\btomorrow\b/i.test(input)) {
    return { cadence: "once", hour: clock.hour, minute: clock.minute, dayOffset: 1, explicitCadence: true, explicitTime: clock.explicit };
  }
  if (/今晚|今天|今早|一次性|只执行一次|单次|\btonight\b|\bonce\b/i.test(input)) {
    return { cadence: "once", hour: clock.hour, minute: clock.minute, dayOffset: 0, explicitCadence: true, explicitTime: clock.explicit };
  }

  // Fallback to daily
  return {
    cadence: "daily",
    hour: clock.hour,
    minute: clock.minute,
    explicitCadence: false,
    explicitTime: clock.explicit,
  };
}

// ============================================================================
// Folder Watcher Detection & Parsing
// ============================================================================

const EXPLICIT_PATH_RE = /(?:^|[\s（(「『"':：,，])((?:~\/|\/Users\/|\/home\/|\/opt\/|\/Volumes\/|\/tmp\/|\/var\/)[A-Za-z0-9._\-\/\u4e00-\u9fa5]+)/u;
const EXPLICIT_WIN_PATH_RE = /(?:^|[\s（(「『"':：,，])([A-Za-z]:[\\/][A-Za-z0-9._\-\\/\u4e00-\u9fa5]+)/u;

function extractExplicitPath(input: string): string {
  const quoted = input.match(/["'「『]((?:~\/|\/Users\/|\/home\/|\/opt\/|\/Volumes\/|\/tmp\/|[A-Za-z]:[\\/])[^"'」』\n]{1,220})["'」』]/u);
  if (quoted?.[1]) return quoted[1].trim();

  const posix = input.match(EXPLICIT_PATH_RE);
  if (posix?.[1]) {
    return posix[1].replace(/[，。！？、；：）)」』"']+$/u, "").trim();
  }
  const win = input.match(EXPLICIT_WIN_PATH_RE);
  if (win?.[1]) {
    return win[1].replace(/[，。！？、；：）)」』"']+$/u, "").trim();
  }
  return "";
}

function resolveFolderPathFromInput(input: string): { path: string; explicit: boolean } {
  const explicitPath = extractExplicitPath(input);
  if (explicitPath) return { path: explicitPath, explicit: true };

  // Friendly Chinese / English folder aliases (+ optional subfolder like "下载目录/发票")
  const aliasRules: readonly [RegExp, string][] = [
    [/(?:下载目录|下载文件夹|\bdownloads?\b)(?:\s*[\/\\]\s*([A-Za-z0-9._\-\u4e00-\u9fa5]+))?/iu, "~/Downloads"],
    [/(?:桌面目录|桌面文件夹|桌面|\bdesktop\b)(?:\s*[\/\\]\s*([A-Za-z0-9._\-\u4e00-\u9fa5]+))?/iu, "~/Desktop"],
    [/(?:文档目录|文档文件夹|文稿目录|\bdocuments?\b)(?:\s*[\/\\]\s*([A-Za-z0-9._\-\u4e00-\u9fa5]+))?/iu, "~/Documents"],
    [/(?:图片目录|图片文件夹|相册目录|\bpictures?\b)(?:\s*[\/\\]\s*([A-Za-z0-9._\-\u4e00-\u9fa5]+))?/iu, "~/Pictures"],
    [/(?:截图目录|\bscreenshots?\b)/iu, "~/Desktop"],
  ];

  for (const [re, base] of aliasRules) {
    const m = input.match(re);
    if (m) {
      const sub = m[1]?.trim();
      return { path: sub ? `${base}/${sub}` : base, explicit: true };
    }
  }

  return { path: "~/Downloads", explicit: false };
}

function detectKind(input: string): "schedule" | "watcher" {
  const hasExplicitPath = Boolean(extractExplicitPath(input));
  const hasFolderAlias = /下载目录|下载文件夹|桌面目录|桌面文件夹|桌面|文档目录|文档文件夹|图片目录|截图目录|文件夹|本地目录|\bdownloads?\b|\bdesktop\b|\bdocuments?\b|\bfolder\b/i.test(
    input,
  );
  const hasPathOrFolder = hasExplicitPath || hasFolderAlias;

  const hasWatcherVerb = /监听|监视|监控(?:本地|目录|文件夹|桌面|下载|文档|.*\/)|\bwatch(?:er|ing)?\b/i.test(input);
  const hasFileArrivalCue = /新文件|新\s*(?:pdf|csv|xlsx?|docx?|md|txt|png|jpe?g|webp|图片|截图|发票|表格|文档|合同|简历|附件)|出现新|新增|放入|落入|落地|拖入|保存进|存入|一旦有|每当有|有新.{0,8}(?:文件|pdf|发票|表格|图片|截图|文档|excel|csv)|\bnew\s+files?\b|\bdropped\b|\bwhen\s+a?\s*new\b/i.test(
    input,
  );
  const hasFileExtCue = /\.(?:pdf|csv|xlsx?|docx?|pptx?|md|txt|png|jpe?g|webp|json|zip)\b|\bpdf\b|\bcsv\b|\bexcel\b|\bxlsx?\b|表格|图片|截图|发票/i.test(
    input,
  );
  const hasStrongScheduleCue = /每天|每日|每早|每晚|每个?工作日|工作日|每周|每星期|每礼拜|每小时|每隔|\bdaily\b|\bweekly\b|\bhourly\b|\bweekdays?\b|\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*点/i.test(
    input,
  );

  if (hasWatcherVerb && (hasPathOrFolder || hasFileArrivalCue || hasFileExtCue)) {
    return "watcher";
  }
  if (hasPathOrFolder && hasFileArrivalCue && !hasStrongScheduleCue) {
    return "watcher";
  }
  if (hasPathOrFolder && hasFileExtCue && !hasStrongScheduleCue && /自动|就|立即|马上|触发|提取|整理|归档/u.test(input)) {
    return "watcher";
  }
  return "schedule";
}

function extractWatcherExtensions(input: string): string[] {
  const exts = new Set<string>();

  // Explicit .ext tokens (avoid matching inside URLs like .com/.cn)
  const explicitExtRe = /(?:^|[\s（(「『,，、*/])(\.(?:pdf|xlsx|xls|csv|docx|doc|pptx|ppt|md|markdown|txt|png|jpg|jpeg|webp|gif|svg|json|yaml|yml|xml|html|zip|mp3|wav|m4a|mp4|mov))\b/gi;
  for (const m of input.matchAll(explicitExtRe)) {
    const ext = (m[1] ?? "").toLowerCase();
    if (ext) exts.add(ext === ".markdown" ? ".md" : ext);
  }

  // Keyword inferences
  if (/\bpdf\b|发票/i.test(input)) exts.add(".pdf");
  if (/\bexcel\b|\bxlsx\b|表格/i.test(input)) {
    exts.add(".xlsx");
    exts.add(".csv");
  }
  if (/\bxls\b/i.test(input)) exts.add(".xls");
  if (/\bcsv\b/i.test(input)) exts.add(".csv");
  if (/\bdocx?\b|\bword\b/i.test(input)) exts.add(".docx");
  if (/\bmarkdown\b|\bmd\b/i.test(input)) exts.add(".md");
  if (/\btxt\b/i.test(input)) exts.add(".txt");
  if (/\bpng\b/i.test(input)) exts.add(".png");
  if (/\bjpe?g\b/i.test(input)) {
    exts.add(".jpg");
    exts.add(".jpeg");
  }
  if (/\bwebp\b/i.test(input)) exts.add(".webp");
  if (/图片|截图|照片|图像|screenshots?|images?/i.test(input)) {
    exts.add(".png");
    exts.add(".jpg");
    exts.add(".jpeg");
    exts.add(".webp");
  }

  return [...exts];
}

function extractWatcherGlob(input: string): string | undefined {
  // Capture non-trivial glob patterns like "invoice-*.pdf" or "**/2026/*.csv" (not bare "*.pdf")
  const match = input.match(/(?:^|[\s（(「『"':：,，])([A-Za-z0-9._\-\/\u4e00-\u9fa5]*\*[A-Za-z0-9._\-\/*?\u4e00-\u9fa5]+)/u);
  const candidate = match?.[1]?.trim();
  if (!candidate) return undefined;
  // Bare "*.ext" is redundant with extensions filter
  if (/^\*\.[a-z0-9]{1,8}$/i.test(candidate)) return undefined;
  return candidate;
}

// ============================================================================
// Entity Resolution (Agent, Project, Playbook, External IM Push Target)
// ============================================================================

function resolvePlaybook(
  input: string,
  playbooks: readonly AutomationDraftPlaybookCandidate[],
): AutomationDraftPlaybookCandidate | undefined {
  const eligible = playbooks.filter((p) => !p.kind || p.kind === "agent_prompt");
  if (eligible.length === 0) return undefined;

  // 1. Explicit /slug mention
  const slashMatches = [...input.matchAll(/(?:^|[\s，,。：:(（])\/([a-zA-Z0-9_\u4e00-\u9fa5-]{2,40})/gu)];
  for (const m of slashMatches) {
    const token = (m[1] ?? "").trim().toLowerCase();
    if (!token) continue;
    // Ignore obvious filesystem path fragments like /Users or /Downloads
    if (token === "users" || token === "home" || token === "downloads" || token === "desktop" || token === "documents" || token === "tmp") {
      continue;
    }
    const matched = eligible.find(
      (pb) =>
        (pb.slashSlug && pb.slashSlug.trim().toLowerCase() === token)
        || pb.title.trim().toLowerCase() === token,
    );
    if (matched) return matched;
  }

  // 2. Direct title match (longest first)
  const lower = input.toLowerCase();
  const byTitleLen = [...eligible].sort((a, b) => b.title.length - a.title.length);
  for (const pb of byTitleLen) {
    const t = pb.title.trim();
    if (t.length >= 2 && lower.includes(t.toLowerCase())) {
      return pb;
    }
  }
  return undefined;
}

function resolveProject(
  input: string,
  projects: readonly AutomationDraftProjectCandidate[],
  activeProjectId?: string | null,
): AutomationDraftProjectCandidate | undefined {
  const activeProjects = projects.filter((p) => !p.archived);
  if (activeProjects.length === 0) return undefined;

  const lower = input.toLowerCase();
  const sorted = [...activeProjects].sort((a, b) => b.name.length - a.name.length);
  for (const proj of sorted) {
    const name = proj.name.trim();
    if (name.length >= 2 && lower.includes(name.toLowerCase())) {
      return proj;
    }
  }

  if (activeProjectId) {
    return activeProjects.find((p) => p.id === activeProjectId);
  }
  return undefined;
}

function resolveAgent(
  input: string,
  agents: readonly AutomationDraftAgentCandidate[],
  matchedPlaybook?: AutomationDraftPlaybookCandidate,
  matchedProject?: AutomationDraftProjectCandidate,
): AutomationDraftAgentCandidate | undefined {
  const activeAgents = agents.filter((a) => !a.archived);
  if (activeAgents.length === 0) return undefined;

  // 1. Explicit @mention tokens
  const mentions = extractMentionTokens(input);
  for (const token of mentions) {
    let best: { agent: AutomationDraftAgentCandidate; score: number } | undefined;
    for (const agent of activeAgents) {
      const score = matchAgentMentionQuery(agent, token);
      if (score <= 5 && (!best || score < best.score)) {
        best = { agent, score };
      }
    }
    if (best) return best.agent;
  }

  // 2. Direct name match (longest first)
  const lower = input.toLowerCase();
  const sortedByName = [...activeAgents].sort((a, b) => b.name.length - a.name.length);
  for (const agent of sortedByName) {
    const name = agent.name.trim();
    if (name.length >= 2 && lower.includes(name.toLowerCase())) {
      return agent;
    }
  }

  // 3. Explicit assignment phrase + pinyin/slug match (e.g. "让 xiaomei 汇总", "交给 coder")
  const asciiTokens = lower.match(/\b[a-z][a-z0-9_-]{2,24}\b/g) ?? [];
  if (asciiTokens.length > 0) {
    for (const agent of activeAgents) {
      const keys = agentNamePinyinKeys(agent.name);
      const slugLower = agent.slug.trim().toLowerCase();
      for (const tok of asciiTokens) {
        if (
          (slugLower.length >= 3 && tok === slugLower)
          || keys.full.some((f) => f.length >= 3 && f === tok)
        ) {
          return agent;
        }
      }
    }
  }

  // 4. Playbook bound agent
  if (matchedPlaybook?.agentId) {
    const pbAgent = activeAgents.find((a) => a.id === matchedPlaybook.agentId);
    if (pbAgent) return pbAgent;
  }

  // 5. Project default agent
  if (matchedProject?.defaultAgentId) {
    const projAgent = activeAgents.find((a) => a.id === matchedProject.defaultAgentId);
    if (projAgent) return projAgent;
  }

  // 6. Secretary or first active agent
  return activeAgents.find((a) => a.isSecretary) ?? activeAgents[0];
}

interface PushResolution {
  notifyConnectorBindingId?: string;
  notifyExternalChatId?: string;
  notifyChannelLabel?: string;
  warnings: string[];
}

function detectPlatformInFragment(fragment: string): ConnectorPlatform | undefined {
  // Check wecom BEFORE wechat so "企业微信" never matches "微信"
  if (/企业微信|企微|\bwecom\b|\bwework\b/i.test(fragment)) return "wecom";
  if (/微信|\bwechat\b/i.test(fragment)) return "wechat";
  if (/飞书|\bfeishu\b|\blark\b/i.test(fragment)) return "feishu";
  if (/钉钉|\bdingtalk\b/i.test(fragment)) return "dingtalk";
  if (/\bwebhook\b|\bslack\b|\bdiscord\b/i.test(fragment)) return "webhook";
  return undefined;
}

function extractChatKeyword(fragment: string): string {
  // Remove platform names, push verbs, and filler words to isolate e.g. "研发群", "产品群", "财务"
  let cleaned = fragment
    .replace(/^(?:给我|我|到|给|至|往|进|在)/u, "")
    .replace(/企业微信|企微|个人微信|微信|飞书|钉钉|webhook|slack|discord|feishu|lark|wechat|wecom|dingtalk/giu, "")
    .replace(/(?:的)?(?:私聊|私信|消息|通知|提醒|里|中|上|内|并.*|然后.*|即可.*|就好.*)$/u, "")
    .replace(/^[\s的:：\-·]+|[\s的:：\-·]+$/gu, "")
    .trim();
  if (/^(?:群|群聊|大群|我|本人|自己)$/.test(cleaned)) return "";
  return cleaned;
}

function resolvePushTarget(
  input: string,
  connectors: readonly PartnerConnectorRecord[],
  links: readonly ExternalChannelLink[],
  targetAgentId?: string,
): PushResolution {
  const warnings: string[] = [];

  // Look for explicit push clauses first so data-source mentions like "汇总飞书群消息发我微信"
  // accurately select "微信" as the push destination!
  const pushClausePatterns: readonly RegExp[] = [
    /(?:发给我|发我|发到|发往|发给|发送给|发送到|推给|推到|推送给|推送到|同步给|同步到|汇报给|汇报到|通知到|通知给|抄送给|抄送到|转发给|转发到|send\s+to|push\s+to|notify\s+(?:me\s+)?(?:on|via|in))\s*([^，。；！？\n]{1,32})/giu,
    /(?:发|推|推送|同步|通知)\s*(?:到|给|往|至)?\s*(?:我的?)?(企业微信|企微|个人微信|微信|飞书|钉钉|webhook|slack|discord)([^，。；！？\n]{0,20})/giu,
    /(?:通过|用)\s*(企业微信|企微|个人微信|微信|飞书|钉钉|webhook|slack|discord)\s*(?:发|推送|通知|提醒|同步)([^，。；！？\n]{0,20})/giu,
    /(企业微信|企微|个人微信|微信|飞书|钉钉)\s*(?:通知我|提醒我|发我|发给我|推送给我)/giu,
  ];

  interface PushIntent {
    platform?: ConnectorPlatform;
    isOwnerDm: boolean;
    isGroup: boolean;
    chatKeyword: string;
    rawClause: string;
    index: number;
  }

  const intents: PushIntent[] = [];
  for (const re of pushClausePatterns) {
    for (const m of input.matchAll(re)) {
      const full = (m[0] ?? "").trim();
      const tail = (m[1] ?? "").trim();
      const extra = (m[2] ?? "").trim();
      const combined = `${tail} ${extra}`.trim();
      const platform = detectPlatformInFragment(full);
      const isGroup = /群/.test(combined) || /群/.test(full);
      const isOwnerDm = !isGroup && /(?:发我|发给我|推给我|推送给我|通知我|提醒我|我的|私聊|私信|dm)/i.test(full);
      const chatKeyword = extractChatKeyword(combined);
      intents.push({
        platform,
        isOwnerDm,
        isGroup,
        chatKeyword,
        rawClause: full,
        index: m.index ?? 0,
      });
    }
  }

  // Sort by position in the sentence so the final push clause wins cleanly
  intents.sort((a, b) => a.index - b.index);

  // Prefer the last explicit-platform push intent (e.g. "...汇总飞书消息，发我微信")
  const primaryIntent =
    [...intents].reverse().find((i) => i.platform !== undefined)
    ?? [...intents].reverse().find((i) => i.chatKeyword.length >= 2);

  if (!primaryIntent) {
    return { warnings };
  }

  const enabledPushConnectors = connectors.filter(
    (c) => c.binding.enabled && PUSH_PLATFORMS.has(c.endpoint.platform),
  );

  // Helper to find the best connector for a matched link
  const findConnectorForLink = (link: ExternalChannelLink) => {
    const sameEndpoint = enabledPushConnectors.filter((c) => c.endpoint.id === link.endpointId);
    if (sameEndpoint.length > 0) {
      return (
        sameEndpoint.find((c) => targetAgentId && c.binding.agentId === targetAgentId)
        ?? sameEndpoint.find((c) => c.binding.agentId === link.agentId)
        ?? sameEndpoint[0]
      );
    }
    return enabledPushConnectors.find((c) => c.endpoint.platform === link.platform);
  };

  // Case 1: Explicit platform requested
  if (primaryIntent.platform) {
    const platform = primaryIntent.platform;
    const platformLabel = PLATFORM_LABELS[platform] ?? platform;
    const matchingConnectors = enabledPushConnectors.filter((c) => c.endpoint.platform === platform);

    if (matchingConnectors.length === 0) {
      const disabledExists = connectors.some((c) => !c.binding.enabled && c.endpoint.platform === platform);
      warnings.push(
        disabledExists
          ? `「${platformLabel}」连接器当前未启用，启用自动推送前请先在外部连接中开启。`
          : `未匹配到「${platformLabel}」连接器，启用前请先绑定或取消推送。`,
      );
      return { warnings };
    }

    const endpointIds = new Set(matchingConnectors.map((c) => c.endpoint.id));
    const platformLinks = links.filter(
      (l) => l.platform === platform && endpointIds.has(l.endpointId),
    );

    const scoreLink = (link: ExternalChannelLink): number => {
      let score = 0;
      const titleLower = (link.externalTitle ?? "").trim().toLowerCase();
      const kwLower = primaryIntent.chatKeyword.toLowerCase();
      const kwCore = kwLower.replace(/群$/u, "");

      if (kwLower) {
        if (titleLower === kwLower) score += 100;
        else if (titleLower && titleLower.includes(kwLower)) score += 80;
        else if (kwCore.length >= 2 && titleLower.includes(kwCore)) score += 65;
        else if (titleLower && kwLower.includes(titleLower)) score += 50;
      }

      if (primaryIntent.isOwnerDm && link.sourceKind === "owner_dm") score += 40;
      if (primaryIntent.isGroup && link.sourceKind === "group") score += 30;
      if (targetAgentId && link.agentId === targetAgentId) score += 15;
      return score;
    };

    if (platformLinks.length > 0) {
      const ranked = [...platformLinks]
        .map((link) => ({ link, score: scoreLink(link) }))
        .sort((a, b) => b.score - a.score || b.link.lastMessageAt - a.link.lastMessageAt);

      const best = ranked[0]!;
      // If user asked for a specific chat keyword (e.g. "财务群"), require an actual title match or warn
      const keywordMatched = !primaryIntent.chatKeyword || best.score >= 50;
      if (keywordMatched) {
        const chosenConnector = findConnectorForLink(best.link) ?? matchingConnectors[0]!;
        const titleDisplay = best.link.externalTitle?.trim()
          || (best.link.sourceKind === "owner_dm" ? "私聊" : chosenConnector.endpoint.label);
        return {
          notifyConnectorBindingId: chosenConnector.binding.id,
          notifyExternalChatId: best.link.externalChatId,
          notifyChannelLabel: `${platformLabel} · ${titleDisplay}`,
          warnings,
        };
      }
      // Keyword not found in known chats — still bind connector but warn user
      const fallbackConn =
        matchingConnectors.find((c) => targetAgentId && c.binding.agentId === targetAgentId)
        ?? matchingConnectors[0]!;
      warnings.push(
        `已关联「${platformLabel}」连接器，但未找到名为「${primaryIntent.chatKeyword}」的会话，可点击「微调详情」指定群 ID。`,
      );
      return {
        notifyConnectorBindingId: fallbackConn.binding.id,
        notifyChannelLabel: `${platformLabel} · ${fallbackConn.endpoint.label}`,
        warnings,
      };
    }

    // No channel links yet: bind connector + fallback ownerOpenId / webhook default
    const chosenConnector =
      matchingConnectors.find((c) => targetAgentId && c.binding.agentId === targetAgentId)
      ?? matchingConnectors[0]!;
    if (platform === "webhook") {
      return {
        notifyConnectorBindingId: chosenConnector.binding.id,
        notifyExternalChatId: "webhook:default",
        notifyChannelLabel: `Webhook · ${chosenConnector.endpoint.label}`,
        warnings,
      };
    }
    const ownerChatId = primaryIntent.isOwnerDm
      ? (chosenConnector.endpoint.config.ownerOpenIds?.[0]
        ?? chosenConnector.endpoint.config.ownerCanonicalIds?.[0])
      : undefined;
    if (primaryIntent.chatKeyword) {
      warnings.push(
        `已关联「${platformLabel}」连接器，但暂未同步到「${primaryIntent.chatKeyword}」会话，可点击「微调详情」手动填写会话 ID。`,
      );
    }
    return {
      notifyConnectorBindingId: chosenConnector.binding.id,
      ...(ownerChatId ? { notifyExternalChatId: ownerChatId } : {}),
      notifyChannelLabel: ownerChatId
        ? `${platformLabel} · ${chosenConnector.endpoint.label}（私聊）`
        : `${platformLabel} · ${chosenConnector.endpoint.label}`,
      warnings,
    };
  }

  // Case 2: No explicit platform, but a chat title keyword matches a known external link (e.g. "推到研发群")
  if (primaryIntent.chatKeyword) {
    const kwLower = primaryIntent.chatKeyword.toLowerCase();
    const kwCore = kwLower.replace(/群$/u, "");
    const matchedLink = links
      .filter((l) => {
        const title = (l.externalTitle ?? "").trim().toLowerCase();
        if (!title) return false;
        return title.includes(kwLower) || (kwCore.length >= 2 && title.includes(kwCore));
      })
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt)[0];

    if (matchedLink) {
      const conn = findConnectorForLink(matchedLink);
      if (conn) {
        const pLabel = PLATFORM_LABELS[matchedLink.platform] ?? matchedLink.platform;
        return {
          notifyConnectorBindingId: conn.binding.id,
          notifyExternalChatId: matchedLink.externalChatId,
          notifyChannelLabel: `${pLabel} · ${matchedLink.externalTitle || conn.endpoint.label}`,
          warnings,
        };
      }
    }
  }

  return { warnings };
}

// ============================================================================
// Title, Labels, Prompt Template & Summary Builders
// ============================================================================

export function formatScheduleTriggerLabel(params: {
  cadence: TaskScheduleCadence;
  hour: number;
  minute: number;
  weekdays?: number[];
  startsAt: number;
  timeZone: string;
}): string {
  const hhmm = `${pad2(params.hour)}:${pad2(params.minute)}`;
  switch (params.cadence) {
    case "hourly":
      return params.minute === 0 ? "每小时整点" : `每小时 :${pad2(params.minute)}`;
    case "daily":
      return `每天 ${hhmm}`;
    case "weekdays":
      return `每个工作日 ${hhmm}`;
    case "weekly": {
      const days = (params.weekdays && params.weekdays.length > 0
        ? params.weekdays
        : [getZonedParts(params.startsAt, params.timeZone).weekday]);
      const dayText = days.map((d) => WEEKDAY_LABELS[d] ?? "周一").join("、");
      return `每${dayText} ${hhmm}`;
    }
    case "once":
    default: {
      const p = getZonedParts(params.startsAt, params.timeZone);
      return `单次 ${p.month}/${p.day} ${hhmm}`;
    }
  }
}

export function formatWatcherTriggerLabel(params: {
  folderPath: string;
  extensions: readonly string[];
  recursive?: boolean;
  globPattern?: string;
}): string {
  const filters: string[] = [];
  if (params.globPattern?.trim()) {
    filters.push(params.globPattern.trim());
  } else if (params.extensions.length > 0) {
    filters.push(params.extensions.slice(0, 4).map((e) => `*${e.startsWith(".") ? e : `.${e}`}`).join(" / "));
  }
  const filterClause = filters.length > 0 ? `（${filters.join(" · ")}）` : "";
  const recClause = params.recursive ? " · 含子目录" : "";
  return `监听 ${params.folderPath}${filterClause}${recClause}`;
}

function cleanActionCore(input: string, kind: "schedule" | "watcher"): string {
  let text = input.trim();

  // Strip @mentions
  text = text.replace(/(?:^|[\s，,。])@[^\s@,，。！？!?:：;；()（）[\]【】]{1,40}/gu, " ");

  if (kind === "schedule") {
    // Strip leading schedule cadence + time clauses
    text = text
      .replace(
        /^(?:请|帮我|麻烦)?(?:每(?:个)?工作日|工作日|周一[到至\-~]周五|每天|每日|每早|每晚|每(?:隔\s*)?(?:1|一)?\s*小时|每周[一二三四五六日天、,，和与\s]*|每星期[一二三四五六日天、,，和与\s]*|明天|后天|大后天|今晚|今天|单次|一次性|\b(?:every\s+(?:weekday|day|hour|week)|daily|weekly|hourly|weekdays?|tomorrow|tonight)\b)\s*/iu,
        "",
      )
      .replace(
        /^(?:凌晨|深夜|早上|早晨|清晨|早间|上午|中午|午间|下午|午后|傍晚|晚上|晚间|夜里|夜间|睡前)?\s*(?:\d{1,2}\s*[:：]\s*\d{2}(?:\s*(?:am|pm))?|(?:\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*(?:点|點|时)(?:\s*(?:半|整|一刻|三刻|(?:\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*分?))?)\s*/iu,
        "",
      )
      .replace(/^(?:(?:半|\d+(?:\.\d+)?|[一二两三四五六七八九十]{1,3})\s*(?:分钟|分|个?小时|钟头)\s*(?:后|之后|以后))\s*/iu, "")
      .replace(/^[，,、\s]*(?:自动|定时|帮我|请|就|让)?\s*/u, "");
  } else {
    text = text
      .replace(/^(?:请|帮我|麻烦)?(?:监听|监控|监视|watch(?:ing)?)\s*/iu, "")
      .replace(EXPLICIT_PATH_RE, " ")
      .replace(EXPLICIT_WIN_PATH_RE, " ")
      .replace(/(?:下载目录|下载文件夹|桌面目录|桌面文件夹|桌面|文档目录|文档文件夹|图片目录|截图目录)(?:里|中|内|下)?(?:的)?/gu, " ")
      .replace(/(?:包含子目录|含子目录|递归|子文件夹(?:里|中)?)/gu, " ")
      .replace(/(?:一旦有|每当有|当有|出现|新增|放入|落入|落地|有)\s*(?:新的?|新)?\s*/gu, " ")
      .replace(/^[，,、\s]*(?:时|的时候|后|之后|就|则|并|自动|立即|马上|请|帮我)+\s*/u, "");
  }

  // Strip trailing push clauses for clean title derivation
  text = text
    .replace(
      /[，,、\s]*(?:然后|并|再)?(?:发给我|发我|发到|发往|发给|发送给|发送到|推给|推到|推送给|推送到|同步给|同步到|通知到|通知给|转发给|转发到)\s*[^，。；！？\n]{1,28}$/u,
      "",
    )
    .replace(
      /[，,、\s]*(?:然后|并|再)?(?:发|推|同步|通知)\s*(?:我的?)?(?:企业微信|企微|个人微信|微信|飞书|钉钉|webhook|slack|discord)[^，。；！？\n]{0,20}$/iu,
      "",
    )
    .replace(/[，,、\s]*(?:有变化才|仅变化时?|有异常才|有更新才|无变化不打扰)[^，。；！？\n]{0,16}$/u, "")
    .replace(/\s+/g, " ")
    .replace(/^[，,、。；：:]+|[，,、。；：:]+$/gu, "")
    .trim();

  return text;
}

function deriveAutomationTitle(params: {
  kind: "schedule" | "watcher";
  input: string;
  core: string;
  folderPath?: string;
  playbook?: AutomationDraftPlaybookCandidate;
}): string {
  const { kind, core, folderPath, playbook } = params;
  if (core.length >= 3) {
    const clipped = core.length <= 24 ? core : `${core.slice(0, 23).trim()}…`;
    return clipped;
  }
  if (playbook?.title) {
    return kind === "watcher" ? `监听自动执行 · ${playbook.title}`.slice(0, 28) : playbook.title.slice(0, 28);
  }
  if (kind === "watcher") {
    const base = folderPath?.split(/[\\/]/).filter(Boolean).pop() || "文件夹";
    return `监听 ${base} 新文件`;
  }
  const fallback = params.input.trim().slice(0, 22);
  return fallback || "自动定时任务";
}

function buildWatcherPromptTemplate(params: {
  rawInput: string;
  core: string;
  playbook?: AutomationDraftPlaybookCandidate;
}): string {
  const { rawInput, core, playbook } = params;
  const action = core.length >= 4 ? core : rawInput.trim();
  if (playbook?.promptTemplate?.trim()) {
    const base = playbook.promptTemplate.trim();
    if (base.includes("{{filePath}}") || base.includes("{{fileName}}")) {
      return base;
    }
    return `监测到新文件 {{fileName}}（路径：{{filePath}}）。\n\n${base}`;
  }
  return `监测到新文件 {{fileName}}（路径：{{filePath}}），请自动处理：${action}`;
}

function buildAutomationSummary(draft: Pick<
  AutomationDraft,
  "kind" | "title" | "triggerLabel" | "targetAgentName" | "playbookTitle" | "notifyChannelLabel" | "schedule"
>): string {
  const who = draft.targetAgentName ? `由「${draft.targetAgentName}」` : "自动路由伙伴";
  const what = draft.playbookTitle ? `执行流程 /${draft.playbookTitle}` : `执行「${draft.title}」`;
  const where = draft.notifyChannelLabel ? `，并推送至 ${draft.notifyChannelLabel}` : "，结果交付到收件箱";
  const changeOnly = draft.kind === "schedule" && draft.schedule?.onlyNotifyOnChange ? "（仅变化时通知）" : "";
  const pipeline = draft.kind === "schedule" && draft.schedule?.workflowMode === "team_pipeline" ? "（多伙伴协同）" : "";
  return `${draft.triggerLabel}，${who}${what}${pipeline}${where}${changeOnly}。`;
}

// ============================================================================
// Deterministic 0-Token Local Parser
// ============================================================================

export function draftAutomationLocally(
  rawInput: string,
  ctx: AutomationDraftContext,
): AutomationDraft {
  const input = rawInput.trim();
  const timeZone = resolveValidTimeZone(ctx.timeZone);
  const nowMs = ctx.nowMs ?? Date.now();
  const kind = detectKind(input);

  const matchedPlaybook = resolvePlaybook(input, ctx.playbooks);
  const matchedProject = resolveProject(input, ctx.projects, ctx.activeProjectId);
  const matchedAgent = resolveAgent(input, ctx.agents, matchedPlaybook, matchedProject);
  const push = resolvePushTarget(input, ctx.connectors, ctx.externalChannelLinks, matchedAgent?.id);
  const warnings = [...push.warnings];

  const core = cleanActionCore(input, kind);

  if (kind === "watcher") {
    const resolvedFolder = resolveFolderPathFromInput(input);
    if (!resolvedFolder.explicit) {
      warnings.push("未指定具体目录，已暂定为 ~/Downloads，启用前可点「微调详情」修改目录。");
    }
    const extensions = extractWatcherExtensions(input);
    const globPattern = extractWatcherGlob(input);
    const recursive = /包含子目录|含子目录|递归|子文件夹|所有子目录|嵌套目录|\brecursive\b|\bsub(?:dir|folder)s?\b/i.test(
      input,
    );
    const title = deriveAutomationTitle({
      kind: "watcher",
      input,
      core,
      folderPath: resolvedFolder.path,
      playbook: matchedPlaybook,
    });
    const promptTemplate = buildWatcherPromptTemplate({
      rawInput: input,
      core,
      playbook: matchedPlaybook,
    });
    const triggerLabel = formatWatcherTriggerLabel({
      folderPath: resolvedFolder.path,
      extensions,
      recursive,
      globPattern,
    });
    const draft: AutomationDraft = {
      kind: "watcher",
      title,
      summary: "",
      triggerLabel,
      usedAi: false,
      confidence: resolvedFolder.explicit ? "high" : "medium",
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(matchedAgent ? { targetAgentId: matchedAgent.id, targetAgentName: matchedAgent.name } : {}),
      ...(matchedProject ? { projectId: matchedProject.id, projectName: matchedProject.name } : {}),
      ...(matchedPlaybook ? { playbookId: matchedPlaybook.id, playbookTitle: matchedPlaybook.slashSlug || matchedPlaybook.title } : {}),
      ...(push.notifyConnectorBindingId ? { notifyConnectorBindingId: push.notifyConnectorBindingId } : {}),
      ...(push.notifyExternalChatId ? { notifyExternalChatId: push.notifyExternalChatId } : {}),
      ...(push.notifyChannelLabel ? { notifyChannelLabel: push.notifyChannelLabel } : {}),
      watcher: {
        folderPath: resolvedFolder.path,
        extensions,
        recursive,
        ...(globPattern ? { globPattern } : {}),
        promptTemplate,
      },
    };
    draft.summary = buildAutomationSummary(draft);
    return draft;
  }

  // Schedule
  const timing = parseScheduleTiming(input, nowMs, timeZone);
  const computed = computeScheduleStartsAt({
    cadence: timing.cadence,
    hour: timing.hour,
    minute: timing.minute,
    timeZone,
    nowMs,
    weekdays: timing.weekdays,
    dayOffset: timing.dayOffset,
    explicitDate: timing.explicitDate,
    relativeOffsetMs: timing.relativeOffsetMs,
  });

  const onlyNotifyOnChange = /有变化才|仅变化|仅在.{0,8}变化|有更新[时才]|有变动[时才]|有新消息才|有新内容才|有异常才|发现变化|发现异常才|变化时[才再]?(?:通知|提醒)|无变化不(?:打扰|通知|提醒)|\bonly\s+(?:notify\s+)?(?:on|when)\s+change/i.test(
    input,
  );
  const workflowMode: ScheduleWorkflowMode = /团队协作|团队流水线|多伙伴|多人协同|协同完成|协同处理|流水线|先.{1,20}再.{1,20}(?:并让|再让|交给)|\bteam\s*pipeline\b|\bmulti[- ]?agent\b/i.test(
    input,
  )
    ? "team_pipeline"
    : "single";
  const requireApprovalOnWrite = !/免审批|无需审批|自动写入无需确认|直接执行无需审批/i.test(input);

  const title = deriveAutomationTitle({
    kind: "schedule",
    input,
    core,
    playbook: matchedPlaybook,
  });

  const scheduleText = matchedPlaybook?.promptTemplate?.trim()
    ? (core.length >= 6 && core !== matchedPlaybook.title ? `${matchedPlaybook.promptTemplate.trim()}\n\n补充要求：${core}` : matchedPlaybook.promptTemplate.trim())
    : (core.length >= 4 ? core : input || title);

  const triggerLabel = formatScheduleTriggerLabel({
    cadence: timing.cadence,
    hour: computed.hour,
    minute: computed.minute,
    weekdays: timing.weekdays,
    startsAt: computed.startsAt,
    timeZone,
  });

  const draft: AutomationDraft = {
    kind: "schedule",
    title,
    summary: "",
    triggerLabel,
    usedAi: false,
    confidence: timing.explicitCadence || timing.explicitTime ? "high" : "medium",
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(matchedAgent ? { targetAgentId: matchedAgent.id, targetAgentName: matchedAgent.name } : {}),
    ...(matchedProject ? { projectId: matchedProject.id, projectName: matchedProject.name } : {}),
    ...(matchedPlaybook ? { playbookId: matchedPlaybook.id, playbookTitle: matchedPlaybook.slashSlug || matchedPlaybook.title } : {}),
    ...(push.notifyConnectorBindingId ? { notifyConnectorBindingId: push.notifyConnectorBindingId } : {}),
    ...(push.notifyExternalChatId ? { notifyExternalChatId: push.notifyExternalChatId } : {}),
    ...(push.notifyChannelLabel ? { notifyChannelLabel: push.notifyChannelLabel } : {}),
    schedule: {
      text: scheduleText,
      cadence: timing.cadence,
      hour: computed.hour,
      minute: computed.minute,
      ...(timing.cadence === "weekly" ? { weekdays: timing.weekdays ?? [1] } : {}),
      startsAt: computed.startsAt,
      timeZone,
      workflowMode,
      onlyNotifyOnChange,
      requireApprovalOnWrite,
    },
  };
  draft.summary = buildAutomationSummary(draft);
  return draft;
}

// ============================================================================
// AI-Assisted Drafting + Strict Workspace Sanitization
// ============================================================================

export function buildAutomationDraftPrompt(
  prompt: string,
  ctx: AutomationDraftContext,
): string {
  const timeZone = resolveValidTimeZone(ctx.timeZone);
  const nowMs = ctx.nowMs ?? Date.now();
  const nowParts = getZonedParts(nowMs, timeZone);
  const nowStr = `${nowParts.year}-${pad2(nowParts.month)}-${pad2(nowParts.day)} ${pad2(nowParts.hour)}:${pad2(nowParts.minute)} (${WEEKDAY_LABELS[nowParts.weekday]}, ${timeZone})`;

  const activeAgents = ctx.agents.filter((a) => !a.archived).slice(0, 24);
  const activeProjects = ctx.projects.filter((p) => !p.archived).slice(0, 20);
  const playbooks = ctx.playbooks.filter((p) => !p.kind || p.kind === "agent_prompt").slice(0, 24);
  const enabledConnectors = ctx.connectors.filter(
    (c) => c.binding.enabled && PUSH_PLATFORMS.has(c.endpoint.platform),
  );
  const enabledEndpointIds = new Set(enabledConnectors.map((c) => c.endpoint.id));
  const chats = ctx.externalChannelLinks
    .filter((l) => enabledEndpointIds.has(l.endpointId))
    .slice(0, 24);

  const agentLines = activeAgents
    .map((a) => `- id: "${a.id}" | name: "${a.name}"${a.roleTitle ? ` | role: "${a.roleTitle}"` : ""}${a.isSecretary ? " | secretary" : ""}`)
    .join("\n");
  const projectLines = activeProjects
    .map((p) => `- id: "${p.id}" | name: "${p.name}"${ctx.activeProjectId === p.id ? " | active" : ""}`)
    .join("\n");
  const playbookLines = playbooks
    .map((p) => `- id: "${p.id}" | slash: "/${p.slashSlug || p.title}" | title: "${p.title}"`)
    .join("\n");
  const connectorLines = enabledConnectors
    .map((c) => `- bindingId: "${c.binding.id}" | platform: "${c.endpoint.platform}" | label: "${c.endpoint.label}" | agentId: "${c.binding.agentId}"`)
    .join("\n");
  const chatLines = chats
    .map((l) => `- chatId: "${l.externalChatId}" | platform: "${l.platform}" | title: "${l.externalTitle}" | kind: "${l.sourceKind}" | endpointId: "${l.endpointId}"`)
    .join("\n");

  return [
    "你是 Keyline 自动化编排助手。请将用户的一句话自然语言解析为严格的 JSON 对象（不要输出 Markdown 代码围栏或额外说明）。",
    `当前时间：${nowStr}`,
    "",
    "JSON 字段定义：",
    "{",
    '  "kind": "schedule" 或 "watcher",',
    '  "title": "简洁中文标题（4-24字）",',
    '  "summary": "一句话清晰总结（20-64字）",',
    '  "targetAgentId": "仅可从下方伙伴列表选择真实 id，无匹配则省略或 null",',
    '  "projectId": "仅可从下方项目列表选择真实 id，无匹配则省略或 null",',
    '  "playbookId": "仅可从下方常用流程列表选择真实 id，无匹配则省略或 null",',
    '  "notifyConnectorBindingId": "仅当用户明确要求推送到外部 IM 且下方连接器列表存在对应平台时填写 bindingId，否则 null",',
    '  "notifyExternalChatId": "若下方外部会话列表中存在匹配群/私聊则填其 chatId，否则 null",',
    '  "schedule": { // 仅当 kind === "schedule" 时提供',
    '    "text": "给伙伴执行的清晰任务指令",',
    '    "cadence": "once" | "hourly" | "daily" | "weekdays" | "weekly",',
    '    "hour": 9,',
    '    "minute": 0,',
    '    "weekdays": [1], // 仅 cadence === "weekly" 时提供，0=周日..6=周六',
    '    "workflowMode": "single" | "team_pipeline",',
    '    "onlyNotifyOnChange": false,',
    '    "requireApprovalOnWrite": true',
    "  },",
    '  "watcher": { // 仅当 kind === "watcher" 时提供',
    '    "folderPath": "~/Downloads",',
    '    "extensions": [".pdf"],',
    '    "recursive": false,',
    '    "globPattern": "",',
    '    "promptTemplate": "处理新文件 {{fileName}}（{{filePath}}）的具体指令"',
    "  }",
    "}",
    "",
    "可用伙伴：",
    agentLines || "（无）",
    "",
    "可用项目：",
    projectLines || "（无）",
    "",
    "可用常用流程：",
    playbookLines || "（无）",
    "",
    "已启用外部推送连接器：",
    connectorLines || "（无）",
    "",
    "已知外部会话：",
    chatLines || "（无）",
    "",
    `用户一句话描述：${prompt}`,
  ].join("\n");
}

function parseJsonFromAi(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function mergeAutomationAiOutput(
  rawText: string,
  fallback: AutomationDraft,
  ctx: AutomationDraftContext,
): AutomationDraft {
  const parsed = parseJsonFromAi(rawText);
  if (!parsed) return fallback;

  const timeZone = resolveValidTimeZone(ctx.timeZone ?? fallback.schedule?.timeZone);
  const nowMs = ctx.nowMs ?? Date.now();

  const kind: "schedule" | "watcher" =
    parsed.kind === "schedule" || parsed.kind === "watcher"
      ? parsed.kind
      : (fallback.kind === "watcher" ? "watcher" : "schedule");

  // Real entity lookup maps (strictly reject hallucinated IDs)
  const activeAgents = ctx.agents.filter((a) => !a.archived);
  const agentById = new Map(activeAgents.map((a) => [a.id, a]));
  const activeProjects = ctx.projects.filter((p) => !p.archived);
  const projectById = new Map(activeProjects.map((p) => [p.id, p]));
  const playbooks = ctx.playbooks.filter((p) => !p.kind || p.kind === "agent_prompt");
  const playbookById = new Map(playbooks.map((p) => [p.id, p]));
  const enabledConnectors = ctx.connectors.filter(
    (c) => c.binding.enabled && PUSH_PLATFORMS.has(c.endpoint.platform),
  );
  const connectorByBindingId = new Map(enabledConnectors.map((c) => [c.binding.id, c]));

  const aiAgentId = typeof parsed.targetAgentId === "string" ? parsed.targetAgentId.trim() : "";
  const resolvedAgent = (aiAgentId && agentById.get(aiAgentId))
    ?? (fallback.targetAgentId ? agentById.get(fallback.targetAgentId) : undefined);

  const aiProjectId = typeof parsed.projectId === "string" ? parsed.projectId.trim() : "";
  const resolvedProject = (aiProjectId && projectById.get(aiProjectId))
    ?? (fallback.projectId ? projectById.get(fallback.projectId) : undefined);

  const aiPlaybookId = typeof parsed.playbookId === "string" ? parsed.playbookId.trim() : "";
  const resolvedPlaybook = (aiPlaybookId && playbookById.get(aiPlaybookId))
    ?? (fallback.playbookId ? playbookById.get(fallback.playbookId) : undefined);

  const aiBindingId = typeof parsed.notifyConnectorBindingId === "string"
    ? parsed.notifyConnectorBindingId.trim()
    : "";
  const resolvedConnector = (aiBindingId && connectorByBindingId.get(aiBindingId))
    ?? (fallback.notifyConnectorBindingId ? connectorByBindingId.get(fallback.notifyConnectorBindingId) : undefined);

  let notifyExternalChatId: string | undefined;
  let notifyChannelLabel: string | undefined;

  if (resolvedConnector) {
    const platformLabel = PLATFORM_LABELS[resolvedConnector.endpoint.platform] ?? resolvedConnector.endpoint.platform;
    const endpointLinks = ctx.externalChannelLinks.filter((l) => l.endpointId === resolvedConnector.endpoint.id);
    const aiChatId = typeof parsed.notifyExternalChatId === "string" ? parsed.notifyExternalChatId.trim() : "";
    const validAiLink = aiChatId ? endpointLinks.find((l) => l.externalChatId === aiChatId) : undefined;
    const validOwnerId = aiChatId && (
      resolvedConnector.endpoint.config.ownerOpenIds?.includes(aiChatId)
      || resolvedConnector.endpoint.config.ownerCanonicalIds?.includes(aiChatId)
    );

    if (validAiLink) {
      notifyExternalChatId = validAiLink.externalChatId;
      notifyChannelLabel = `${platformLabel} · ${validAiLink.externalTitle || (validAiLink.sourceKind === "owner_dm" ? "私聊" : resolvedConnector.endpoint.label)}`;
    } else if (validOwnerId) {
      notifyExternalChatId = aiChatId;
      notifyChannelLabel = `${platformLabel} · ${resolvedConnector.endpoint.label}（私聊）`;
    } else if (resolvedConnector.endpoint.platform === "webhook") {
      notifyExternalChatId = "webhook:default";
      notifyChannelLabel = `Webhook · ${resolvedConnector.endpoint.label}`;
    } else if (
      fallback.notifyConnectorBindingId === resolvedConnector.binding.id
      && fallback.notifyExternalChatId
    ) {
      notifyExternalChatId = fallback.notifyExternalChatId;
      notifyChannelLabel = fallback.notifyChannelLabel ?? `${platformLabel} · ${resolvedConnector.endpoint.label}`;
    } else {
      notifyChannelLabel = `${platformLabel} · ${resolvedConnector.endpoint.label}`;
    }
  }

  const title = typeof parsed.title === "string" && parsed.title.trim()
    ? parsed.title.trim().slice(0, 64)
    : fallback.title;

  const warnings = fallback.warnings ? [...fallback.warnings] : [];
  if (resolvedConnector && warnings.length > 0) {
    // If AI legitimately matched a real enabled connector, drop missing-connector warnings
    for (let i = warnings.length - 1; i >= 0; i -= 1) {
      if (warnings[i]?.includes("未匹配到") && warnings[i]?.includes("连接器")) {
        warnings.splice(i, 1);
      }
    }
  }

  if (kind === "watcher") {
    const rawW = parsed.watcher && typeof parsed.watcher === "object" && !Array.isArray(parsed.watcher)
      ? (parsed.watcher as Record<string, unknown>)
      : {};
    const rawFolder = typeof rawW.folderPath === "string" && rawW.folderPath.trim()
      ? rawW.folderPath.trim()
      : "";
    const folderPath = rawFolder
      ? (rawFolder.startsWith("~/") || rawFolder.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawFolder)
        ? rawFolder
        : resolveFolderPathFromInput(rawFolder).path)
      : (fallback.watcher?.folderPath ?? "~/Downloads");

    const rawExts = Array.isArray(rawW.extensions)
      ? rawW.extensions
          .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
          .map((e) => {
            const clean = e.trim().toLowerCase().replace(/^\*/, "");
            return clean.startsWith(".") ? clean : `.${clean}`;
          })
          .filter((e) => /^\.[a-z0-9]{1,10}$/.test(e))
      : [];
    const extensions = rawExts.length > 0 ? [...new Set(rawExts)] : (fallback.watcher?.extensions ?? []);
    const recursive = typeof rawW.recursive === "boolean"
      ? rawW.recursive
      : (fallback.watcher?.recursive ?? false);
    const globPattern = typeof rawW.globPattern === "string" && rawW.globPattern.trim()
      ? rawW.globPattern.trim().slice(0, 120)
      : fallback.watcher?.globPattern;
    let promptTemplate = typeof rawW.promptTemplate === "string" && rawW.promptTemplate.trim()
      ? rawW.promptTemplate.trim().slice(0, 2000)
      : (fallback.watcher?.promptTemplate ?? `监测到新文件 {{fileName}}（路径：{{filePath}}），请自动处理：${title}`);
    if (!promptTemplate.includes("{{filePath}}") && !promptTemplate.includes("{{fileName}}")) {
      promptTemplate = `新文件：{{fileName}}（{{filePath}}）\n\n${promptTemplate}`;
    }

    const triggerLabel = formatWatcherTriggerLabel({
      folderPath,
      extensions,
      recursive,
      globPattern,
    });

    const merged: AutomationDraft = {
      kind: "watcher",
      title,
      summary: "",
      triggerLabel,
      usedAi: true,
      confidence: "high",
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(resolvedAgent ? { targetAgentId: resolvedAgent.id, targetAgentName: resolvedAgent.name } : {}),
      ...(resolvedProject ? { projectId: resolvedProject.id, projectName: resolvedProject.name } : {}),
      ...(resolvedPlaybook ? { playbookId: resolvedPlaybook.id, playbookTitle: resolvedPlaybook.slashSlug || resolvedPlaybook.title } : {}),
      ...(resolvedConnector ? { notifyConnectorBindingId: resolvedConnector.binding.id } : {}),
      ...(notifyExternalChatId ? { notifyExternalChatId } : {}),
      ...(notifyChannelLabel ? { notifyChannelLabel } : {}),
      watcher: {
        folderPath,
        extensions,
        recursive,
        ...(globPattern ? { globPattern } : {}),
        promptTemplate,
      },
    };
    merged.summary = typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 140)
      : buildAutomationSummary(merged);
    return merged;
  }

  // Schedule
  const rawS = parsed.schedule && typeof parsed.schedule === "object" && !Array.isArray(parsed.schedule)
    ? (parsed.schedule as Record<string, unknown>)
    : {};
  const cadence: TaskScheduleCadence =
    typeof rawS.cadence === "string" && VALID_CADENCES.has(rawS.cadence as TaskScheduleCadence)
      ? (rawS.cadence as TaskScheduleCadence)
      : (fallback.schedule?.cadence ?? "daily");
  const hour = typeof rawS.hour === "number" && Number.isFinite(rawS.hour) && rawS.hour >= 0 && rawS.hour <= 23
    ? Math.floor(rawS.hour)
    : (fallback.schedule?.hour ?? 9);
  const minute = typeof rawS.minute === "number" && Number.isFinite(rawS.minute) && rawS.minute >= 0 && rawS.minute <= 59
    ? Math.floor(rawS.minute)
    : (fallback.schedule?.minute ?? 0);
  const aiWeekdays = Array.isArray(rawS.weekdays)
    ? [...new Set(
        rawS.weekdays
          .filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6),
      )].sort((a, b) => a - b)
    : [];
  const weekdays = cadence === "weekly"
    ? (aiWeekdays.length > 0 ? aiWeekdays : (fallback.schedule?.weekdays ?? [1]))
    : undefined;

  const computed = computeScheduleStartsAt({
    cadence,
    hour,
    minute,
    timeZone,
    nowMs,
    weekdays,
  });

  const text = typeof rawS.text === "string" && rawS.text.trim()
    ? rawS.text.trim().slice(0, 4000)
    : (fallback.schedule?.text ?? title);
  const workflowMode: ScheduleWorkflowMode =
    rawS.workflowMode === "single" || rawS.workflowMode === "team_pipeline"
      ? rawS.workflowMode
      : (fallback.schedule?.workflowMode ?? "single");
  const onlyNotifyOnChange = typeof rawS.onlyNotifyOnChange === "boolean"
    ? rawS.onlyNotifyOnChange
    : (fallback.schedule?.onlyNotifyOnChange ?? false);
  const requireApprovalOnWrite = typeof rawS.requireApprovalOnWrite === "boolean"
    ? rawS.requireApprovalOnWrite
    : (fallback.schedule?.requireApprovalOnWrite ?? true);

  const triggerLabel = formatScheduleTriggerLabel({
    cadence,
    hour: computed.hour,
    minute: computed.minute,
    weekdays,
    startsAt: computed.startsAt,
    timeZone,
  });

  const merged: AutomationDraft = {
    kind: "schedule",
    title,
    summary: "",
    triggerLabel,
    usedAi: true,
    confidence: "high",
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(resolvedAgent ? { targetAgentId: resolvedAgent.id, targetAgentName: resolvedAgent.name } : {}),
    ...(resolvedProject ? { projectId: resolvedProject.id, projectName: resolvedProject.name } : {}),
    ...(resolvedPlaybook ? { playbookId: resolvedPlaybook.id, playbookTitle: resolvedPlaybook.slashSlug || resolvedPlaybook.title } : {}),
    ...(resolvedConnector ? { notifyConnectorBindingId: resolvedConnector.binding.id } : {}),
    ...(notifyExternalChatId ? { notifyExternalChatId } : {}),
    ...(notifyChannelLabel ? { notifyChannelLabel } : {}),
    schedule: {
      text,
      cadence,
      hour: computed.hour,
      minute: computed.minute,
      ...(weekdays ? { weekdays } : {}),
      startsAt: computed.startsAt,
      timeZone,
      workflowMode,
      onlyNotifyOnChange,
      requireApprovalOnWrite,
    },
  };
  merged.summary = typeof parsed.summary === "string" && parsed.summary.trim()
    ? parsed.summary.trim().slice(0, 140)
    : buildAutomationSummary(merged);
  return merged;
}

const FEISHU_URL_RE = /https?:\/\/[^\s)）\]>]+?(?:feishu\.cn|larksuite\.com)\/(?:base|wiki)\/[^\s)）\]>]+/i;
const SIGNAL_FLOW_STRONG_RE = /(?:多维表格|飞书表格|bitable|webhook|连线流|信号流|回写状态|写回飞书|沉淀到\s*wiki|写入\s*wiki)/i;
const SIGNAL_FLOW_EVENT_RE = /(?:盯住|实时监听|监听.*(?:飞书群|群消息|群聊)|收到.*(?:飞书|群消息|反馈).*(?:自动|立项|建任务|排查|回写))/i;
const EXPLICIT_SCHEDULE_TIME_RE = /(?:每个?(?:工作日|周[一二三四五六日天]|天|晚|早)|每天|每小时|\d{1,2}\s*[:：点]\s*\d{0,2})/;

export function extractFeishuBitableUrlFromText(prompt: string): string | undefined {
  const m = prompt.match(FEISHU_URL_RE);
  return m?.[0]?.replace(/[。，,;；]+$/, "");
}

export function tryDraftSignalFlowLocally(
  prompt: string,
  ctx: AutomationDraftContext,
): AutomationDraft | null {
  const trimmed = prompt.trim();
  const feishuUrl = extractFeishuBitableUrlFromText(trimmed) ?? ctx.feishuBitableSchema?.urlOrToken;
  const hasStrongSignalIntent = Boolean(feishuUrl) || SIGNAL_FLOW_STRONG_RE.test(trimmed);
  const hasEventSignalIntent = SIGNAL_FLOW_EVENT_RE.test(trimmed) && !EXPLICIT_SCHEDULE_TIME_RE.test(trimmed);
  if (!hasStrongSignalIntent && !hasEventSignalIntent) {
    return null;
  }

  const warnings: string[] = [];
  const activeProject = ctx.activeProjectId
    ? ctx.projects.find((p) => p.id === ctx.activeProjectId)
    : undefined;
  const matchedProject = activeProject ?? ctx.projects.find((p) => !p.archived && p.name && trimmed.includes(p.name));
  const feishuConnector = ctx.connectors.find((c) => c.endpoint.platform === "feishu" && c.endpoint.enabled);

  // 1. Source
  let source: SignalFlowRuleInput["source"];
  let triggerLabel: string;
  const schema = ctx.feishuBitableSchema;
  const schemaFieldNames = schema?.fields.map((f) => f.fieldName) ?? [];

  if (feishuUrl || /多维表格|飞书表格|bitable/i.test(trimmed)) {
    if (!feishuUrl) {
      warnings.push("可点「转手工微调」粘贴飞书多维表格链接，或直接「交给伙伴对话配置」。");
    }
    if (!feishuConnector) {
      warnings.push("尚未检测到已启用的飞书连接器，启用前请先在「外部连接」中绑定飞书。");
    }
    source = {
      kind: "feishu_bitable",
      ...(schema?.endpointId || feishuConnector?.endpoint.id ? { endpointId: schema?.endpointId ?? feishuConnector?.endpoint.id } : {}),
      urlOrToken: feishuUrl || "",
      ...(schema?.tableId ? { tableId: schema.tableId } : {}),
      ...(schema?.viewId ? { viewId: schema.viewId } : {}),
      pollIntervalSec: 180,
      seedExisting: true,
    };
    triggerLabel = schema?.title ? `飞书多维表格「${schema.title}」（每 3 分钟增量）` : "飞书多维表格（每 3 分钟增量）";
  } else if (/webhook/i.test(trimmed)) {
    source = {
      kind: "webhook",
      pathSlug: `hook-${Date.now().toString(36).slice(-5)}`,
    };
    triggerLabel = "Webhook 外部回调接入";
  } else {
    const isFeishu = /飞书/i.test(trimmed);
    const isWecom = /企微|企业微信/i.test(trimmed);
    const isDing = /钉钉/i.test(trimmed);
    const platform = isFeishu ? "feishu" : isWecom ? "wecom" : isDing ? "dingtalk" : undefined;
    source = {
      kind: "connector_event",
      ...(platform ? { platform } : {}),
      sourceKinds: ["group", "peer_dm"],
      includeNonMention: true,
      ignoreLocalBots: true,
    };
    triggerLabel = `${platform === "feishu" ? "飞书" : platform === "wecom" ? "企业微信" : platform === "dingtalk" ? "钉钉" : "外部渠道"}实时消息事件`;
  }

  // 2. Filter predicates
  const fieldPredicates: SignalFieldPredicate[] = [];
  const statusMatch = trimmed.match(/(?:状态|进度|status)\s*(?:为|是|=|==|等于)\s*[「"']?([^\s，,。；;」"']+)[」"']?/i);
  if (statusMatch?.[1]) {
    const matchedField = schemaFieldNames.find((f) => /状态|status|进度/i.test(f)) ?? "状态";
    const cleanedVal = statusMatch[1].trim().replace(/(?:的?(?:记录|问题|条目|数据|工单|缺陷|任务|消息))+$/g, "").trim();
    if (cleanedVal) {
      fieldPredicates.push({ field: matchedField, op: "eq", value: cleanedVal });
    }
  }
  const batchWindowSec = /按天|每天|汇总|聚合/i.test(trimmed) ? 3600 : /合并|聚合/i.test(trimmed) ? 300 : 0;

  // 3. Target
  const wantsWiki = /wiki|知识库|文档沉淀|沉淀知识/i.test(trimmed);
  const wantsMemory = /写入记忆|长期记忆/i.test(trimmed);
  const wantsReadonly = /只排查|只分析|仅分析|出方案|不改代码/i.test(trimmed);
  const cleanedTaskText = trimmed.replace(FEISHU_URL_RE, "").replace(/\s+/g, " ").trim();
  const target: SignalFlowRuleInput["target"] = wantsWiki
    ? {
        kind: "write_knowledge",
        destination: "project_wiki",
        ...(matchedProject ? { projectId: matchedProject.id } : {}),
        ...(cleanedTaskText ? { promptTemplate: cleanedTaskText } : {}),
        stageForReview: true,
      }
    : wantsMemory
      ? {
          kind: "write_knowledge",
          destination: "memory",
          ...(cleanedTaskText ? { promptTemplate: cleanedTaskText } : {}),
          stageForReview: false,
        }
      : {
          kind: "wake_or_create_matter",
          ...(matchedProject ? { projectId: matchedProject.id } : {}),
          ...(cleanedTaskText ? { promptTemplate: cleanedTaskText } : {}),
          ...(wantsReadonly ? { autonomyLevel: "L1_readonly" } : {}),
        };

  // 4. Staged write-back templates
  const stagedActionTemplates: StagedActionTemplate[] = [];
  if (/pr|pull\s*request|提\s*pr/i.test(trimmed)) {
    stagedActionTemplates.push({
      actionType: "git_create_pr",
      title: "推送修复分支并创建 Pull Request",
      paramsTemplate: {
        title: "fix: {{title}}",
        body: "关联外部记录：{{url}}\n\n{{summary}}",
      },
      defaultSelected: true,
    });
  }
  if (source.kind === "feishu_bitable" && /回写|写回|更新状态|改成|改为/i.test(trimmed)) {
    const targetStatusMatch = trimmed.match(/(?:改成|改为|更新为|更新成|变为)\s*[「"']?([^\s，,。；;」"']+)[」"']?/i);
    const statusField = schemaFieldNames.find((f) => /状态|status|进度/i.test(f)) ?? "状态";
    const noteField = schemaFieldNames.find((f) => /说明|结论|备注|回复|处理/i.test(f)) ?? "处理说明";
    stagedActionTemplates.push({
      actionType: "feishu_bitable_update",
      title: `回写飞书表格（${statusField} → ${targetStatusMatch?.[1] || "待验证"}）`,
      paramsTemplate: {
        urlOrToken: "{{originRef.urlOrToken}}",
        tableId: "{{originRef.tableId}}",
        recordId: "{{originRef.recordId}}",
        fields: {
          [statusField]: targetStatusMatch?.[1] || "待验证",
          [noteField]: "{{summary}}",
        },
      },
      defaultSelected: true,
    });
  }
  if (/回复群|通知提报人|回原群|群里回复/i.test(trimmed)) {
    stagedActionTemplates.push({
      actionType: "connector_reply",
      title: "回复原渠道通知处理结果",
      paramsTemplate: {
        endpointId: "{{originRef.endpointId}}",
        externalChatId: "{{originRef.externalChatId}}",
        replyToMessageId: "{{originRef.externalMessageId}}",
        text: "已完成处理：{{summary}}",
      },
      defaultSelected: true,
    });
  }

  const title = schema?.title
    ? `${schema.title} · 自动处理`
    : trimmed.replace(FEISHU_URL_RE, "").replace(/\s+/g, " ").trim().slice(0, 32) || "自动触发任务";

  const flowInput: SignalFlowRuleInput = {
    title,
    description: trimmed.slice(0, 200),
    ...(matchedProject ? { projectId: matchedProject.id } : {}),
    enabled: true,
    source,
    filter: {
      ...(fieldPredicates.length > 0 ? { fieldPredicates } : {}),
    },
    governor: {
      dedupMode: "on_change_update_linked",
      maxConcurrentActive: 2,
      maxDispatchPerRun: 5,
      dailyDispatchLimit: 30,
      cooldownSec: 0,
      batchWindowSec,
    },
    target,
    effectPolicy: {
      defaultWriteMode: "stage_for_review",
      ...(stagedActionTemplates.length > 0 ? { stagedActionTemplates } : {}),
    },
  };

  const targetSummary = target.kind === "write_knowledge"
    ? (target.destination === "project_wiki" ? "整理并存草稿写入项目 Wiki" : "提炼写入长期记忆")
    : "自动去重限流并立项/续接任务，写操作先存草稿等你收尾";

  return {
    kind: "signal_flow",
    title,
    summary: `监听${triggerLabel} → ${targetSummary}`,
    triggerLabel,
    usedAi: false,
    confidence: feishuUrl || fieldPredicates.length > 0 ? "high" : "medium",
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(matchedProject ? { projectId: matchedProject.id, projectName: matchedProject.name } : {}),
    signalFlow: flowInput,
    ...(schemaFieldNames.length > 0 ? { schemaFields: schemaFieldNames } : {}),
  };
}

export async function draftAutomationFromNaturalLanguage(
  options: DraftAutomationOptions,
): Promise<AutomationDraft> {
  const prompt = options.prompt.trim();
  const signalFlowDraft = tryDraftSignalFlowLocally(prompt, options.ctx);
  if (signalFlowDraft) {
    return signalFlowDraft;
  }
  const fallback = draftAutomationLocally(prompt, options.ctx);
  if (!prompt || !options.completeText) {
    return fallback;
  }

  try {
    const rawText = await options.completeText(
      "你是 Keyline 自动化编排专家。严格输出合法 JSON 对象，不输出 Markdown 代码块和多余说明，且所有 ID 必须严格来自给定上下文。",
      buildAutomationDraftPrompt(prompt, options.ctx),
      AbortSignal.timeout(options.timeoutMs ?? 12_000),
    );
    if (rawText && rawText.trim()) {
      return mergeAutomationAiOutput(rawText, fallback, options.ctx);
    }
  } catch {
    // Gracefully fall back to deterministic local parser
  }
  return fallback;
}
