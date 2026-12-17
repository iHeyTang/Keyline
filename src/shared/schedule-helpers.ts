import type { TaskSchedule, TaskScheduleCadence } from "../../packages/agent/protocol.ts";
import { isEnglish, tr } from "./i18n.ts";

export const SCHEDULE_CADENCE_LABELS: Record<TaskScheduleCadence, string> = {
  get once() { return tr("单次", "Once"); },
  get hourly() { return tr("每小时", "Hourly"); },
  get daily() { return tr("每天", "Daily"); },
  get weekdays() { return tr("工作日", "Weekdays"); },
  get weekly() { return tr("每周", "Weekly"); },
};

const WEEKDAY_LABELS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAY_LABELS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function getWeekdayLabels(): readonly [string, string, string, string, string, string, string] {
  return isEnglish() ? WEEKDAY_LABELS_EN : WEEKDAY_LABELS_ZH;
}

export const WEEKDAY_LABELS: readonly [string, string, string, string, string, string, string] = new Proxy(
  WEEKDAY_LABELS_ZH as unknown as [string, string, string, string, string, string, string],
  {
    get(_target, prop) {
      const active = getWeekdayLabels();
      const val = Reflect.get(active, prop, active);
      return typeof val === "function" ? val.bind(active) : val;
    },
    ownKeys() {
      return Reflect.ownKeys(getWeekdayLabels());
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getWeekdayLabels(), prop);
    },
  },
);

export interface ScheduleDraftTiming {
  cadence: TaskScheduleCadence;
  /** Local HH:mm string, e.g. "09:00" */
  timeOfDay: string;
  /** Local YYYY-MM-DD string (used when cadence === "once") */
  dateStr: string;
  /** 0 = Sunday .. 6 = Saturday (used when cadence === "weekly") */
  weekday: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatLocalTimeInput(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function defaultScheduleDraftTiming(now = new Date()): ScheduleDraftTiming {
  const inOneHour = new Date(now.getTime() + 60 * 60 * 1000);
  return {
    cadence: "daily",
    timeOfDay: "09:00",
    dateStr: formatLocalDateInput(inOneHour),
    weekday: now.getDay() === 0 || now.getDay() === 6 ? 1 : now.getDay(),
  };
}

export function scheduleToDraftTiming(schedule: TaskSchedule): ScheduleDraftTiming {
  const anchor = new Date(schedule.nextAt ?? schedule.startsAt);
  return {
    cadence: schedule.cadence,
    timeOfDay: formatLocalTimeInput(anchor),
    dateStr: formatLocalDateInput(anchor),
    weekday: anchor.getDay(),
  };
}

export function computeStartsAtFromDraft(
  draft: ScheduleDraftTiming,
  now = new Date(),
): number {
  const [rawH, rawM] = draft.timeOfDay.split(":");
  const hour = Math.max(0, Math.min(23, Number.isFinite(Number(rawH)) ? Number(rawH) : 9));
  const minute = Math.max(0, Math.min(59, Number.isFinite(Number(rawM)) ? Number(rawM) : 0));

  if (draft.cadence === "once") {
    const parts = draft.dateStr.split("-").map(Number);
    const candidate = parts.length === 3 && parts.every(Number.isFinite)
      ? new Date(parts[0]!, parts[1]! - 1, parts[2]!, hour, minute, 0, 0)
      : new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    if (candidate.getTime() <= now.getTime()) {
      // Push at least 1 minute into the future if selected date/time already passed
      return Math.max(now.getTime() + 60_000, candidate.getTime());
    }
    return candidate.getTime();
  }

  if (draft.cadence === "hourly") {
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      now.getHours(),
      minute,
      0,
      0,
    );
    if (candidate.getTime() <= now.getTime()) {
      candidate.setHours(candidate.getHours() + 1);
    }
    return candidate.getTime();
  }

  const candidate = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    minute,
    0,
    0,
  );

  if (draft.cadence === "daily") {
    if (candidate.getTime() <= now.getTime()) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.getTime();
  }

  if (draft.cadence === "weekdays") {
    if (candidate.getTime() <= now.getTime()) {
      candidate.setDate(candidate.getDate() + 1);
    }
    while (candidate.getDay() === 0 || candidate.getDay() === 6) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.getTime();
  }

  // weekly
  const targetDow = Math.max(0, Math.min(6, Math.round(draft.weekday)));
  let delta = (targetDow - candidate.getDay() + 7) % 7;
  if (delta === 0 && candidate.getTime() <= now.getTime()) {
    delta = 7;
  }
  candidate.setDate(candidate.getDate() + delta);
  return candidate.getTime();
}

export function describeScheduleRule(schedule: Pick<TaskSchedule, "cadence" | "startsAt" | "nextAt">): string {
  const anchor = new Date(schedule.startsAt);
  const hhmm = formatLocalTimeInput(anchor);
  switch (schedule.cadence) {
    case "hourly":
      return tr("每小时 :{min}", "Hourly at :{min}", { min: pad2(anchor.getMinutes()) });
    case "daily":
      return tr("每天 {time}", "Daily at {time}", { time: hhmm });
    case "weekdays":
      return tr("工作日 {time}", "Weekdays at {time}", { time: hhmm });
    case "weekly": {
      const dayLabel = WEEKDAY_LABELS[anchor.getDay()] ?? WEEKDAY_LABELS[1];
      return tr("每{day} {time}", "Every {day} at {time}", { day: dayLabel, time: hhmm });
    }
    case "once":
    default:
      return tr("单次 {month}/{day} {time}", "Once on {month}/{day} at {time}", {
        month: anchor.getMonth() + 1,
        day: anchor.getDate(),
        time: hhmm,
      });
  }
}

export function formatNextRunLabel(nextAt: number | undefined, now = new Date()): string {
  if (!nextAt) return tr("未启用", "Disabled");
  const target = new Date(nextAt);
  const hhmm = formatLocalTimeInput(target);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / (24 * 60 * 60 * 1000));
  if (dayDiff === 0) return tr("今天 {time}", "Today {time}", { time: hhmm });
  if (dayDiff === 1) return tr("明天 {time}", "Tomorrow {time}", { time: hhmm });
  if (dayDiff === 2) {
    return tr("后天 {time}", "{weekday} {month}/{day} {time}", {
      time: hhmm,
      weekday: WEEKDAY_LABELS[target.getDay()],
      month: target.getMonth() + 1,
      day: target.getDate(),
    });
  }
  return tr("{month}/{day} {weekday} {time}", "{weekday} {month}/{day} {time}", {
    month: target.getMonth() + 1,
    day: target.getDate(),
    weekday: WEEKDAY_LABELS[target.getDay()],
    time: hhmm,
  });
}
