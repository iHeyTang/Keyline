import { useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { extractLeadingMentionTokens } from "../../../packages/agent/agent-mention.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import {
  BackChevronIcon,
  CheckIcon,
  ChevronDownIcon,
  ComputerIcon,
  MicIcon,
  MobileBottomSheet,
  MobileNavBar,
  PaperclipIcon,
  SendArrowIcon,
} from "./MobilePrimitives.tsx";
import { useMobileCloudVoice } from "./useMobileCloudVoice.ts";
import { useMobileDraft } from "./mobile-draft.ts";
import {
  findChiefOfStaffAgent,
  mobileNewTaskDraftSlotId,
  normalizeMobileNewTaskProjectId,
} from "./mobile-helpers.ts";
import type { MobileTaskPicker } from "./mobile-navigation.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

interface MobileNewTaskComposerProps {
  defaultProjectId?: string;
  defaultOwnerAgentId?: string;
  defaultDeviceId?: string;
  store: MobileWorkspaceStore;
  picker?: MobileTaskPicker | null;
  onOpenPicker?: (picker: MobileTaskPicker | null) => void;
  onClose: () => void;
  onCreated: (taskId: string) => void;
  presentation: "sheet" | "page";
  autoFocus?: boolean;
}

function ProjectHashIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
      <path d="M6.2 2.8 4.8 13.2M11.2 2.8 9.8 13.2M3 6.2h10.2M2.4 10h10.2" />
    </svg>
  );
}

function MobileNewTaskComposer({
  defaultProjectId,
  defaultOwnerAgentId,
  defaultDeviceId,
  store,
  picker: controlledPicker,
  onOpenPicker,
  onClose,
  onCreated,
  presentation,
  autoFocus = false,
}: MobileNewTaskComposerProps) {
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
  const [internalPicker, setInternalPicker] = useState<MobileTaskPicker | null>(null);

  useEffect(() => {
    if (defaultDeviceId) setSelectedDeviceId(defaultDeviceId);
  }, [defaultDeviceId]);

  const activePicker = controlledPicker !== undefined ? controlledPicker : internalPicker;
  const setPicker = (next: MobileTaskPicker | null) => {
    if (onOpenPicker) onOpenPicker(next);
    if (controlledPicker === undefined) setInternalPicker(next);
  };
  const togglePicker = (kind: MobileTaskPicker) => {
    setPicker(activePicker === kind ? null : kind);
  };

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
  const [selectedRuntimeProviderId, setSelectedRuntimeProviderId] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  textRef.current = text;

  const voice = useMobileCloudVoice({
    getCurrentText: () => textRef.current,
    onTextChange: (nextText) => edit({ text: nextText }),
    transcribeAudio: store.transcribeAudio,
    onNotice: (message, tone) => store.showToast(message, tone === "error" ? "error" : "info"),
    onTranscribed: () => {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        const len = el.value.length;
        try {
          el.setSelectionRange(len, len);
        } catch {
          // ignore
        }
      });
    },
    disabled: submitting,
  });

  const selectableProviders = useMemo(() => {
    const list = (store.providers ?? []).filter((p) => p.available !== false);
    return list.length > 0 ? list : (store.providers ?? []);
  }, [store.providers]);
  const selectedRuntimeProvider = useMemo(
    () => selectableProviders.find((p) => p.id === selectedRuntimeProviderId),
    [selectableProviders, selectedRuntimeProviderId],
  );
  const defaultRuntimeProvider = useMemo(() => {
    const defaultId = chiefAgent?.runtimeProviderId ?? activeAgents[0]?.runtimeProviderId;
    return selectableProviders.find((p) => p.id === defaultId) ?? selectableProviders[0];
  }, [selectableProviders, chiefAgent, activeAgents]);

  useEffect(() => {
    if (!autoFocus) return;
    const el = textareaRef.current;
    if (!el || document.activeElement === el) return;
    el.focus({ preventScroll: true });
    const len = el.value.length;
    if (len > 0) {
      try {
        el.setSelectionRange(len, len);
      } catch {
        // ignore on unsupported inputs
      }
    }
  }, [autoFocus]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 92), 210)}px`;
  }, [text]);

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

  const targetDeviceName = targetDevice ? deviceDisplayName(targetDevice) : store.workstationName;
  const targetDeviceOnline = Boolean(targetDevice?.online);
  const autoProjectShortLabel = tr("智能归属", "Auto-assign");
  const autoProjectLabel = tr("智能归属（自动识别）", "Auto-assign Space");
  const noProjectLabel = tr("不归属空间", "No Space");
  const resolvedProjectValue = effectiveProjectId === "auto"
    ? autoProjectShortLabel
    : (project?.name ?? noProjectLabel);

  const canSend = Boolean(targetDevice && targetDeviceOnline && text.trim() && !submitting && !uploading && !voice.isBusy);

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
    if (!targetDevice || !targetDeviceOnline || !cleanText || submitting || uploading) return;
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
        ...(selectedRuntimeProviderId ? { runtimeProviderId: selectedRuntimeProviderId } : {}),
        ...(attachments.length ? { attachments } : {}),
      });
      setSelectedRuntimeProviderId("");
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

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSend) {
      event.preventDefault();
      void handleCreate();
    }
  };

  return (
    <>
      <input ref={fileRef} type="file" multiple hidden onChange={(event) => { void handleFiles(event); }} />
      <form
        className={`m-compose-form${presentation === "page" ? " is-page" : ""}`}
        onSubmit={(event) => {
          event.preventDefault();
          void handleCreate();
        }}
      >
      {presentation === "sheet" && (
        <div className="m-compose-head">
          <div className="m-compose-head-left">
            {workstations.length > 1 && targetDevice ? (
              <button
                type="button"
                className={`m-compose-target-pill${activePicker === "device" ? " is-open" : ""}`}
                aria-haspopup="listbox"
                aria-expanded={activePicker === "device"}
                disabled={submitting}
                onClick={() => togglePicker("device")}
              >
                <i className={targetDeviceOnline ? "m-live-dot" : "m-live-dot is-off"} />
                <span className="m-compose-target-name">{targetDeviceName}</span>
                <ChevronDownIcon />
              </button>
            ) : (
              <span className="m-compose-target-pill is-static">
                <i className={targetDeviceOnline ? "m-live-dot" : "m-live-dot is-off"} />
                <span className="m-compose-target-name">{targetDeviceName || tr("新建任务", "New Task")}</span>
              </span>
            )}
          </div>
          <button
            type="button"
            className="m-sheet-close"
            aria-label={tr("关闭", "Close")}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      )}

      {presentation === "page" && workstations.length > 1 && targetDevice && (
        <div className="m-compose-page-target">
          <button
            type="button"
            className={`m-compose-target-pill${activePicker === "device" ? " is-open" : ""}`}
            aria-haspopup="listbox"
            aria-expanded={activePicker === "device"}
            disabled={submitting}
            onClick={() => togglePicker("device")}
          >
            <i className={targetDeviceOnline ? "m-live-dot" : "m-live-dot is-off"} />
            <span className="m-compose-target-name">{targetDeviceName}</span>
            <ChevronDownIcon />
          </button>
        </div>
      )}

      <div className="m-compose-body">
        <textarea
          ref={textareaRef}
          id="m-new-task-text"
          className="m-compose-textarea"
          aria-label={tr("任务描述", "Task Description")}
          placeholder={tr("说说想推进什么任务…", "What would you like to get done?")}
          value={text}
          onChange={(event) => edit({ text: event.target.value })}
          onKeyDown={handleKeyDown}
          disabled={submitting}
          autoFocus={autoFocus}
          enterKeyHint="send"
          rows={3}
        />

        {attachments.length > 0 && (
          <div className="m-compose-attachments">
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
        )}

        {targetDevice && !targetDeviceOnline && (
          <div className="m-compose-offline-hint" role="status">
            {workstations.length > 1
              ? tr("「{name}」当前离线，请切换一台在线电脑", "{name} is offline. Switch to an online computer.", { name: targetDeviceName })
              : tr("「{name}」当前离线，打开桌面端 Keyline 后即可派发", "{name} is offline. Open Keyline Desktop to dispatch.", { name: targetDeviceName })}
          </div>
        )}
      </div>

      {activePicker === "device" && (
        <div className="m-compose-tray" role="listbox" aria-label={tr("选择执行电脑", "Choose Target Computer")}>
          <div className="m-compose-tray-head">
            <span>{tr("执行电脑", "Target Computer")}</span>
            <button type="button" className="m-compose-tray-done" onClick={() => setPicker(null)}>
              {tr("收起", "Done")}
            </button>
          </div>
          <div className="m-compose-tray-list">
            {workstations.map((computer) => {
              const selected = computer.deviceId === targetDevice?.deviceId;
              const summary = store.deviceSummaries?.[computer.deviceId];
              return (
                <button
                  key={computer.deviceId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`m-compose-tray-row${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    if (computer.deviceId !== targetDevice?.deviceId) {
                      setSelectedDeviceId(computer.deviceId);
                      store.setPreferredDispatchDevice?.(computer.deviceId);
                      setAttachments(() => []);
                    }
                    setPicker(null);
                  }}
                >
                  <ComputerIcon />
                  <span className="m-compose-tray-copy">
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
        </div>
      )}

      {activePicker === "project" && activeProjects.length > 0 && (
        <div className="m-compose-tray" role="listbox" aria-label={tr("选择所属空间", "Choose a Space")}>
          <div className="m-compose-tray-head">
            <span>{tr("所属空间", "Space")}</span>
            <button type="button" className="m-compose-tray-done" onClick={() => setPicker(null)}>
              {tr("收起", "Done")}
            </button>
          </div>
          <div className="m-compose-tray-list">
            <button
              type="button"
              role="option"
              aria-selected={effectiveProjectId === "auto"}
              className={`m-compose-tray-row${effectiveProjectId === "auto" ? " is-selected" : ""}`}
              onClick={() => {
                edit({ projectId: "auto" });
                setPicker(null);
              }}
            >
              <span className="m-compose-tray-copy">
                <strong>{autoProjectLabel}</strong>
                <span>{tr("自动识别并归属到匹配空间", "Auto-match a space from your task")}</span>
              </span>
              {effectiveProjectId === "auto" && <CheckIcon />}
            </button>
            {activeProjects.map((item) => {
              const selected = effectiveProjectId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`m-compose-tray-row${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    edit({ projectId: item.id });
                    setPicker(null);
                  }}
                >
                  <span className="m-compose-tray-copy">
                    <strong>{item.name}</strong>
                    {item.description && <span>{item.description}</span>}
                  </span>
                  {selected && <CheckIcon />}
                </button>
              );
            })}
            <button
              type="button"
              role="option"
              aria-selected={effectiveProjectId === ""}
              className={`m-compose-tray-row${effectiveProjectId === "" ? " is-selected" : ""}`}
              onClick={() => {
                edit({ projectId: "" });
                setPicker(null);
              }}
            >
              <span className="m-compose-tray-copy">
                <strong>{noProjectLabel}</strong>
                <span>{tr("作为独立通用任务，不绑定空间", "Keep as a standalone general task")}</span>
              </span>
              {effectiveProjectId === "" && <CheckIcon />}
            </button>
          </div>
        </div>
      )}

      {activePicker === "runtime" && selectableProviders.length > 0 && (
        <div className="m-compose-tray" role="listbox" aria-label={tr("选择执行引擎", "Choose Runtime Engine")}>
          <div className="m-compose-tray-head">
            <span>{tr("执行引擎", "Runtime Engine")}</span>
            <button type="button" className="m-compose-tray-done" onClick={() => setPicker(null)}>
              {tr("收起", "Done")}
            </button>
          </div>
          <div className="m-compose-tray-list">
            <button
              type="button"
              role="option"
              aria-selected={!selectedRuntimeProviderId}
              className={`m-compose-tray-row${!selectedRuntimeProviderId ? " is-selected" : ""}`}
              onClick={() => {
                setSelectedRuntimeProviderId("");
                setPicker(null);
              }}
            >
              <span className="m-compose-tray-copy">
                <strong>{tr("跟随默认引擎", "Follow Default Engine")}</strong>
                <span>{defaultRuntimeProvider?.name ?? tr("跟随空间或全局主力", "Follow Space or global primary")}</span>
              </span>
              {!selectedRuntimeProviderId && <CheckIcon />}
            </button>
            {selectableProviders.map((prov) => {
              const selected = selectedRuntimeProviderId === prov.id;
              return (
                <button
                  key={prov.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`m-compose-tray-row${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    setSelectedRuntimeProviderId(prov.id);
                    setPicker(null);
                  }}
                >
                  <span className="m-compose-tray-copy">
                    <strong>{prov.name}</strong>
                    {prov.defaultModel && <span>{prov.defaultModel}</span>}
                  </span>
                  {selected && <CheckIcon />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <footer className={`m-compose-toolbar${voice.isRecording ? " is-recording" : ""}${voice.isTranscribing ? " is-transcribing" : ""}`}>
        {voice.isRecording ? (
          <div className="m-composer-voice-bar" role="status" aria-live="polite">
            <button
              type="button"
              className="m-voice-cancel-btn"
              aria-label={tr("取消录音", "Cancel recording")}
              onClick={voice.cancel}
            >
              ×
            </button>
            <div className="m-voice-status">
              <span className="m-voice-dot" aria-hidden="true" />
              <span className="m-voice-label">{tr("正在录音", "Recording")}</span>
              <span className="m-voice-timer">{voice.formattedDuration}</span>
            </div>
            <button
              type="button"
              className="m-voice-confirm-btn"
              aria-label={tr("结束并转文字", "Stop and transcribe")}
              onClick={voice.stop}
            >
              <CheckIcon />
              <span>{tr("转文字", "Transcribe")}</span>
            </button>
          </div>
        ) : voice.isTranscribing ? (
          <div className="m-composer-voice-bar is-transcribing" role="status" aria-live="polite">
            <span className="m-spinner is-sm" />
            <span className="m-voice-label">{tr("正在转写语音…", "Transcribing voice…")}</span>
          </div>
        ) : (
          <>
            <div className="m-compose-toolbar-left">
              <button
                type="button"
                className={`m-compose-icon-btn${attachments.length > 0 ? " has-badge" : ""}`}
                aria-label={tr("添加附件", "Add File")}
                disabled={uploading || submitting || !targetDeviceOnline}
                onClick={() => fileRef.current?.click()}
              >
                {uploading ? <span className="m-spinner is-sm" /> : <PaperclipIcon />}
                {attachments.length > 0 && <span className="m-compose-att-count">{attachments.length}</span>}
              </button>

              {activeProjects.length > 0 && (
                <button
                  type="button"
                  className={`m-compose-project-pill${activePicker === "project" ? " is-open" : ""}${effectiveProjectId && effectiveProjectId !== "auto" ? " is-specific" : ""}`}
                  aria-haspopup="listbox"
                  aria-expanded={activePicker === "project"}
                  data-project-mode={effectiveProjectId || "none"}
                  disabled={submitting}
                  onClick={() => togglePicker("project")}
                >
                  <ProjectHashIcon />
                  <span data-project-mode={effectiveProjectId || "none"}>{resolvedProjectValue}</span>
                  <ChevronDownIcon />
                </button>
              )}

              {selectableProviders.length > 0 && (
                <button
                  type="button"
                  className={`m-compose-project-pill${activePicker === "runtime" ? " is-open" : ""}${selectedRuntimeProviderId ? " is-specific" : ""}`}
                  aria-haspopup="listbox"
                  aria-expanded={activePicker === "runtime"}
                  disabled={submitting}
                  onClick={() => togglePicker("runtime")}
                >
                  <span>{selectedRuntimeProvider?.name ?? defaultRuntimeProvider?.name ?? tr("默认引擎", "Default Engine")}</span>
                  <ChevronDownIcon />
                </button>
              )}
            </div>

            <div className="m-compose-toolbar-right">
              {voice.supported && (
                <button
                  type="button"
                  className="m-compose-icon-btn m-compose-voice-btn"
                  aria-label={tr("语音转文字", "Voice to text")}
                  disabled={submitting || voice.isRequestingMic}
                  onClick={() => { void voice.start(); }}
                >
                  {voice.isRequestingMic ? <span className="m-spinner is-sm" /> : <MicIcon />}
                </button>
              )}

              <button
                type="submit"
                className="m-compose-send-btn"
                aria-label={
                  targetDeviceOnline
                    ? tr("派发给「{name}」", "Dispatch to {name}", { name: targetDeviceName })
                    : tr("「{name}」当前离线", "{name} is offline", { name: targetDeviceName })
                }
                disabled={!canSend}
                aria-busy={submitting}
              >
                {submitting ? <span className="m-spinner is-sm" /> : <SendArrowIcon />}
              </button>
            </div>
          </>
        )}
      </footer>
    </form>
    </>
  );
}

export function MobileNewTaskSheet({
  open,
  defaultProjectId,
  defaultOwnerAgentId,
  defaultDeviceId,
  store,
  onClose,
  onCreated,
}: {
  open: boolean;
  defaultProjectId?: string;
  defaultOwnerAgentId?: string;
  defaultDeviceId?: string;
  store: MobileWorkspaceStore;
  onClose: () => void;
  onCreated: (taskId: string) => void;
}) {
  return (
    <MobileBottomSheet
      open={open}
      panelClassName="m-compose-sheet"
      onClose={onClose}
    >
      <MobileNewTaskComposer
        key={`${defaultProjectId ?? ""}:${defaultOwnerAgentId ?? ""}:${defaultDeviceId ?? ""}`}
        defaultProjectId={defaultProjectId}
        defaultOwnerAgentId={defaultOwnerAgentId}
        defaultDeviceId={defaultDeviceId}
        store={store}
        onClose={onClose}
        onCreated={onCreated}
        presentation="sheet"
        autoFocus={open}
      />
    </MobileBottomSheet>
  );
}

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
  const title = tr("新建任务", "New Task");
  return (
    <section className="m-pushed-page" aria-label={title}>
      <MobileNavBar
        title={title}
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{backLabel || tr("任务", "Tasks")}</span>
          </button>
        }
      />
      <MobileNewTaskComposer
        defaultProjectId={defaultProjectId}
        defaultOwnerAgentId={defaultOwnerAgentId}
        defaultDeviceId={defaultDeviceId}
        store={store}
        picker={picker}
        onOpenPicker={(next) => {
          if (next) onOpenPicker(next);
          else onBack();
        }}
        onClose={onBack}
        onCreated={onCreated}
        presentation="page"
      />
    </section>
  );
}
