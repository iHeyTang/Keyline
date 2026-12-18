import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useI18n } from "../../shared/i18n.ts";
import { resolveAgentAvatarEmoji } from "./mobile-helpers.ts";
import {
  MobileAvatar,
  MobileBottomSheet,
  PaperclipIcon,
  type MobileUploadedAttachment,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileNewTaskSheet({
  open,
  defaultProjectId,
  store,
  onClose,
  onCreated,
}: {
  open: boolean;
  defaultProjectId?: string;
  store: MobileWorkspaceStore;
  onClose: () => void;
  onCreated: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const activeAgents = store.agents.filter((a) => !a.archived);
  const activeProjects = store.projects.filter((p) => !p.archived);

  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [ownerAgentId, setOwnerAgentId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [attachments, setAttachments] = useState<MobileUploadedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setText("");
    setTitle("");
    setAttachments([]);
    const preferredAgent = store.secretaryAgentId
      && activeAgents.some((a) => a.id === store.secretaryAgentId)
      ? store.secretaryAgentId
      : activeAgents[0]?.id ?? "";
    setOwnerAgentId(preferredAgent);
    setProjectId(
      defaultProjectId && defaultProjectId !== "all" && defaultProjectId !== "unassigned"
        ? defaultProjectId
        : "",
    );
  }, [open, store.secretaryAgentId, defaultProjectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFiles = async (ev: ChangeEvent<HTMLInputElement>) => {
    const files = ev.target.files;
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const uploaded = await store.uploadFiles(files);
      setAttachments((prev) => [...prev, ...uploaded].slice(0, 6));
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("上传附件失败", "Failed to upload attachment"),
        "error",
      );
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleCreate = async () => {
    const clean = text.trim();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      const { taskId } = await store.createMatter({
        text: clean,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(ownerAgentId ? { ownerAgentId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      onClose();
      if (taskId) onCreated(taskId);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("创建任务失败", "Failed to create task"),
        "error",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const hasOnlineDesktop = store.onlineWorkstations.length > 0;

  return (
    <MobileBottomSheet
      open={open}
      tall
      title={tr("新建任务", "New Task")}
      onClose={onClose}
      footer={
        <button
          type="button"
          className="m-btn m-btn-primary m-btn-block"
          disabled={!text.trim() || submitting || uploading}
          onClick={() => { void handleCreate(); }}
        >
          {submitting ? (
            <span className="m-spinner is-sm" />
          ) : hasOnlineDesktop ? (
            tr("创建并派发执行", "Create & Dispatch")
          ) : (
            tr("保存到云端队列", "Save to Cloud Queue")
          )}
        </button>
      }
    >
      <div className="m-field">
        <label className="m-field-label" htmlFor="m-new-task-text">
          {tr("任务描述", "What should be done?")}
        </label>
        <textarea
          id="m-new-task-text"
          className="m-textarea"
          placeholder={tr(
            "直接说目标和要求，例如：帮我整理本周仓库改动并生成发版说明…",
            "Describe the goal and requirements, e.g. Summarize this week's repo changes and draft release notes…",
          )}
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={submitting}
          autoFocus
        />
      </div>

      <div className="m-field">
        <label className="m-field-label" htmlFor="m-new-task-title">
          {tr("标题（可选，留空自动生成）", "Title (optional)")}
        </label>
        <input
          id="m-new-task-title"
          type="text"
          className="m-input"
          placeholder={tr("例如：本周发版说明", "e.g., Weekly Release Notes")}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={submitting}
        />
      </div>

      {activeAgents.length > 0 && (
        <div className="m-field">
          <span className="m-field-label">{tr("负责伙伴", "Lead Partner")}</span>
          <div className="m-picker-strip">
            {activeAgents.map((ag) => (
              <button
                key={ag.id}
                type="button"
                className={`m-partner-pick-chip${ownerAgentId === ag.id ? " is-selected" : ""}`}
                onClick={() => setOwnerAgentId(ag.id)}
              >
                <MobileAvatar name={ag.name} emoji={resolveAgentAvatarEmoji(ag)} color={ag.avatar?.color} size="sm" />
                <span>{ag.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {activeProjects.length > 0 && (
        <div className="m-field">
          <span className="m-field-label">{tr("所属项目（可选）", "Project (optional)")}</span>
          <div className="m-picker-strip">
            <button
              type="button"
              className={`m-chip${projectId === "" ? " is-active" : ""}`}
              onClick={() => setProjectId("")}
            >
              {tr("不归属项目", "None")}
            </button>
            {activeProjects.map((proj) => (
              <button
                key={proj.id}
                type="button"
                className={`m-chip${projectId === proj.id ? " is-active" : ""}`}
                onClick={() => setProjectId(proj.id)}
              >
                {proj.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="m-field">
        <span className="m-field-label">{tr("附件（图片 / 文件）", "Attachments")}</span>
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => { void handleFiles(e); }} />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-sm"
            disabled={uploading || submitting}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? <span className="m-spinner is-sm" /> : <PaperclipIcon />}
            <span>{tr("添加附件", "Add File")}</span>
          </button>
          {attachments.map((att) => (
            <span key={att.cloudAttachmentId} className="m-composer-att-chip">
              <span>📎 {att.name}</span>
              <button
                type="button"
                className="m-composer-att-remove"
                aria-label={tr("移除", "Remove")}
                onClick={() => setAttachments((prev) => prev.filter((a) => a.cloudAttachmentId !== att.cloudAttachmentId))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      </div>
    </MobileBottomSheet>
  );
}
