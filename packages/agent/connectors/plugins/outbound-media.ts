import { MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE, MAX_CONNECTOR_MEDIA_BYTES, defaultAttachmentName } from "../media-utils.ts";
import type { OutboundAttachment } from "../types.ts";

/** Validate the complete batch before any caption or attachment is sent. */
export function prepareOutboundMedia(attachments: readonly OutboundAttachment[] = []) {
  if (attachments.length > MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE) throw new Error("一次发送的附件过多，请分批发送。");
  return attachments.map(att => {
    const base64 = att.base64?.trim() ?? "";
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.length || bytes.length > MAX_CONNECTOR_MEDIA_BYTES || bytes.toString("base64") !== base64) {
      throw new Error("缺少有效附件内容或体积超限，消息未发送。请附上本地文件后重试。");
    }
    const name = defaultAttachmentName(att.kind, att.mime, att.name);
    return { bytes, name, kind: att.kind, mime: att.mime };
  });
}
export type OutboundMedia = ReturnType<typeof prepareOutboundMedia>[number];
