import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { extractLeadingMentionTokens } from "../../../packages/agent/agent-mention.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import {
  BackChevronIcon,
  CheckIcon,
  ChevronRightIcon,
  ComputerIcon,
  MobileBottomSheet,
  MobileNavBar,
  PaperclipIcon,
} from "./MobilePrimitives.tsx";
import { useMobileDraft } from "./mobile-draft.ts";
import {
  findChiefOfStaffAgent,
  mobileNewTaskDraftSlotId,
  normalizeMobileNewTaskProjectId,
} from "./mobile-helpers.ts";
import type { MobileTaskPicker } from "./mobile-navigation.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileNewTaskPage({
  defaultProjectId,
  defaultOwnerAgentId,
  defaultDeviceId,
  backLabel,
  store,
  picker,
  onOpenPicker,
  onBack,
  onCreated,
}: {
  defaultProjectId?: string;
  defaultOwnerAgentId?: string;
  defaultDeviceId?: string;
  backLabel?: string;
  store: MobileWorkspaceStore;
  picker: MobileTaskPicker | null;
  onOpenPicker: (picker: MobileTaskPicker) => void;
  onBack: () => void;
  onCreated: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const workstations = useMemo(
    () => store.workstations ?? (store.bridge?.workstation ? [store.bridge.workstation] : []),
    [store.workstations, store.bridge?.workstation],
  );
  const initialDeviceId = defaultDeviceId
    || store.bridge?.workstation?.deviceId
    || store.defaultDispatchDevice?.deviceId
    || workstations[0]?.deviceId
    || "";
  const [selectedDeviceId, setSelectedDeviceId] = useState(initialDeviceId);
  const targetDevice = useMemo(
    () => workstations.find((d) => d.deviceId === selectedDeviceId) ?? store.defaultDispatchDevice ?? store.bridge?.workstation ?? null,
    [workstations, selectedDeviceId, store.defaultDispatchDevice, store.bridge?.workstation],
  );
  const targetSummary = targetDevice ? store.deviceSummaries?.[targetDevice.deviceId] : undefined;
  const activeAgents = useMemo(() => {
    const raw = store.isAllDevicesMode && targetSummary?.agents?.length
      ? targetSummary.agents
      : store.agents;
    return raw.filter((agent) => !agent.archived);
  }, [store.isAllDevicesMode, targetSummary, store.agents]);
  const activeProjects = useMemo(() => {
    const raw = store.isAllDevicesMode && targetSummary
      ? targetSummary.projects
      : store.projects;
    return raw.filter((project) => !project.archived);
  }, [store.isAllDevicesMode, targetSummary, store.projects]);
  const chiefAgent = findChiefOfStaffAgent(activeAgents, targetSummary?.secretaryAgentId ?? store.secretaryAgentId);

  const normalizedDefaultProjectId = normalizeMobileNewTaskProjectId(defaultProjectId);
  const initialProjectId = normalizedDefaultProjectId ?? (activeProjects.length > 0 ? "auto" : "");
  const slotId = mobileNewTaskDraftSlotId(normalizedDefaultProjectId, defaultOwnerAgentId);
  const { draft, edit, setAttachments, clearSubmitted } = useMobileDraft(store.draftSlot("new", slotId));
  const {
    text,
    attachments,
    projectId = initialProjectId,
  } = draft;
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const effectiveProjectId = activeProjects.length === 0
    ? ""
    : projectId === "auto" || projectId === ""
      ? projectId
      : activeProjects.some((item) => item.id === projectId)
        ? projectId
        : "auto";
  const project = effectiveProjectId && effectiveProjectId !== "auto"
    ? activeProjects.find((item) => item.id === effectiveProjectId)
    : undefined;

  const title = tr("新建任务", "New Task");
  const targetDeviceName = targetDevice ? deviceDisplayName(targetDevice) : store.workstationName;
  const targetDeviceOnline = Boolean(targetDevice?.online);
  const projectLabel = tr("所属项目", "Project");
  const autoProjectShortLabel = tr("智能归属", "Auto-assign");
  const autoProjectLabel = tr("智能归属（自动识别）", "Auto-assign Project");
  const noProjectLabel = tr("不归属项目", "No Project");
  const resolvedProjectValue = effectiveProjectId === "auto"
    ? autoProjectShortLabel
    : (project?.name ?? noProjectLabel);

  const handleFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files?.length) return;
    setUploading(true);
    try {
      const uploaded = await store.uploadFiles(files, targetDevice?.deviceId);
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
    if (!targetDevice || !cleanText || submitting || uploading) return;
    setSubmitting(true);
    try {
      const targetProjectId = effectiveProjectId === "auto"
        ? (activeProjects.length > 0 ? "auto" : undefined)
        : project?.id;
      const hasLeadingMention = extractLeadingMentionTokens(cleanText, activeAgents).length > 0;
      const defaultOwner = chiefAgent ?? activeAgents[0];
      const { taskId } = await store.createMatter({
        text: cleanText,
        targetDeviceId: targetDevice.deviceId,
        ...(!hasLeadingMention && defaultOwner ? { ownerAgentId: defaultOwner.id } : {}),
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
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
        subtitle={targetDeviceName}
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{backLabel || tr("任务", "Tasks")}</span>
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
                placeholder={tr("描述要完成的目标和要求，输入 @ 可点名伙伴", "Describe the goal and requirements, or @mention a partner")}
                value={text}
                onChange={(event) => edit({ text: event.target.value })}
                disabled={submitting}
              />
            </div>

            {(workstations.length > 1 || activeProjects.length > 0) && (
              <div className="m-list-group">
                {workstations.length > 1 && targetDevice && (
                  <button
                    type="button"
                    className="m-list-cell"
                    aria-haspopup="dialog"
                    aria-expanded={picker === "device"}
                    disabled={submitting}
                    onClick={() => onOpenPicker("device")}
                  >
                    <span className="m-cell-body">
                      <span className="m-cell-title">{tr("执行电脑", "Target Computer")}</span>
                    </span>
                    <span className="m-cell-value">
                      <i className={targetDeviceOnline ? "m-live-dot" : "m-live-dot is-off"} style={{ marginRight: 6 }} />
                      {targetDeviceName}
                    </span>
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
                    <span className="m-cell-value" data-project-mode={effectiveProjectId || "none"}>
                      {resolvedProjectValue}
                    </span>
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
                disabled={uploading || submitting || !targetDeviceOnline}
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
            disabled={!targetDevice || !targetDeviceOnline || !text.trim() || submitting || uploading}
            aria-busy={submitting}
          >
            {submitting && <span className="m-spinner is-sm" />}
            {targetDeviceOnline
              ? workstations.length > 1
                ? tr("派发给「{name}」", "Dispatch to {name}", { name: targetDeviceName })
                : tr("创建并派发", "Create & Dispatch")
              : tr("「{name}」当前离线", "{name} is offline", { name: targetDeviceName })}
          </button>
        </footer>
      </form>

      <MobileBottomSheet open={picker === "device"} title={tr("选择执行电脑", "Choose Target Computer")} onClose={onBack}>
        <div className="m-computers">
          {workstations.map((computer) => {
            const selected = computer.deviceId === targetDevice?.deviceId;
            const summary = store.deviceSummaries?.[computer.deviceId];
            return (
              <button
                key={computer.deviceId}
                type="button"
                className="m-computer-row"
                aria-pressed={selected}
                onClick={() => {
                  setSelectedDeviceId(computer.deviceId);
                  store.setPreferredDispatchDevice(computer.deviceId);
                  setAttachments(() => []);
                  onBack();
                }}
              >
                <ComputerIcon />
                <span className="m-computer-copy">
                  <strong>{deviceDisplayName(computer)}</strong>
                  <span>
                    <i className={computer.online ? "m-live-dot" : "m-live-dot is-off"} />
                    {computer.online ? tr("在线", "Online") : tr("离线", "Offline")}
                    {computer.online && summary && summary.runningCount > 0 && tr(" · {n} 进行中", " · {n} running", { n: summary.runningCount })}
                  </span>
                </span>
                {selected && <CheckIcon />}
              </button>
            );
          })}
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet open={picker === "project"} title={tr("选择所属项目", "Choose a Project")} onClose={onBack}>
        <div className="m-list-group">
          <button
            type="button"
            className="m-list-cell"
            aria-pressed={effectiveProjectId === "auto"}
            onClick={() => {
              edit({ projectId: "auto" });
              onBack();
            }}
          >
            <span className="m-cell-body">
              <span className="m-cell-title">{autoProjectLabel}</span>
              <span className="m-cell-sub">
                {tr("根据任务内容自动识别并归属到匹配项目", "Automatically match a project from your task")}
              </span>
            </span>
            {effectiveProjectId === "auto" && <CheckIcon />}
          </button>
          {activeProjects.map((item) => {
            const selected = effectiveProjectId === item.id;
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
                  {item.description && <span className="m-cell-sub">{item.description}</span>}
                </span>
                {selected && <CheckIcon />}
              </button>
            );
          })}
          <button
            type="button"
            className="m-list-cell"
            aria-pressed={effectiveProjectId === ""}
            onClick={() => {
              edit({ projectId: "" });
              onBack();
            }}
          >
            <span className="m-cell-body">
              <span className="m-cell-title">{noProjectLabel}</span>
              <span className="m-cell-sub">
                {tr("作为独立通用任务，不绑定到具体项目", "Keep as a standalone general task")}
              </span>
            </span>
            {effectiveProjectId === "" && <CheckIcon />}
          </button>
        </div>
      </MobileBottomSheet>
    </section>
  );
}
