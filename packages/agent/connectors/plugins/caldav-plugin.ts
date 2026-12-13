import { randomUUID } from "node:crypto";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

export interface CalDavEventItem {
  uid: string;
  summary: string;
  dtstart: string;
  dtend?: string;
  location?: string;
  description?: string;
}

export function parseICalendarEvents(icsText: string): CalDavEventItem[] {
  const unfolded = icsText.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  const blocks = unfolded.split(/BEGIN:VEVENT/i).slice(1);
  const events: CalDavEventItem[] = [];
  for (const rawBlock of blocks) {
    const body = rawBlock.split(/END:VEVENT/i)[0] ?? "";
    const readProp = (name: string) => {
      const re = new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, "im");
      return re.exec(body)?.[1]?.trim() ?? "";
    };
    const summary = readProp("SUMMARY");
    const dtstart = readProp("DTSTART");
    if (!summary && !dtstart) continue;
    events.push({
      uid: readProp("UID") || randomUUID(),
      summary: summary || "(未命名日程)",
      dtstart,
      ...(readProp("DTEND") ? { dtend: readProp("DTEND") } : {}),
      ...(readProp("LOCATION") ? { location: readProp("LOCATION") } : {}),
      ...(readProp("DESCRIPTION") ? { description: readProp("DESCRIPTION").replace(/\\n/g, "\n") } : {}),
    });
  }
  return events;
}

export function buildICalendarEvent(input: {
  uid?: string;
  summary: string;
  startIso: string;
  endIso: string;
  location?: string;
  description?: string;
}): { uid: string; ics: string } {
  const uid = input.uid?.trim() || `${randomUUID()}@keyline.local`;
  const fmtIcsDate = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) throw new Error(`无效时间格式：${iso}`);
    return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  };
  const escapeText = (t: string) => t.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Keyline//CalDAV Client//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${fmtIcsDate(new Date().toISOString())}`,
    `DTSTART:${fmtIcsDate(input.startIso)}`,
    `DTEND:${fmtIcsDate(input.endIso)}`,
    `SUMMARY:${escapeText(input.summary.trim() || "Keyline Event")}`,
    ...(input.location?.trim() ? [`LOCATION:${escapeText(input.location.trim())}`] : []),
    ...(input.description?.trim() ? [`DESCRIPTION:${escapeText(input.description.trim())}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ];
  return { uid, ics: lines.join("\r\n") };
}

function resolveCalDavConfig(ctx: ConnectorPluginContext): { url: string; authHeader: string } {
  const cfg = ctx.endpoint.config as Record<string, unknown>;
  const sec = ctx.secrets as Record<string, string | undefined>;
  const url = String(cfg.caldavUrl || sec.caldavUrl || "").trim();
  const username = String(cfg.caldavUsername || sec.caldavUsername || "").trim();
  const password = String(sec.caldavPassword || sec.appPassword || "").trim();
  if (!/^https?:\/\/\S+$/i.test(url) || !username || !password) {
    throw new Error("请填写合法的 CalDAV 日历地址、用户名与密码。");
  }
  const authHeader = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  return { url, authHeader };
}

export async function queryCalDavEvents(
  ctx: ConnectorPluginContext,
  daysAhead = 14,
): Promise<CalDavEventItem[]> {
  const { url, authHeader } = resolveCalDavConfig(ctx);
  const start = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const end = new Date(Date.now() + Math.max(1, daysAhead) * 86_400_000)
    .toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const xml = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="${start}" end="${end}"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;
  const resp = await fetch(url, {
    method: "REPORT",
    headers: {
      Authorization: authHeader,
      Depth: "1",
      "Content-Type": "application/xml; charset=utf-8",
    },
    body: xml,
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) throw new Error(`CalDAV REPORT 查询失败（HTTP ${resp.status}）。`);
  const body = await resp.text();
  return parseICalendarEvents(body);
}

export async function createCalDavEvent(
  ctx: ConnectorPluginContext,
  input: { summary: string; startIso: string; endIso: string; location?: string; description?: string },
): Promise<{ uid: string; href: string }> {
  const { url, authHeader } = resolveCalDavConfig(ctx);
  const { uid, ics } = buildICalendarEvent(input);
  const base = url.endsWith("/") ? url : `${url}/`;
  const href = `${base}${encodeURIComponent(uid)}.ics`;
  const resp = await fetch(href, {
    method: "PUT",
    headers: {
      Authorization: authHeader,
      "Content-Type": "text/calendar; charset=utf-8",
    },
    body: ics,
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) throw new Error(`CalDAV 写入日程失败（HTTP ${resp.status}）。`);
  return { uid, href };
}

export const caldavPlugin: ConnectorPlugin = {
  platform: "caldav",
  label: "CalDAV 日历",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["user_oauth"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: false,
      maxTextChars: 8_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    try {
      const { url, authHeader } = resolveCalDavConfig(ctx);
      const resp = await fetch(url, {
        method: "PROPFIND",
        headers: {
          Authorization: authHeader,
          Depth: "0",
          "Content-Type": "application/xml; charset=utf-8",
        },
        body: '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:displayname/></D:prop></D:propfind>',
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok && resp.status !== 207) {
        return { ok: false, message: `CalDAV 连接失败（HTTP ${resp.status}）。` };
      }
      return { ok: true, message: "CalDAV 日历服务器连接校验通过。" };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "CalDAV 校验失败。" };
    }
  },

  async poll(ctx: ConnectorPluginContext, _signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const cursor = ctx.getCursor("caldav_seen") ?? "";
    const seen = new Set(cursor.split(",").filter(Boolean));
    const items = await queryCalDavEvents(ctx, 7);
    const events: NormalizedInboundEvent[] = [];
    for (const item of items) {
      const sig = `${item.uid}:${item.dtstart}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      events.push({
        endpointId: ctx.endpoint.id,
        platform: "caldav",
        externalEventId: sig,
        externalMessageId: item.uid,
        externalChatId: "caldav:calendar",
        externalTitle: "CalDAV 日历提醒",
        sourceKind: "feed",
        senderOpenId: "caldav",
        senderName: "CalDAV",
        text: `日程：${item.summary}\n开始：${item.dtstart}${item.location ? `\n地点：${item.location}` : ""}${item.description ? `\n备注：${item.description}` : ""}`,
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
    }
    ctx.setCursor("caldav_seen", [...seen].slice(-200).join(","));
    return events;
  },

  async send(ctx: ConnectorPluginContext, _target: OutboundTarget, message: OutboundMessage) {
    const now = Date.now();
    const res = await createCalDavEvent(ctx, {
      summary: message.title || message.text.slice(0, 80),
      startIso: new Date(now + 3_600_000).toISOString(),
      endIso: new Date(now + 7_200_000).toISOString(),
      description: message.text,
    });
    return { externalMessageId: res.uid, chunksSent: 1 };
  },
};
