import { useRef, useState, type ChangeEvent } from "react";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { useI18n } from "../../shared/i18n.ts";
import {
  BackChevronIcon,
  CheckIcon,
  ChevronRightIcon,
  MobileBottomSheet,
  MobileNavBar,
  PaperclipIcon,
} from "./MobilePrimitives.tsx";
import { useMobileDraft } from "./mobile-draft.ts";
import { normalizeMobileNewTaskProjectId } from "./mobile-helpers.ts";
import type { MobileTaskPicker } from "./mobile-navigation.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileNewTaskPage({
  defaultProjectId,
  store,
  picker,
  onOpenPicker,
  onBack,
  onCreated,
}: {
  defaultProjectId?: string;
  store: MobileWorkspaceStore;
  picker: MobileTaskPicker | null;
  onOpenPicker: (picker: MobileTaskPicker) => void;
  onBack: () => void;
  onCreated: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const activeAgents = store.agents.filter((agent) => !agent.archived);
  const activeProjects = store.projects.filter((project) => !project.archived);
  const normalizedDefaultProjectId = normalizeMobileNewTaskProjectId(defaultProjectId);
  const { draft, edit, setAttachments, clearSubmitted } = useMobileDraft(store.draftSlot("new", normalizedDefaultProjectId ?? ""));
  const { text, attachments, ownerAgentId, projectId = normalizedDefaultProjectId } = draft;
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const owner = activeAgents.find((agent) => agent.id === ownerAgentId)
    ?? activeAgents.find((agent) => agent.id === store.secretaryAgentId)
    ?? activeAgents[0];
  const project = activeProjects.find((item) => item.id === projectId);
  const title = tr("新建任务", "New Task");
  const ownerLabel = tr("负责伙伴", "Lead Partner");
  const projectLabel = tr("所属项目", "Project");
  const noProjectLabel = tr("不归属项目", "No Project");

  const handleFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files?.length) return;
    setUploading(true);
    try {
      const uploaded = await store.uploadFiles(files);
      setAttachments((previous) => [...previous, ...uploaded].slice(0, 6));
    } catch (error) {
      store.showToast(
        error instanceof Error ? error.message : tr("上传附件失败", "Failed to upload attachment"),
        "error",
      );
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleCreate = async () => {
    const cleanText = text.trim();
    if (!store.bridge.workstation || !cleanText || submitting || uploading) return;
    setSubmitting(true);
    try {
      const { taskId } = await store.createMatter({
        text: cleanText,
        ...(owner ? { ownerAgentId: owner.id } : {}),
        ...(project ? { projectId: project.id } : {}),
        ...(attachments.length ? { attachments } : {}),
      });
      clearSubmitted();
      onCreated(taskId);
    } catch (error) {
      store.showToast(
        error instanceof Error ? error.message : tr("创建任务失败", "Failed to create task"),
        "error",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="m-pushed-page" aria-label={title}>
      <MobileNavBar
        title={title}
        subtitle={store.workstationName}
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{tr("任务", "Tasks")}</span>
          </button>
        }
      />
      <form
        className="m-new-task-form"
        inert={picker !== null}
        onSubmit={(event) => {
          event.preventDefault();
          void handleCreate();
        }}
      >
        <div className="m-scroll">
          <div className="m-scroll-pad">
            <div className="m-field">
              <label className="m-field-label" htmlFor="m-new-task-text">
                {tr("任务描述", "Task Description")}
              </label>
              <textarea
                id="m-new-task-text"
                className="m-textarea"
                placeholder={tr("描述要完成的目标和要求", "Describe the goal and requirements")}
                value={text}
                onChange={(event) => edit({ text: event.target.value })}
                disabled={submitting}
              />
            </div>

            {(owner || activeProjects.length > 0) && (
              <div className="m-list-group">
                {owner && (
                  <button
                    type="button"
                    className="m-list-cell"
                    aria-haspopup="dialog"
                    aria-expanded={picker === "partner"}
                    disabled={submitting}
                    onClick={() => onOpenPicker("partner")}
                  >
                    <span className="m-cell-body">
                      <span className="m-cell-title">{ownerLabel}</span>
                    </span>
                    <PartnerAvatar agent={owner} size="xs" />
                    <span className="m-cell-value">{owner.name}</span>
                    <ChevronRightIcon />
                  </button>
                )}
                {activeProjects.length > 0 && (
                  <button
                    type="button"
                    className="m-list-cell"
                    aria-haspopup="dialog"
                    aria-expanded={picker === "project"}
                    disabled={submitting}
                    onClick={() => onOpenPicker("project")}
                  >
                    <span className="m-cell-body">
                      <span className="m-cell-title">{projectLabel}</span>
                    </span>
                    <span className="m-cell-value">{project?.name ?? noProjectLabel}</span>
                    <ChevronRightIcon />
                  </button>
                )}
              </div>
            )}

            <div className="m-new-task-attachments">
              <input ref={fileRef} type="file" multiple hidden onChange={(event) => { void handleFiles(event); }} />
              <button
                type="button"
                className="m-btn m-btn-secondary m-btn-sm"
                disabled={uploading || submitting}
                onClick={() => fileRef.current?.click()}
              >
                {uploading ? <span className="m-spinner is-sm" /> : <PaperclipIcon />}
                <span>{tr("添加附件", "Add File")}</span>
              </button>
              {attachments.map((attachment) => (
                <span key={attachment.stagedAttachmentId} className="m-composer-att-chip">
                  <span>{attachment.name}</span>
                  <button
                    type="button"
                    className="m-composer-att-remove"
                    aria-label={tr("移除 {name}", "Remove {name}", { name: attachment.name })}
                    disabled={submitting}
                    onClick={() => setAttachments((previous) => previous.filter(
                      (item) => item.stagedAttachmentId !== attachment.stagedAttachmentId,
                    ))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        </div>
        <footer className="m-new-task-footer">
          <button
            type="submit"
            className="m-btn m-btn-primary m-btn-block"
            disabled={!store.bridge.workstation || !text.trim() || submitting || uploading}
            aria-busy={submitting}
          >
            {submitting && <span className="m-spinner is-sm" />}
            {store.workstationOnline
              ? tr("创建并派发", "Create & Dispatch")
              : store.computerLabel && store.computerLabel.length <= 12
                ? tr("排队，等「{name}」上线", "Queue for {name}", { name: store.computerLabel })
                : tr("排队，等待这台电脑上线", "Queue until this computer is online")}
          </button>
        </footer>
      </form>

      <MobileBottomSheet
        open={picker === "partner"}
        title={tr("选择负责伙伴", "Choose a Lead Partner")}
        onClose={onBack}
      >
        <div className="m-list-group">
          {activeAgents.map((agent) => {
            const selected = owner?.id === agent.id;
            const role = agent.roleTitle || agent.description;
            return (
              <button
                key={agent.id}
                type="button"
                className="m-list-cell"
                aria-pressed={selected}
                onClick={() => {
                  edit({ ownerAgentId: agent.id });
                  onBack();
                }}
              >
                <PartnerAvatar agent={agent} size="sm" />
                <span className="m-cell-body">
                  <span className="m-cell-title">{agent.name}</span>
                  {role && <span className="m-cell-sub">{role}</span>}
                </span>
                {selected && <CheckIcon />}
              </button>
            );
          })}
        </div>
      </MobileBottomSheet>
      <MobileBottomSheet open={picker === "project"} title={tr("选择所属项目", "Choose a Project")} onClose={onBack}>
        <div className="m-list-group">
          {[{ id: "", name: noProjectLabel }, ...activeProjects].map((item) => {
            const selected = (project?.id ?? "") === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className="m-list-cell"
                aria-pressed={selected}
                onClick={() => {
                  edit({ projectId: item.id });
                  onBack();
                }}
              >
                <span className="m-cell-body">
                  <span className="m-cell-title">{item.name}</span>
                </span>
                {selected && <CheckIcon />}
              </button>
            );
          })}
        </div>
      </MobileBottomSheet>
    </section>
  );
}
