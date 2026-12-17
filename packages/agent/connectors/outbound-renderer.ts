import { getDynamicPlatformMetadata, isExternalConnectorPlatform, type ConnectorPlatform, type OutboundMessage } from "./types.ts";
import { renderInlineBlocksForExternalText } from "../text-sanitize.ts";

export function chunkText(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (!clean) return [""];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf("\n\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) splitAt = remaining.lastIndexOf("\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) splitAt = remaining.lastIndexOf(" ", maxChars);
    if (splitAt < Math.floor(maxChars * 0.3)) splitAt = maxChars;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export interface FeishuRenderedPayload {
  msg_type: "text" | "post" | "interactive";
  content: string;
  /** Plain-text payload used as a silent resilience fallback if Feishu rejects post/interactive rendering. */
  fallbackText?: string;
}

export function hasMarkdownTable(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i += 1) {
    const header = lines[i]!.trim();
    const sep = lines[i + 1]!.trim();
    if (!header.includes("|") || !sep.includes("|")) continue;
    if (/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(sep)) {
      return true;
    }
  }
  return false;
}

export function hasRichMarkdownSyntax(text: string): boolean {
  if (!text) return false;
  if (hasMarkdownTable(text)) return true;
  if (/^\s{0,3}#{1,6}\s+\S/m.test(text)) return true;
  if (/\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~/.test(text)) return true;
  if (/(?<!\*)\*[^*\s][^*\n]*?\*(?!\*)/.test(text)) return true;
  if (/^\s*(?:[-*+]|\d+\.)\s+\S/m.test(text)) return true;
  if (/^\s*>\s+\S/m.test(text)) return true;
  if (/`[^`\n]+`|```/.test(text)) return true;
  if (/\[[^\]]+\]\(https?:\/\/[^)\s]+\)/.test(text)) return true;
  return false;
}

function buildFeishuCardPayload(content: string, title?: string): string {
  const card = {
    schema: "2.0",
    config: { wide_screen_mode: true },
    ...(title?.trim()
      ? { header: { title: { tag: "plain_text", content: title.trim().slice(0, 120) } } }
      : {}),
    body: {
      elements: [
        {
          tag: "markdown",
          content,
        },
      ],
    },
  };
  return JSON.stringify(card);
}

function buildFeishuPostMdPayload(text: string, title?: string): string {
  const zhCn: { title?: string; content: Array<Array<{ tag: "md"; text: string }>> } = {
    ...(title?.trim() ? { title: title.trim().slice(0, 120) } : {}),
    content: [[{ tag: "md", text }]],
  };
  return JSON.stringify({ zh_cn: zhCn });
}

export function renderFeishuPayloads(message: OutboundMessage): FeishuRenderedPayload[] {
  if (message.cardPayload && typeof message.cardPayload === "object") {
    return [{ msg_type: "interactive", content: JSON.stringify(message.cardPayload) }];
  }

  const validMentions = (message.mentions ?? []).filter((m) => m.openId && m.name);
  const textMentionPrefix = validMentions
    .map((m) => `<at user_id="${m.openId}">${m.name}</at>`)
    .join(" ");
  const cardMentionPrefix = validMentions
    .map((m) => `<at id=${m.openId}></at>`)
    .join(" ");

  const rawBody = renderInlineBlocksForExternalText(message.text).trim();
  const title = message.title?.trim() || "";
  const fullTextWithMentions = textMentionPrefix ? `${textMentionPrefix} ${rawBody}`.trim() : rawBody;
  const chunks = chunkText(fullTextWithMentions, 3_600);

  if (message.format === "text") {
    return chunks.map((chunk) => ({
      msg_type: "text",
      content: JSON.stringify({ text: chunk }),
    }));
  }

  if (message.format === "card" && chunks.length === 1) {
    const cardBody = cardMentionPrefix ? `${cardMentionPrefix} ${rawBody}`.trim() : rawBody;
    return [{
      msg_type: "interactive",
      content: buildFeishuCardPayload(cardBody, title),
      fallbackText: chunks[0],
    }];
  }

  return chunks.map((chunk, index) => {
    const chunkTitle = index === 0 ? title : "";
    if (hasMarkdownTable(chunk)) {
      const cardChunk = index === 0 && textMentionPrefix && cardMentionPrefix && chunk.startsWith(textMentionPrefix)
        ? `${cardMentionPrefix}${chunk.slice(textMentionPrefix.length)}`
        : chunk;
      return {
        msg_type: "interactive",
        content: buildFeishuCardPayload(cardChunk, chunkTitle),
        fallbackText: chunk,
      };
    }

    if (hasRichMarkdownSyntax(chunk) || Boolean(chunkTitle)) {
      return {
        msg_type: "post",
        content: buildFeishuPostMdPayload(chunk, chunkTitle),
        fallbackText: chunk,
      };
    }

    return {
      msg_type: "text",
      content: JSON.stringify({ text: chunk }),
    };
  });
}

export function renderDingTalkPayloads(message: OutboundMessage): Array<{
  msgtype: "markdown" | "text";
  title: string;
  body: string;
  atUserIds: string[];
}> {
  const atUserIds = (message.mentions ?? []).map((m) => m.openId).filter(Boolean);
  const mentionPrefix = (message.mentions ?? [])
    .filter((m) => m.name)
    .map((m) => `@${m.name}`)
    .join(" ");
  const cleanBody = renderInlineBlocksForExternalText(message.text).trim();
  const fullText = mentionPrefix ? `${mentionPrefix} ${cleanBody}`.trim() : cleanBody;
  const title = (message.title?.trim() || fullText.split("\n")[0]?.slice(0, 40) || "Keyline 通知").replace(/[#*`]/g, "");
  const chunks = chunkText(fullText, 1_850);
  const useMarkdown = message.format !== "text";
  return chunks.map((chunk, index) => ({
    msgtype: useMarkdown ? "markdown" : "text",
    title: chunks.length > 1 ? `${title} (${index + 1}/${chunks.length})` : title,
    body: chunk,
    atUserIds: index === 0 ? atUserIds : [],
  }));
}

export function renderRedditPayloads(message: OutboundMessage): string[] {
  const prefix = message.title?.trim() ? `**${message.title.trim()}**\n\n` : "";
  return chunkText(`${prefix}${renderInlineBlocksForExternalText(message.text).trim()}`, 9_200);
}

export function renderWeChatPayloads(message: OutboundMessage): string[] {
  const prefix = message.title?.trim() ? `${message.title.trim()}\n\n` : "";
  const raw = `${prefix}${renderInlineBlocksForExternalText(message.text).trim()}`.trim();
  // Personal WeChat renders plain text rather than Markdown — gently strip noisy heading/fence syntax
  // while keeping bullets, links, and readability intact.
  const cleaned = raw
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)");
  return chunkText(cleaned || raw, 2_000);
}

export function renderWeComPayloads(message: OutboundMessage): string[] {
  const mentionPrefix = (message.mentions ?? [])
    .filter((m) => m.name)
    .map((m) => `@${m.name}`)
    .join(" ");
  const titlePrefix = message.title?.trim() ? `**${message.title.trim()}**\n\n` : "";
  const cleanBody = renderInlineBlocksForExternalText(message.text).trim();
  const body = mentionPrefix ? `${mentionPrefix} ${cleanBody}`.trim() : cleanBody;
  return chunkText(`${titlePrefix}${body}`.trim(), 3_800);
}

export function platformDisplayName(platform: ConnectorPlatform): string {
  switch (platform) {
    case "feishu": return "飞书";
    case "dingtalk": return "钉钉";
    case "wechat": return "微信";
    case "wecom": return "企业微信";
    case "slack": return "Slack";
    case "telegram": return "Telegram";
    case "email": return "邮箱 (IMAP/SMTP)";
    case "caldav": return "CalDAV 日历";
    case "notion": return "Notion";
    case "linear": return "Linear";
    case "github": return "GitHub";
    case "reddit": return "Reddit";
    case "webhook": return "Webhook";
    default: {
      const dynamic = getDynamicPlatformMetadata(platform);
      if (dynamic) return dynamic.shortName || dynamic.name;
      return isExternalConnectorPlatform(platform) ? platform.slice(4) : String(platform);
    }
  }
}
