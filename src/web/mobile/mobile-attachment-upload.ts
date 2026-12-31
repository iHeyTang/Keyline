import { useRef, useState } from "react";
import { useNotice } from "../../shared/FloatingNotice.tsx";
import { useI18n } from "../../shared/i18n.ts";
import type { MobileUploadedAttachment } from "./MobilePrimitives.tsx";

export const MOBILE_ATTACHMENT_LIMIT = 6;

export function useMobileAttachmentUpload({
  attachmentCount,
  upload,
  onUploaded,
}: {
  attachmentCount: number;
  upload: (files: File[]) => Promise<MobileUploadedAttachment[]>;
  onUploaded: (files: MobileUploadedAttachment[]) => void;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  const pending = useRef(false);
  const [uploading, setUploading] = useState(false);
  const remaining = Math.max(0, MOBILE_ATTACHMENT_LIMIT - attachmentCount);
  const handleFiles = async (files: File[]) => {
    if (pending.current || files.length === 0) return;
    const accepted = files.slice(0, remaining);
    if (accepted.length < files.length) {
      showNotice(tr("每条最多添加 {limit} 个附件，已跳过 {count} 个。", "Up to {limit} attachments per message. Skipped {count}.", {
        limit: MOBILE_ATTACHMENT_LIMIT,
        count: files.length - accepted.length,
      }), { tone: "info" });
    }
    if (!accepted.length) return;
    pending.current = true;
    setUploading(true);
    try {
      const uploaded = await upload(accepted);
      if (uploaded.length) onUploaded(uploaded);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : tr("上传附件失败", "Failed to upload attachments"), { tone: "error" });
    } finally {
      pending.current = false;
      setUploading(false);
    }
  };
  return { uploading, handleFiles, remaining };
}
