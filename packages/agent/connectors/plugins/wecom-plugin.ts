import { wecomApprovalCard, WeComApprovals } from "./wecom-approval.ts";
import { prepareOutboundMedia, type OutboundMedia } from "./outbound-media.ts";
import { createHash, createDecipheriv, randomUUID } from "node:crypto";
import {
  MAX_CONNECTOR_MEDIA_BYTES,
  defaultAttachmentName,
  detectMimeFromBuffer,
  isSafeHttpUrl,
  readBoundedResponseBuffer,
} from "../media-utils.ts";
import { renderWeComPayloads } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  DownloadedAttachment,
  InboundAttachment,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

export const DEFAULT_WECOM_WS_URL = "wss://openws.work.weixin.qq.com";
const HEARTBEAT_INTERVAL_MS = 30_000;
const REQUEST_ACK_TIMEOUT_MS = 12_000;
const PASSIVE_REPLY_WINDOW_MS = 4.5 * 60 * 1000;

interface WeComWsFrame {
  cmd?: string;
  headers?: { req_id?: string };
  errcode?: number;
  errmsg?: string;
  body?: Record<string, unknown>;
}

interface PendingAck {
  resolve: (frame: WeComWsFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveWeComStream {
  streamId: string;
  chatId: string;
  startedAt: number;
}

interface ActiveWeComSocketSession {
  ws: WebSocket;
  botId: string;
  botSecret: string;
  wsUrl: string;
  pendingAcks: Map<string, PendingAck>;
  approvals: WeComApprovals;
  activeStreams: Map<string, ActiveWeComStream>;
  recentReqReceivedAt: Map<string, { chatId: string; receivedAt: number }>;
}

function canRespond(session: ActiveWeComSocketSession, reqId: string, chatId: string) {
  const src = session.recentReqReceivedAt.get(reqId);
  return Boolean(src && src.chatId === chatId && Date.now() >= src.receivedAt && Date.now() - src.receivedAt < PASSIVE_REPLY_WINDOW_MS);
}

const activeSessions = new Map<string, ActiveWeComSocketSession>();

function getCredentials(ctx: ConnectorPluginContext): {
  botId: string;
  botSecret: string;
  wsUrl: string;
} {
  const botId = (ctx.secrets.botId || ctx.endpoint.externalAppId || "").trim();
  const botSecret = (ctx.secrets.botSecret || "").trim();
  const rawDomain = (ctx.endpoint.config.domain || DEFAULT_WECOM_WS_URL).trim().replace(/\/+$/, "");
  const wsUrl = rawDomain.startsWith("ws://") || rawDomain.startsWith("wss://")
    ? rawDomain
    : rawDomain.startsWith("https://")
      ? `wss://${rawDomain.slice("https://".length)}`
      : rawDomain.startsWith("http://")
        ? `ws://${rawDomain.slice("http://".length)}`
        : DEFAULT_WECOM_WS_URL;
  if (!botId || !botSecret) {
    throw new Error("企业微信智能机器人缺少 Bot ID 或 Secret。");
  }
  return { botId, botSecret, wsUrl };
}

function extractWeComBodyText(body: Record<string, unknown>): string {
  const parts: string[] = [];
  const quote = body.quote && typeof body.quote === "object" ? (body.quote as Record<string, unknown>) : null;
  if (quote) {
    const qText = (quote.text as { content?: string } | undefined)?.content?.trim();
    if (qText) parts.push(`> 引用：${qText}`);
  }

  const msgtype = String(body.msgtype ?? "text").trim().toLowerCase();
  if (msgtype === "text") {
    const content = (body.text as { content?: string } | undefined)?.content?.trim();
    if (content) parts.push(content);
  } else if (msgtype === "voice") {
    const content = (body.voice as { content?: string } | undefined)?.content?.trim();
    parts.push(content || "[语音]");
  } else if (msgtype === "image") {
    parts.push("[图片]");
  } else if (msgtype === "file") {
    const name = (body.file as { filename?: string; name?: string } | undefined)?.filename
      || (body.file as { filename?: string; name?: string } | undefined)?.name;
    parts.push(name ? `[文件: ${name}]` : "[文件]");
  } else if (msgtype === "mixed") {
    const items = (body.mixed as { msg_item?: Array<Record<string, unknown>> } | undefined)?.msg_item;
    if (Array.isArray(items)) {
      for (const item of items) {
        const itemType = String(item.msgtype ?? "").toLowerCase();
        if (itemType === "text") {
          const content = (item.text as { content?: string } | undefined)?.content?.trim();
          if (content) parts.push(content);
        } else if (itemType === "image") {
          parts.push("[图片]");
        }
      }
    }
  } else {
    const fallback = (body.text as { content?: string } | undefined)?.content?.trim()
      || (body.markdown as { content?: string } | undefined)?.content?.trim();
    if (fallback) parts.push(fallback);
  }

  return parts.join("\n").trim();
}

function extractWeComAttachments(body: Record<string, unknown>, msgId: string): InboundAttachment[] {
  const attachments: InboundAttachment[] = [];
  const msgtype = String(body.msgtype ?? "text").trim().toLowerCase();

  const pushImageObj = (imgObj: unknown) => {
    if (!imgObj || typeof imgObj !== "object") return;
    const rec = imgObj as { url?: unknown; picurl?: unknown; aeskey?: unknown };
    const url = typeof rec.url === "string" && rec.url.trim()
      ? rec.url.trim()
      : (typeof rec.picurl === "string" ? rec.picurl.trim() : "");
    const aesKey = typeof rec.aeskey === "string" ? rec.aeskey.trim() : "";
    if (!url) return;
    attachments.push({
      kind: "image",
      name: "wecom-image.jpg",
      mime: "image/jpeg",
      downloadUrl: url,
      ...(aesKey ? { aesKey } : {}),
      messageId: msgId,
    });
  };

  const pushFileObj = (fileObj: unknown) => {
    if (!fileObj || typeof fileObj !== "object") return;
    const rec = fileObj as { url?: unknown; filename?: unknown; name?: unknown; aeskey?: unknown };
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const name = (typeof rec.filename === "string" && rec.filename.trim()
      ? rec.filename.trim()
      : (typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "wecom-file"));
    const aesKey = typeof rec.aeskey === "string" ? rec.aeskey.trim() : "";
    if (!url) return;
    attachments.push({
      kind: "file",
      name,
      downloadUrl: url,
      ...(aesKey ? { aesKey } : {}),
      messageId: msgId,
    });
  };

  if (msgtype === "image") {
    pushImageObj(body.image);
  } else if (msgtype === "file") {
    pushFileObj(body.file);
  } else if (msgtype === "mixed") {
    const items = (body.mixed as { msg_item?: Array<Record<string, unknown>> } | undefined)?.msg_item;
    if (Array.isArray(items)) {
      for (const item of items) {
        const itemType = String(item.msgtype ?? "").trim().toLowerCase();
        if (itemType === "image") pushImageObj(item.image);
        else if (itemType === "file") pushFileObj(item.file);
      }
    }
  }
  return attachments;
}

export function parseWeComBotCallback(
  endpointId: string,
  frame: WeComWsFrame,
): NormalizedInboundEvent | null {
  if (frame.cmd !== "aibot_msg_callback") return null;
  const body = frame.body;
  if (!body || typeof body !== "object") return null;

  const reqId = typeof frame.headers?.req_id === "string" ? frame.headers.req_id.trim() : "";
  const msgId = String(body.msgid ?? reqId ?? "").trim() || `wecom-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const chattype = String(body.chattype ?? "single").trim().toLowerCase();
  const isGroup = chattype === "group";
  const fromObj = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : {};
  const fromUserId = String(fromObj.userid ?? body.userid ?? "").trim();
  const fromName = typeof fromObj.name === "string" && fromObj.name.trim() ? fromObj.name.trim() : undefined;
  const chatId = String(body.chatid ?? "").trim() || (!isGroup ? fromUserId : "");
  if (!chatId) return null;

  const rawText = extractWeComBodyText(body);
  const attachments = extractWeComAttachments(body, msgId);
  if (!rawText && attachments.length === 0) return null;

  // Strip leading @BotName prefix in group messages when present
  const cleanText = isGroup ? rawText.replace(/^@[^\s\u2005]+[\s\u2005]+/, "").trim() || rawText : rawText;
  const aibotid = typeof body.aibotid === "string" && body.aibotid.trim() ? body.aibotid.trim() : undefined;
  const chatName = typeof body.chatname === "string" && body.chatname.trim() ? body.chatname.trim() : undefined;
  const title = isGroup
    ? (chatName || `企业微信群 ${chatId.slice(0, 8)}`)
    : (fromName ? `企业微信 · ${fromName}` : "企业微信私聊");

  const createTimeRaw = Number(body.create_time ?? Date.now());
  const timestamp = Number.isFinite(createTimeRaw) && createTimeRaw > 0
    ? (createTimeRaw > 10_000_000_000 ? createTimeRaw : createTimeRaw * 1000)
    : Date.now();

  return {
    externalEventId: msgId,
    externalMessageId: msgId,
    platform: "wecom",
    endpointId,
    sourceKind: isGroup ? "group" : "peer_dm",
    externalChatId: chatId,
    externalTitle: title,
    ...(fromUserId ? { senderOpenId: fromUserId, senderCanonicalId: fromUserId, senderUserId: fromUserId } : {}),
    ...(fromName ? { senderName: fromName } : {}),
    senderType: "user",
    text: cleanText || "[附件]",
    ...(attachments.length > 0 ? { attachments } : {}),
    rawContent: body,
    mentions: [],
    // WeCom AI Bot pushes 1:1 messages and @-bot group messages via aibot_msg_callback
    mentionsBotSelf: true,
    mentionsAll: false,
    replyContext: {
      ...(reqId ? { wecomReqId: reqId } : {}),
      chattype: isGroup ? "group" : "single",
      chatid: chatId,
      msgid: msgId,
      ...(aibotid ? { aibotid } : {}),
    },
    timestamp,
  };
}

function sendWsFrameWithAck(
  session: ActiveWeComSocketSession,
  frame: { cmd: string; headers: { req_id: string }; body?: Record<string, unknown> },
  timeoutMs = REQUEST_ACK_TIMEOUT_MS,
): Promise<WeComWsFrame> {
  const reqId = frame.headers.req_id;
  if (session.ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("企业微信 WebSocket 长连接未处于已连接状态。"));
  }
  if (session.pendingAcks.has(reqId)) throw new Error("企微回复正在等待回执。");
  return new Promise<WeComWsFrame>((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pendingAcks.delete(reqId);
      reject(new Error(`企业微信指令 ${frame.cmd} 响应超时。`));
    }, timeoutMs);
    session.pendingAcks.set(reqId, { resolve, reject, timer });
    try {
      session.ws.send(JSON.stringify(frame));
    } catch (err) {
      clearTimeout(timer);
      session.pendingAcks.delete(reqId);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

async function acknowledged(session: ActiveWeComSocketSession, cmd: string, body: Record<string, unknown>) {
  const req_id = randomUUID();
  const result = await sendWsFrameWithAck(session, { cmd, headers: { req_id }, body });
  if (result.errcode !== 0) throw new Error(`企业微信 ${cmd} 未成功，${result.errmsg || "回执异常"}。`);
  return { id: req_id, data: result.body };
}

// WeCom's bot socket uploads original files in chunks, then sends the resulting media ID.
async function uploadWeComAttachment(session: ActiveWeComSocketSession, { bytes, kind, name }: OutboundMedia) {
  const size = 512 * 1024;
  const total_chunks = Math.ceil(bytes.length / size);
  const { data } = await acknowledged(session, "aibot_upload_media_init", {
    type: kind, filename: name, total_size: bytes.length, total_chunks,
    md5: createHash("md5").update(bytes).digest("hex"),
  });
  const upload_id = data?.upload_id;
  if (typeof upload_id !== "string" || !upload_id) throw new Error("企微附件上传初始化未返回标识。");
  for (let i = 0; i < total_chunks; i++) {
    await acknowledged(session, "aibot_upload_media_chunk", {
      upload_id, chunk_index: i, base64_data: bytes.subarray(i * size, (i + 1) * size).toString("base64"),
    });
  }
  const finished = await acknowledged(session, "aibot_upload_media_finish", { upload_id });
  const media_id = finished.data?.media_id;
  if (typeof media_id !== "string" || !media_id) throw new Error("企微未确认附件上传成功。");
  return { msgtype: kind, [kind]: { media_id } };
}

function parseRawWsFrame(data: unknown): WeComWsFrame | null {
  try {
    const text = typeof data === "string"
      ? data
      : Buffer.from(data as ArrayBuffer).toString("utf8");
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as WeComWsFrame;
    }
    return null;
  } catch {
    return null;
  }
}

export const wecomPlugin: ConnectorPlugin = {
  platform: "wecom",
  remoteCards: { approval: wecomApprovalCard },
  proactiveContext(metadata) {
    delete metadata.wecomReqId;
    return metadata;
  },
  label: "企业微信（智能机器人长连接）",
  capabilities: {
    ingestion: ["push_ws"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: true,
      maxTextChars: 3_800,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const { botId, botSecret, wsUrl } = getCredentials(ctx);
    const live = activeSessions.get(ctx.endpoint.id);
    if (
      live
      && live.ws.readyState === WebSocket.OPEN
      && live.botId === botId
      && live.botSecret === botSecret
      && live.wsUrl === wsUrl
    ) {
      return {
        ok: true,
        message: "企业微信智能机器人长连接在线正常",
        externalAppId: botId,
        externalActorId: botId,
      };
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const reqId = `verify-${randomUUID()}`;
      const timer = setTimeout(() => {
        finish(new Error("企业微信长连接鉴权超时，请检查网络或 Bot ID / Secret。"));
      }, REQUEST_ACK_TIMEOUT_MS);

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(1000, "verify complete"); } catch { /* ignore */ }
        if (err) reject(err);
        else resolve();
      };

      ws.addEventListener("open", () => {
        try {
          ws.send(JSON.stringify({
            cmd: "aibot_subscribe",
            headers: { req_id: reqId },
            body: { bot_id: botId, secret: botSecret },
          }));
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.addEventListener("message", (msgEvent) => {
        const frame = parseRawWsFrame(msgEvent.data);
        if (!frame || frame.headers?.req_id !== reqId) return;
        const errcode = frame.errcode;
        if (errcode === 0) {
          finish();
        } else {
          finish(new Error(`企业微信长连接鉴权失败（errcode=${errcode}）：${frame.errmsg || "请核对 Bot ID 与 Secret"}`));
        }
      });

      ws.addEventListener("error", () => {
        finish(new Error("无法连接到企业微信 WebSocket 网关。"));
      });

      ws.addEventListener("close", (ev) => {
        if (!settled) {
          finish(new Error(`企业微信校验连接提前关闭 (code=${ev.code})。`));
        }
      });
    });

    return {
      ok: true,
      message: "企业微信智能机器人长连接鉴权成功",
      externalAppId: botId,
      externalActorId: botId,
    };
  },

  async startStream(ctx, emit, signal) {
    const { botId, botSecret, wsUrl } = getCredentials(ctx);
    ctx.onStatus?.("connecting");

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const ws = new WebSocket(wsUrl);
      const session: ActiveWeComSocketSession = {
        ws,
        botId,
        botSecret,
        wsUrl,
        pendingAcks: new Map(),
        approvals: new WeComApprovals(),
        activeStreams: new Map(),
        recentReqReceivedAt: new Map(),
      };
      let settled = false;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      let missedHeartbeats = 0;

      const cleanup = () => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        if (activeSessions.get(ctx.endpoint.id) === session) {
          activeSessions.delete(ctx.endpoint.id);
        }
        for (const [reqId, pending] of session.pendingAcks.entries()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("企业微信长连接已断开。"));
          session.pendingAcks.delete(reqId);
        }
        session.activeStreams.clear();
        session.recentReqReceivedAt.clear();
      };

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        cleanup();
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => {
        try { ws.close(1000, "client shutdown"); } catch { /* ignore */ }
        finish();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      ws.addEventListener("open", () => {
        const subReqId = `sub-${randomUUID()}`;
        void sendWsFrameWithAck(session, {
          cmd: "aibot_subscribe",
          headers: { req_id: subReqId },
          body: { bot_id: botId, secret: botSecret },
        }).then((ack) => {
          if (settled || signal.aborted) return;
          const errcode = ack.errcode;
          if (errcode !== 0) {
            try { ws.close(1000, "subscribe failed"); } catch { /* ignore */ }
            finish(new Error(`企业微信长连接鉴权失败（errcode=${errcode}）：${ack.errmsg || "请检查 Bot ID 与 Secret"}`));
            return;
          }
          activeSessions.set(ctx.endpoint.id, session);
          ctx.onStatus?.("connected");

          heartbeatTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (missedHeartbeats >= 2) {
              try { ws.close(1000, "heartbeat timeout"); } catch { /* ignore */ }
              finish(new Error("企业微信长连接心跳超时，正在重连。"));
              return;
            }
            missedHeartbeats += 1;
            const pingReqId = `ping-${randomUUID()}`;
            void sendWsFrameWithAck(
              session,
              { cmd: "ping", headers: { req_id: pingReqId } },
              10_000,
            ).then(() => {
              missedHeartbeats = 0;
            }).catch(() => {
              // Counted by missedHeartbeats
            });
          }, HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();
        }).catch((err) => {
          try { ws.close(1000, "subscribe error"); } catch { /* ignore */ }
          finish(err instanceof Error ? err : new Error(String(err)));
        });
      });

      ws.addEventListener("message", (msgEvent) => {
        const frame = parseRawWsFrame(msgEvent.data);
        if (!frame) return;

        const reqId = typeof frame.headers?.req_id === "string" ? frame.headers.req_id.trim() : "";
        if (reqId && session.pendingAcks.has(reqId)) {
          const pending = session.pendingAcks.get(reqId)!;
          clearTimeout(pending.timer);
          session.pendingAcks.delete(reqId);
          pending.resolve(frame);
          return;
        }

        if (frame.cmd === "aibot_msg_callback") {
          const normalized = parseWeComBotCallback(ctx.endpoint.id, frame);
          if (reqId && normalized) {
            session.recentReqReceivedAt.set(reqId, { chatId: normalized.externalChatId, receivedAt: Date.now() });
            // Prune stale req_ids older than 10 minutes
            const cutoff = Date.now() - 10 * 60_000;
            for (const [k, ts] of session.recentReqReceivedAt.entries()) {
              if (ts.receivedAt < cutoff) {
                session.recentReqReceivedAt.delete(k);
                session.activeStreams.delete(k);
              }
            }
          }
          if (normalized) {
            void Promise.resolve(emit(normalized)).catch(() => { /* logged in manager */ });
          }
          return;
        }

        if (frame.cmd === "aibot_event_callback") {
          const eventType = String((frame.body?.event as { eventtype?: string } | undefined)?.eventtype ?? "").toLowerCase();
          if (eventType === "template_card_event" && reqId && frame.body && (!frame.body.aibotid || frame.body.aibotid === botId)) {
            void session.approvals.resolve(ctx, frame.body).then(body => {
              if (body) return sendWsFrameWithAck(session, { cmd: "aibot_respond_update_msg", headers: { req_id: reqId }, body });
            }).catch(() => ctx.onStatus?.("connected", "审批卡更新失败，请在 Keyline 核对审批状态。"));
          }
          if (eventType === "disconnected_event") {
            try { ws.close(1000, "replaced by another connection"); } catch { /* ignore */ }
            finish(new Error("企业微信长连接被另一处同 Bot ID 连接接管。"));
          }
        }
      });

      ws.addEventListener("error", () => {
        if (!signal.aborted) finish(new Error("企业微信 WebSocket 长连接异常。"));
      });

      ws.addEventListener("close", (ev) => {
        if (!signal.aborted) {
          finish(new Error(`企业微信长连接已断开 (code=${ev.code}${ev.reason ? `, ${ev.reason}` : ""})。`));
        } else {
          finish();
        }
      });
    });
  },

  async send(
    ctx: ConnectorPluginContext,
    target: OutboundTarget,
    message: OutboundMessage,
  ): Promise<{ externalMessageId: string; chunksSent: number }> {
    const session = activeSessions.get(ctx.endpoint.id);
    if (!session || session.ws.readyState !== WebSocket.OPEN) {
      throw new Error("企业微信长连接尚未建立，请先确认机器人处于已连接状态。");
    }

    const creds = getCredentials(ctx);
    if (session.botId !== creds.botId || session.botSecret !== creds.botSecret || session.wsUrl !== creds.wsUrl) {
      throw new Error("企微连接身份已变更，请重新连接后再发送。");
    }
    if (message.cardPayload && target.sourceKind === "owner_dm" && ctx.onCardAction && !message.attachments?.length) {
      const card = session.approvals.take(message.cardPayload, target.externalChatId);
      if (card) {
        try {
          const sent = await acknowledged(session, "aibot_send_msg", {
            chatid: target.externalChatId, msgtype: "template_card", template_card: card,
          });
          return { externalMessageId: sent.id, chunksSent: 1 };
        } catch (error) {
          session.approvals.drop(card.task_id);
          throw error;
        }
      }
    }
    const media = [];
    for (const attachment of prepareOutboundMedia(message.attachments)) {
      media.push(await uploadWeComAttachment(session, attachment));
    }
    const chunks = renderWeComPayloads(message).filter(Boolean);
    if (!media.length && !chunks.length) throw new Error("企微消息内容为空。");
    const wecomReqId = typeof target.replyContext?.wecomReqId === "string"
      ? target.replyContext.wecomReqId.trim()
      : "";
    const canUsePassiveReply = canRespond(session, wecomReqId, target.externalChatId);

    let lastMsgId = "";
    let startIndex = 0;

    if (canUsePassiveReply && chunks.length > 0) {
      session.recentReqReceivedAt.delete(wecomReqId);
      const existingStream = session.activeStreams.get(wecomReqId);
      const streamId = existingStream?.streamId || `stream-${randomUUID()}`;
      session.activeStreams.delete(wecomReqId);
      const ack = await sendWsFrameWithAck(session, {
        cmd: "aibot_respond_msg",
        headers: { req_id: wecomReqId },
        body: {
          msgtype: "stream",
          stream: {
            id: streamId,
            finish: true,
            content: chunks[0]!,
          },
        },
      });
      const errcode = ack.errcode;
      if (errcode !== 0) {
        throw new Error(`企业微信回复消息失败（errcode=${errcode}）：${ack.errmsg || "未知错误"}`);
      }
      lastMsgId = streamId;
      startIndex = 1;
    }

    for (let i = startIndex; i < chunks.length; i += 1) {
      const sendReqId = `send-${randomUUID()}`;
      const ack = await sendWsFrameWithAck(session, {
        cmd: "aibot_send_msg",
        headers: { req_id: sendReqId },
        body: {
          chatid: target.externalChatId,
          msgtype: "markdown",
          markdown: { content: chunks[i]! },
        },
      });
      const errcode = ack.errcode;
      if (errcode !== 0) {
        throw new Error(`企业微信主动发送消息失败（errcode=${errcode}）：${ack.errmsg || "未知错误"}`);
      }
      lastMsgId = sendReqId;
    }

    for (const item of media) {
      const receipt = await acknowledged(session, "aibot_send_msg", { chatid: target.externalChatId, ...item });
      lastMsgId = receipt.id;
    }
    return { externalMessageId: lastMsgId, chunksSent: chunks.length + media.length };
  },

  async downloadAttachment(
    _ctx: ConnectorPluginContext,
    attachment: InboundAttachment,
  ): Promise<DownloadedAttachment | null> {
    const url = attachment.downloadUrl?.trim();
    if (!url || !isSafeHttpUrl(url)) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return null;
      let buf = await readBoundedResponseBuffer(res, MAX_CONNECTOR_MEDIA_BYTES + 32);
      if (attachment.aesKey) {
        const key = Buffer.from(attachment.aesKey, "base64");
        if (key.length !== 32) return null;
        const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
        decipher.setAutoPadding(false);
        const decoded = Buffer.concat([decipher.update(buf), decipher.final()]);
        const pad = decoded[decoded.length - 1] ?? 0;
        if (pad < 1 || pad > 32 || !decoded.subarray(-pad).every(b => b === pad)) return null;
        buf = decoded.subarray(0, -pad);
      }
      if (buf.length === 0 || buf.length > MAX_CONNECTOR_MEDIA_BYTES) return null;
      const mime = detectMimeFromBuffer(buf, attachment.name, res.headers.get("content-type") ?? undefined, attachment.mime);
      const name = defaultAttachmentName(attachment.kind, mime, attachment.name);
      return {
        name,
        mime,
        base64: buf.toString("base64"),
        sizeBytes: buf.byteLength,
      };
    } catch {
      return null;
    }
  },

  async beginTypingIndicator(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; replyContext?: Record<string, unknown> },
  ): Promise<string | null> {
    const session = activeSessions.get(ctx.endpoint.id);
    const wecomReqId = typeof target.replyContext?.wecomReqId === "string"
      ? target.replyContext.wecomReqId.trim()
      : "";
    if (!session || session.ws.readyState !== WebSocket.OPEN || !canRespond(session, wecomReqId, target.externalChatId)) return null;

    const streamId = `stream-${randomUUID()}`;
    const ack = await sendWsFrameWithAck(session, {
      cmd: "aibot_respond_msg",
      headers: { req_id: wecomReqId },
      body: {
        msgtype: "stream",
        stream: {
          id: streamId,
          finish: false,
          content: "思考中…",
        },
      },
    });
    const errcode = ack.errcode;
    if (errcode !== 0) return null;
    session.activeStreams.set(wecomReqId, {
      streamId,
      chatId: target.externalChatId,
      startedAt: Date.now(),
    });
    return wecomReqId;
  },

  async endTypingIndicator(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; handle: string },
  ): Promise<void> {
    const session = activeSessions.get(ctx.endpoint.id);
    if (!session || session.ws.readyState !== WebSocket.OPEN) return;
    const active = session.activeStreams.get(target.handle);
    if (!active) return; // Already finished cleanly inside send()
    session.activeStreams.delete(target.handle);
    if (!canRespond(session, target.handle, target.externalChatId)) return;
    session.recentReqReceivedAt.delete(target.handle);
    await sendWsFrameWithAck(session, {
      cmd: "aibot_respond_msg",
      headers: { req_id: target.handle },
      body: {
        msgtype: "stream",
        stream: {
          id: active.streamId,
          finish: true,
          content: "已收到，等待进一步确认。",
        },
      },
    }).catch(() => {});
  },
};
