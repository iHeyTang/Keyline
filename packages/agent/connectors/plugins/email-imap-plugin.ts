import * as net from "node:net";
import * as tls from "node:tls";
import { randomUUID } from "node:crypto";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

export interface EmailEndpointConfig {
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  username: string;
  password: string;
  mailbox: string;
}

export function resolveEmailConfig(ctx: ConnectorPluginContext): EmailEndpointConfig {
  const cfg = ctx.endpoint.config as Record<string, unknown>;
  const sec = ctx.secrets as Record<string, string | undefined>;
  const imapHost = String(cfg.imapHost || sec.imapHost || "").trim();
  const smtpHost = String(cfg.smtpHost || sec.smtpHost || "").trim();
  const username = String(cfg.emailUsername || sec.emailUsername || cfg.username || "").trim();
  const password = String(sec.emailPassword || sec.appPassword || "").trim();
  if (!imapHost || !username || !password) {
    throw new Error("请填写 IMAP 服务器地址、邮箱账号与应用专用密码。");
  }
  return {
    imapHost,
    imapPort: Number(cfg.imapPort) || 993,
    imapTls: cfg.imapTls !== false,
    smtpHost: smtpHost || imapHost.replace(/^imap\./i, "smtp."),
    smtpPort: Number(cfg.smtpPort) || 465,
    smtpTls: cfg.smtpTls !== false,
    username,
    password,
    mailbox: String(cfg.mailbox || "INBOX").trim() || "INBOX",
  };
}

class LineSocket {
  private readonly socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private readonly lines: string[] = [];
  private readonly waiters: { resolve: (line: string) => void; reject: (err: Error) => void }[] = [];
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) {
          w.resolve(line);
        } else {
          this.lines.push(line);
        }
        idx = this.buffer.indexOf("\n");
      }
    });
    socket.on("error", (err) => {
      this.closedError = err;
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(err);
      }
    });
    socket.on("close", () => {
      this.closedError ??= new Error("Socket closed");
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(this.closedError);
      }
    });
  }

  readLine(timeoutMs = 10_000): Promise<string> {
    if (this.lines.length > 0) {
      return Promise.resolve(this.lines.shift()!);
    }
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (line: string) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("邮件服务器响应超时"));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  write(data: string): void {
    this.socket.write(data);
  }

  close(): void {
    try { this.socket.end(); } catch { /* ignore */ }
    try { this.socket.destroy(); } catch { /* ignore */ }
  }
}

function openMailSocket(host: string, port: number, useTls: boolean, timeoutMs = 10_000): Promise<LineSocket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`连接邮件服务器 ${host}:${port} 超时`)), timeoutMs);
    let lineSocket: LineSocket | null = null;
    const onConnected = () => {
      clearTimeout(timer);
      resolve(lineSocket!);
    };
    const sock = useTls
      ? tls.connect({ host, port, servername: host }, onConnected)
      : net.connect({ host, port }, onConnected);
    // Attach LineSocket listeners immediately so early server banners (* OK / 220) are buffered before readLine()
    lineSocket = new LineSocket(sock);
    sock.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function escapeImapQuoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function imapCommand(sock: LineSocket, tag: string, command: string): Promise<string[]> {
  sock.write(`${tag} ${command}\r\n`);
  const lines: string[] = [];
  for (let i = 0; i < 400; i += 1) {
    const line = await sock.readLine();
    lines.push(line);
    if (line.startsWith(`${tag} `)) {
      if (!line.startsWith(`${tag} OK`)) {
        throw new Error(`IMAP 命令失败 (${command.split(" ")[0]}): ${line}`);
      }
      return lines;
    }
  }
  throw new Error("IMAP 响应超出上限");
}

export interface ImapMessageSummary {
  seq: string;
  subject: string;
  from: string;
  date: string;
  messageId: string;
  snippet: string;
}

export function parseImapHeaderBlock(rawLines: readonly string[]): Omit<ImapMessageSummary, "seq"> {
  const joined = rawLines.join("\n");
  const getHeader = (name: string) => {
    const re = new RegExp(`^${name}:\\s*(.+)$`, "im");
    return re.exec(joined)?.[1]?.trim() ?? "";
  };
  return {
    subject: getHeader("Subject") || "(无主题)",
    from: getHeader("From") || "unknown",
    date: getHeader("Date"),
    messageId: getHeader("Message-ID") || randomUUID(),
    snippet: joined.slice(0, 600),
  };
}

export async function verifyImapCredentials(config: EmailEndpointConfig): Promise<{ ok: true; mailbox: string }> {
  const sock = await openMailSocket(config.imapHost, config.imapPort, config.imapTls);
  try {
    await sock.readLine(); // server greeting
    await imapCommand(sock, "A1", `LOGIN ${escapeImapQuoted(config.username)} ${escapeImapQuoted(config.password)}`);
    await imapCommand(sock, "A2", `SELECT ${escapeImapQuoted(config.mailbox)}`);
    try { await imapCommand(sock, "A3", "LOGOUT"); } catch { /* ignore */ }
    return { ok: true, mailbox: config.mailbox };
  } finally {
    sock.close();
  }
}

export async function pollImapUnseenMessages(
  config: EmailEndpointConfig,
  limit = 10,
): Promise<ImapMessageSummary[]> {
  const sock = await openMailSocket(config.imapHost, config.imapPort, config.imapTls);
  try {
    await sock.readLine();
    await imapCommand(sock, "A1", `LOGIN ${escapeImapQuoted(config.username)} ${escapeImapQuoted(config.password)}`);
    await imapCommand(sock, "A2", `SELECT ${escapeImapQuoted(config.mailbox)}`);
    const searchLines = await imapCommand(sock, "A3", "SEARCH UNSEEN");
    const searchLine = searchLines.find((l) => l.startsWith("* SEARCH")) ?? "";
    const ids = searchLine.replace("* SEARCH", "").trim().split(/\s+/).filter(Boolean).slice(-limit);
    const messages: ImapMessageSummary[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const seq = ids[i]!;
      const fetchLines = await imapCommand(
        sock,
        `F${i + 1}`,
        `FETCH ${seq} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])`,
      );
      const parsed = parseImapHeaderBlock(fetchLines);
      messages.push({ seq, ...parsed });
    }
    try { await imapCommand(sock, "A9", "LOGOUT"); } catch { /* ignore */ }
    return messages;
  } finally {
    sock.close();
  }
}

async function readSmtpReply(sock: LineSocket): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    const line = await sock.readLine();
    lines.push(line);
    if (/^\d{3} /.test(line)) {
      return { code: Number(line.slice(0, 3)), text: lines.join("\n") };
    }
  }
  throw new Error("SMTP 响应格式异常");
}

export async function sendSmtpEmail(
  config: EmailEndpointConfig,
  params: { to: string; subject: string; body: string },
): Promise<{ messageId: string }> {
  const to = params.to.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    throw new Error(`无效的收件人邮箱地址：${to}`);
  }
  const sock = await openMailSocket(config.smtpHost, config.smtpPort, config.smtpTls);
  try {
    const greet = await readSmtpReply(sock);
    if (greet.code >= 400) throw new Error(`SMTP 连接被拒绝：${greet.text}`);
    sock.write("EHLO keyline.local\r\n");
    const ehlo = await readSmtpReply(sock);
    if (ehlo.code >= 400) throw new Error(`SMTP EHLO 失败：${ehlo.text}`);

    const authPlain = Buffer.from(`\0${config.username}\0${config.password}`, "utf8").toString("base64");
    sock.write(`AUTH PLAIN ${authPlain}\r\n`);
    const authRes = await readSmtpReply(sock);
    if (authRes.code >= 400) throw new Error(`SMTP 鉴权失败：${authRes.text}`);

    sock.write(`MAIL FROM:<${config.username}>\r\n`);
    const mailRes = await readSmtpReply(sock);
    if (mailRes.code >= 400) throw new Error(`SMTP MAIL FROM 失败：${mailRes.text}`);

    sock.write(`RCPT TO:<${to}>\r\n`);
    const rcptRes = await readSmtpReply(sock);
    if (rcptRes.code >= 400) throw new Error(`SMTP RCPT TO 失败：${rcptRes.text}`);

    sock.write("DATA\r\n");
    const dataRes = await readSmtpReply(sock);
    if (dataRes.code !== 354) throw new Error(`SMTP DATA 失败：${dataRes.text}`);

    const messageId = `<${randomUUID()}@keyline.local>`;
    const safeBody = params.body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    const mime = [
      `From: ${config.username}`,
      `To: ${to}`,
      `Subject: =?UTF-8?B?${Buffer.from(params.subject || "Keyline Message", "utf8").toString("base64")}?=`,
      `Message-ID: ${messageId}`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      safeBody,
      ".",
      "",
    ].join("\r\n");
    sock.write(mime);
    const sentRes = await readSmtpReply(sock);
    if (sentRes.code >= 400) throw new Error(`SMTP 发送失败：${sentRes.text}`);

    sock.write("QUIT\r\n");
    return { messageId };
  } finally {
    sock.close();
  }
}

export const emailImapPlugin: ConnectorPlugin = {
  platform: "email",
  label: "通用邮箱 (IMAP/SMTP)",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["user_oauth"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: false,
      maxTextChars: 32_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    try {
      const cfg = resolveEmailConfig(ctx);
      const res = await verifyImapCredentials(cfg);
      return {
        ok: true,
        message: `已成功连接 IMAP 邮箱 ${cfg.username}（收件箱：${res.mailbox}）。`,
        externalActorId: cfg.username,
        externalActorName: cfg.username,
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "邮箱连接校验失败。" };
    }
  },

  async poll(ctx: ConnectorPluginContext, _signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const cfg = resolveEmailConfig(ctx);
    const cursor = ctx.getCursor("email_seen") ?? "";
    const seen = new Set(cursor.split(",").filter(Boolean));
    const unseen = await pollImapUnseenMessages(cfg, 10);
    const events: NormalizedInboundEvent[] = [];
    for (const msg of unseen) {
      if (seen.has(msg.messageId)) continue;
      seen.add(msg.messageId);
      const emailMatch = /<([^>]+)>/.exec(msg.from)?.[1] ?? msg.from;
      events.push({
        endpointId: ctx.endpoint.id,
        platform: "email",
        externalEventId: msg.messageId,
        externalMessageId: msg.messageId,
        externalChatId: emailMatch,
        externalTitle: `${msg.subject} (${emailMatch})`,
        sourceKind: "peer_dm",
        senderOpenId: emailMatch,
        senderName: msg.from,
        text: `主题：${msg.subject}\n发件人：${msg.from}\n时间：${msg.date}\n\n${msg.snippet}`,
        mentions: [],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      });
    }
    ctx.setCursor("email_seen", [...seen].slice(-200).join(","));
    return events;
  },

  async send(ctx: ConnectorPluginContext, target: OutboundTarget, message: OutboundMessage) {
    const cfg = resolveEmailConfig(ctx);
    const res = await sendSmtpEmail(cfg, {
      to: target.externalChatId,
      subject: message.title || "来自 Keyline 伙伴的邮件回复",
      body: message.text,
    });
    return { externalMessageId: res.messageId, chunksSent: 1 };
  },
};
