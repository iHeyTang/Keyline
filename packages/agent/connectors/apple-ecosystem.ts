import { execFile } from "node:child_process";

export interface AppleCalendarInfo {
  name: string;
  writable: boolean;
}

export interface AppleCalendarEvent {
  calendar: string;
  uid: string;
  summary: string;
  startDate: string;
  endDate: string;
  location?: string;
  notes?: string;
  allDay?: boolean;
}

export interface AppleReminderItem {
  list: string;
  id: string;
  name: string;
  completed: boolean;
  dueDate?: string;
  body?: string;
  priority?: number;
}

export interface AppleMailMessage {
  mailbox: string;
  account: string;
  id: string;
  subject: string;
  sender: string;
  dateReceived: string;
  read: boolean;
  excerpt?: string;
}

export function isAppleEcosystemSupported(): boolean {
  return process.platform === "darwin";
}

function runJxaJson<T>(script: string, argv: string[] = [], timeoutMs = 12_000): Promise<T> {
  if (process.platform !== "darwin") {
    return Promise.reject(new Error("Apple Calendar / Reminders / Mail 原生集成仅在 macOS 上可用。"));
  }
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script, ...argv],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || "").trim();
          reject(new Error(`调用 macOS 原生应用失败（请确认已在系统设置 → 隐私与安全性 → 自动化 中授权 Keyline）：${detail}`));
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          resolve([] as unknown as T);
          return;
        }
        try {
          resolve(JSON.parse(trimmed) as T);
        } catch {
          reject(new Error(`解析 macOS JXA 返回失败：${trimmed.slice(0, 180)}`));
        }
      },
    );
  });
}

export async function listAppleCalendars(): Promise<AppleCalendarInfo[]> {
  const script = `
function run() {
  const cal = Application("Calendar");
  const list = cal.calendars();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    out.push({ name: String(c.name()), writable: Boolean(c.writable()) });
  }
  return JSON.stringify(out);
}`;
  return runJxaJson<AppleCalendarInfo[]>(script);
}

export async function listAppleCalendarEvents(options: {
  daysAhead?: number;
  calendarName?: string;
  limit?: number;
} = {}): Promise<AppleCalendarEvent[]> {
  const days = Math.max(1, Math.min(90, Math.round(options.daysAhead ?? 7)));
  const limit = Math.max(1, Math.min(100, Math.round(options.limit ?? 30)));
  const calendarName = (options.calendarName ?? "").trim();
  const script = `
function run(argv) {
  const days = Number(argv[0]) || 7;
  const limit = Number(argv[1]) || 30;
  const targetCal = argv[2] || "";
  const cal = Application("Calendar");
  const now = new Date();
  const end = new Date(now.getTime() + days * 86400000);
  const out = [];
  const calendars = cal.calendars();
  for (let i = 0; i < calendars.length && out.length < limit; i++) {
    const c = calendars[i];
    const cname = String(c.name());
    if (targetCal && cname !== targetCal) continue;
    let events = [];
    try {
      events = c.events.whose({ _and: [{ startDate: { _greaterThanEquals: now } }, { startDate: { _lessThanEquals: end } }] })();
    } catch (e) { continue; }
    for (let j = 0; j < events.length && out.length < limit; j++) {
      const ev = events[j];
      try {
        out.push({
          calendar: cname,
          uid: String(ev.uid() || ""),
          summary: String(ev.summary() || ""),
          startDate: ev.startDate() ? ev.startDate().toISOString() : "",
          endDate: ev.endDate() ? ev.endDate().toISOString() : "",
          location: ev.location() ? String(ev.location()) : undefined,
          notes: ev.description() ? String(ev.description()).slice(0, 400) : undefined,
          allDay: Boolean(ev.alldayEvent()),
        });
      } catch (e) {}
    }
  }
  out.sort((a, b) => a.startDate.localeCompare(b.startDate));
  return JSON.stringify(out);
}`;
  return runJxaJson<AppleCalendarEvent[]>(script, [String(days), String(limit), calendarName]);
}

export async function createAppleCalendarEvent(input: {
  calendarName?: string;
  summary: string;
  startIso: string;
  endIso: string;
  location?: string;
  notes?: string;
}): Promise<{ ok: true; calendar: string; summary: string; startDate: string }> {
  const summary = input.summary.trim();
  if (!summary) throw new Error("日程标题不能为空。");
  const start = new Date(input.startIso);
  const end = new Date(input.endIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error("请提供合法的 ISO 开始与结束时间。");
  }
  const script = `
function run(argv) {
  const calName = argv[0];
  const summary = argv[1];
  const startDate = new Date(argv[2]);
  const endDate = new Date(argv[3]);
  const location = argv[4];
  const notes = argv[5];
  const app = Application("Calendar");
  let target = null;
  const calendars = app.calendars();
  for (let i = 0; i < calendars.length; i++) {
    const c = calendars[i];
    if (calName && String(c.name()) === calName && c.writable()) { target = c; break; }
    if (!target && c.writable()) target = c;
  }
  if (!target) throw new Error("未找到可写入的 Apple 日历。");
  const props = { summary, startDate, endDate };
  if (location) props.location = location;
  if (notes) props.description = notes;
  const ev = app.Event(props);
  target.events.push(ev);
  return JSON.stringify({ ok: true, calendar: String(target.name()), summary, startDate: startDate.toISOString() });
}`;
  return runJxaJson(script, [
    (input.calendarName ?? "").trim(),
    summary,
    start.toISOString(),
    end.toISOString(),
    (input.location ?? "").trim(),
    (input.notes ?? "").trim(),
  ]);
}

export async function listAppleReminders(options: {
  listName?: string;
  includeCompleted?: boolean;
  limit?: number;
} = {}): Promise<AppleReminderItem[]> {
  const limit = Math.max(1, Math.min(100, Math.round(options.limit ?? 30)));
  const script = `
function run(argv) {
  const listName = argv[0];
  const includeCompleted = argv[1] === "1";
  const limit = Number(argv[2]) || 30;
  const app = Application("Reminders");
  const lists = app.lists();
  const out = [];
  for (let i = 0; i < lists.length && out.length < limit; i++) {
    const lst = lists[i];
    const lname = String(lst.name());
    if (listName && lname !== listName) continue;
    let items = [];
    try {
      items = includeCompleted ? lst.reminders() : lst.reminders.whose({ completed: false })();
    } catch (e) { continue; }
    for (let j = 0; j < items.length && out.length < limit; j++) {
      const r = items[j];
      try {
        out.push({
          list: lname,
          id: String(r.id() || ""),
          name: String(r.name() || ""),
          completed: Boolean(r.completed()),
          dueDate: r.dueDate() ? r.dueDate().toISOString() : undefined,
          body: r.body() ? String(r.body()).slice(0, 400) : undefined,
          priority: Number(r.priority() || 0),
        });
      } catch (e) {}
    }
  }
  return JSON.stringify(out);
}`;
  return runJxaJson<AppleReminderItem[]>(script, [
    (options.listName ?? "").trim(),
    options.includeCompleted ? "1" : "0",
    String(limit),
  ]);
}

export async function createAppleReminder(input: {
  listName?: string;
  name: string;
  body?: string;
  dueIso?: string;
}): Promise<{ ok: true; list: string; name: string }> {
  const name = input.name.trim();
  if (!name) throw new Error("提醒事项标题不能为空。");
  const dueIso = input.dueIso?.trim() || "";
  if (dueIso && Number.isNaN(new Date(dueIso).getTime())) {
    throw new Error("提醒截止时间不是有效的 ISO 时间格式。");
  }
  const script = `
function run(argv) {
  const listName = argv[0];
  const name = argv[1];
  const body = argv[2];
  const dueIso = argv[3];
  const app = Application("Reminders");
  let target = null;
  const lists = app.lists();
  for (let i = 0; i < lists.length; i++) {
    if (listName && String(lists[i].name()) === listName) { target = lists[i]; break; }
  }
  if (!target) target = app.defaultList();
  const props = { name };
  if (body) props.body = body;
  if (dueIso) props.dueDate = new Date(dueIso);
  target.reminders.push(app.Reminder(props));
  return JSON.stringify({ ok: true, list: String(target.name()), name });
}`;
  return runJxaJson(script, [(input.listName ?? "").trim(), name, (input.body ?? "").trim(), dueIso]);
}

export async function searchAppleMail(options: {
  query?: string;
  unreadOnly?: boolean;
  limit?: number;
} = {}): Promise<AppleMailMessage[]> {
  const limit = Math.max(1, Math.min(50, Math.round(options.limit ?? 20)));
  const script = `
function run(argv) {
  const query = (argv[0] || "").toLowerCase();
  const unreadOnly = argv[1] === "1";
  const limit = Number(argv[2]) || 20;
  const mail = Application("Mail");
  const out = [];
  const inbox = mail.inbox();
  const msgs = unreadOnly ? inbox.messages.whose({ readStatus: false })() : inbox.messages();
  const scanLimit = Math.min(msgs.length, 150);
  for (let i = 0; i < scanLimit && out.length < limit; i++) {
    const m = msgs[i];
    try {
      const subject = String(m.subject() || "");
      const sender = String(m.sender() || "");
      if (query && !subject.toLowerCase().includes(query) && !sender.toLowerCase().includes(query)) continue;
      let excerpt = "";
      try { excerpt = String(m.content() || "").replace(/\\s+/g, " ").trim().slice(0, 260); } catch (e) {}
      out.push({
        mailbox: "INBOX",
        account: "",
        id: String(m.id() || i),
        subject,
        sender,
        dateReceived: m.dateReceived() ? m.dateReceived().toISOString() : "",
        read: Boolean(m.readStatus()),
        excerpt,
      });
    } catch (e) {}
  }
  return JSON.stringify(out);
}`;
  return runJxaJson<AppleMailMessage[]>(script, [
    (options.query ?? "").trim(),
    options.unreadOnly ? "1" : "0",
    String(limit),
  ]);
}
