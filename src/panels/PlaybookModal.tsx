import { RevisionHistory } from "./ProactiveRevision";
import type { ProactiveRevisionDetail } from "../../packages/agent/proactive-revisions.ts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  QuickAction,
  QuickActionAcceptsInput,
  QuickActionRunMode,
  TaskProject,
} from "../../packages/agent/protocol.ts";
import {
  applyPlaybookVariables,
  extractPlaybookVariables,
} from "../../packages/agent/composer-commands.ts";
import { isQuickActionVisibleInFlash } from "../shared/context-quick-actions";
import { APP_RULE_PRESETS } from "../shared/capability-scope";
import {
  formatShortcutAcceptsLabel,
  normalizeExtensionListKey,
  parseShortcutExtensions,
  SHORTCUT_FILE_EXTENSION_PRESETS,
} from "./automation-view-model";
import { tr, useI18n } from "../shared/i18n";

const SHORTCUT_APP_PRESET_LABELS = APP_RULE_PRESETS.slice(0, 6).map((p) => p.label);

function localizeFileExtPresetLabel(label: string): string {
  switch (label) {
    case "全部文件": return tr("全部文件", "All Files");
    case "文档": return tr("文档", "Documents");
    case "表格": return tr("表格", "Spreadsheets");
    case "代码": return tr("代码", "Code");
    default: return label;
  }
}

function localizeAcceptsLabel(label: string): string {
  switch (label) {
    case "任意内容": return tr("任意内容", "Any input");
    case "文本": return tr("文本", "Text");
    case "图片": return tr("图片", "Image");
    case "文件": return tr("文件", "File");
    case "文件夹": return tr("文件夹", "Folder");
    case "无需输入": return tr("无需输入", "No input");
    default: return label;
  }
}

function parseCommaList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface PlaybookInitialDraft {
  id?: string;
  projectId?: string | null;
  isBuiltin?: boolean;
  pinned?: boolean;
  autoSend?: boolean;
  title?: string;
  description?: string;
  slashSlug?: string;
  agentId?: string;
  defaultMode?: QuickActionRunMode;
  promptTemplate?: string;
  showInContext?: boolean;
  showInLauncher?: boolean;
  acceptsInput?: QuickActionAcceptsInput;
  acceptExtensions?: string[];
  matchApps?: string[];
  matchUrlPatterns?: string[];
}

function displayVarLabel(varName: string): string {
  const normalized = varName.trim().toLowerCase();
  if (normalized === "input" || normalized === "content" || normalized === "text") {
    return tr("输入内容", "Input");
  }
  return varName;
}

export function PlaybookEditorModal({
  orgId,
  onRevisionSaved,
  open,
  initial,
  agents,
  projects = [],
  onClose,
  onSaved,
  onDeleted,
}: {
  open: boolean;
  initial?: PlaybookInitialDraft | null;
  orgId?: string;
  onRevisionSaved?: (detail: ProactiveRevisionDetail) => void;
  agents: AgentProfile[];
  projects?: readonly TaskProject[];
  onClose: () => void;
  onSaved: (saved: QuickAction) => void;
  onDeleted?: (id: string) => void;
}) {
  const { tr } = useI18n();
  const isEditing = Boolean(initial?.id);
  const isBuiltinShortcut = Boolean(initial?.isBuiltin);
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [slashSlug, setSlashSlug] = useState("");
  const [agentId, setAgentId] = useState("");
  const [defaultMode, setDefaultMode] = useState<QuickActionRunMode>("chat");
  const [acceptsInput, setAcceptsInput] = useState<QuickActionAcceptsInput>("any");
  const [extensionsText, setExtensionsText] = useState("");
  const [showCustomExtInput, setShowCustomExtInput] = useState(false);
  const [matchApps, setMatchApps] = useState<string[]>([]);
  const [customAppsText, setCustomAppsText] = useState("");
  const [showCustomAppsInput, setShowCustomAppsInput] = useState(false);
  const [matchUrlsText, setMatchUrlsText] = useState("");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [showInContext, setShowInContext] = useState(true);
  const [showMore, setShowMore] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [revisionBusy, setRevisionBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  const editingId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!open) {
      editingId.current = undefined;
      return;
    }
    // Refreshing the workspace (including a restore) must not clear the user's other fields.
    if (initial?.id && editingId.current === initial.id) return;
    editingId.current = initial?.id;
    setTitle(initial?.title ?? "");
    const initialProjValid = Boolean(
      !initial?.isBuiltin
      && initial?.projectId
      && projects.some((p) => p.id === initial.projectId),
    );
    setProjectId(initialProjValid ? (initial?.projectId ?? "") : "");
    setSlashSlug(initial?.slashSlug ?? "");
    const initialAgentValid = Boolean(
      initial?.agentId && agents.some((a) => !a.archived && a.id === initial.agentId),
    );
    setAgentId(initialAgentValid ? (initial?.agentId ?? "") : "");
    setDefaultMode(initial?.defaultMode ?? "chat");
    setAcceptsInput(initial?.acceptsInput ?? "any");
    const initExtText = (initial?.acceptExtensions ?? []).join(", ");
    setExtensionsText(initExtText);
    const matchesPreset = SHORTCUT_FILE_EXTENSION_PRESETS.some(
      (p) => normalizeExtensionListKey(p.value) === normalizeExtensionListKey(initExtText),
    );
    setShowCustomExtInput(Boolean(initExtText) && !matchesPreset);
    const initApps = initial?.matchApps ?? [];
    const presetAppSet = new Set(SHORTCUT_APP_PRESET_LABELS.map((l) => l.toLowerCase()));
    const presetPicked = initApps.filter((a) => presetAppSet.has(a.toLowerCase()));
    const customPicked = initApps.filter((a) => !presetAppSet.has(a.toLowerCase()));
    setMatchApps(presetPicked);
    setCustomAppsText(customPicked.join(", "));
    setShowCustomAppsInput(customPicked.length > 0);
    setMatchUrlsText((initial?.matchUrlPatterns ?? []).join(", "));
    setPromptTemplate(initial?.promptTemplate ?? "");
    setShowInContext(initial ? isQuickActionVisibleInFlash(initial) : true);
    setShowMore(false);
    setConfirmDelete(false);
    setError("");
  }, [open, initial, agents, projects]);

  const detectedVars = useMemo(
    () => extractPlaybookVariables(promptTemplate),
    [promptTemplate],
  );

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const selectedAgent = activeAgents.find((a) => a.id === agentId);
  const selectableProjects = useMemo(
    () => projects.filter((p) => !p.archived || p.id === projectId),
    [projects, projectId],
  );
  const selectedProject = selectableProjects.find((p) => p.id === projectId);

  const parsedExtensions = useMemo(
    () => (acceptsInput === "file" ? parseShortcutExtensions(extensionsText) : []),
    [acceptsInput, extensionsText],
  );

  const combinedMatchApps = useMemo(() => {
    const merged = [...matchApps, ...parseCommaList(customAppsText)];
    const seen = new Set<string>();
    return merged.filter((item) => {
      const k = item.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }, [matchApps, customAppsText]);

  const parsedMatchUrls = useMemo(() => parseCommaList(matchUrlsText), [matchUrlsText]);

  const advancedCount = useMemo(() => {
    let count = 0;
    if (slashSlug.trim()) count += 1;
    if (agentId) count += 1;
    if (acceptsInput !== "any") count += 1;
    if (parsedExtensions.length > 0) count += 1;
    if (combinedMatchApps.length > 0) count += 1;
    if (parsedMatchUrls.length > 0) count += 1;
    if (defaultMode === "task") count += 1;
    if (!showInContext) count += 1;
    return count;
  }, [slashSlug, agentId, acceptsInput, parsedExtensions.length, combinedMatchApps.length, parsedMatchUrls.length, defaultMode, showInContext]);

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || !promptTemplate.trim() || saving || revisionBusy) return;
    setSaving(true);
    setError("");
    try {
      const promptChanged = promptTemplate.trim() !== (initial?.promptTemplate ?? "").trim();
      const preservedDesc = promptChanged ? "" : (initial?.description?.trim() ?? "");
      const saved = await workspaceRpc<QuickAction>("quick_action_upsert", {
        ...(initial?.id ? { id: initial.id } : {}),
        ...(isBuiltinShortcut ? {} : { projectId: projectId || null }),
        title: title.trim(),
        description: preservedDesc,
        kind: "agent_prompt",
        slashSlug: slashSlug.trim().replace(/^\/+/, ""),
        defaultMode,
        ...(agentId ? { agentId } : {}),
        promptTemplate: promptTemplate.trim(),
        autoSend: initial?.autoSend ?? true,
        showInLauncher: showInContext,
        showInContext,
        acceptsInput,
        acceptExtensions: acceptsInput === "file" ? parsedExtensions : [],
        ...(isBuiltinShortcut ? {} : {
          matchApps: combinedMatchApps,
          matchUrlPatterns: parsedMatchUrls,
        }),
        pinned: initial?.pinned ?? true,
      });
      onSaved(saved);
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("保存快捷指令失败。", "Failed to save Quick Action."));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initial?.id || deleting) return;
    setDeleting(true);
    setError("");
    try {
      await workspaceRpc("quick_action_delete", { id: initial.id });
      onDeleted?.(initial.id);
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("删除失败。", "Failed to delete."));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={isEditing ? tr("编辑快捷指令", "Edit Quick Action") : tr("新建快捷指令", "New Quick Action")}
      description={tr("把常用提问存成一键指令，随时在对话和闪派中调用。", "Save frequent prompts as one-click actions to run anytime in chat or Quick Dispatch.")}
      onCancel={() => {
        if (!saving && !deleting && !revisionBusy) onClose();
      }}
      className="pp-org-modal pp-playbook-modal"
      actions={(
        <div className="pp-playbook-modal-actions">
          {isEditing && (
            confirmDelete ? (
              <div className="pp-playbook-delete-inline">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={deleting || saving || revisionBusy}
                  onClick={() => setConfirmDelete(false)}
                >
                  {tr("取消删除", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-org-danger-btn"
                  disabled={deleting || saving || revisionBusy}
                  onClick={() => { void handleDelete(); }}
                >
                  {deleting ? tr("删除中…", "Deleting…") : tr("确认删除", "Confirm Delete")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="pp-text-link"
                data-destructive="true"
                disabled={deleting || saving || revisionBusy}
                onClick={() => setConfirmDelete(true)}
              >
                {tr("删除", "Delete")}
              </button>
            )
          )}
          <div className="pp-playbook-modal-actions-right">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={saving || deleting || revisionBusy}
              onClick={onClose}
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="pp-onboard-primary-btn pp-org-save-btn"
              disabled={!title.trim() || !promptTemplate.trim() || saving || deleting || revisionBusy}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? tr("保存中…", "Saving…") : isEditing ? tr("保存", "Save") : tr("创建", "Create")}
            </button>
          </div>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pb-title">{tr("名称", "Name")}</label>
          <input
            id="pb-title"
            type="text"
            required
            autoFocus
            className="pp-onboard-input"
            value={title}
            placeholder={tr("例如：3 句话提炼要点、翻译并润色", "e.g., Summarize in 3 bullets, Translate & polish")}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pb-template">{tr("指令内容", "Prompt")}</label>
          <textarea
            id="pb-template"
            className="pp-onboard-textarea"
            rows={5}
            required
            value={promptTemplate}
            disabled={revisionBusy}
            placeholder={tr("写清楚每次调用时想让伙伴做什么；如需每次临时填入内容，可用 {{input}} 占位", "Describe what you want your Partner to do each time; use {{input}} for text filled in at run time")}
            onChange={(e) => setPromptTemplate(e.target.value)}
          />
          {orgId && initial?.id && !isBuiltinShortcut && (
            <RevisionHistory key={initial.id} orgId={orgId} projectId={initial.projectId ?? undefined}
              id={initial.id} kind="shortcut" onBusy={setRevisionBusy} original={initial.promptTemplate ?? ""}
              disabled={saving || deleting || promptTemplate !== initial.promptTemplate || projectId !== (initial.projectId ?? "")}
              onRestored={detail => {
                setPromptTemplate(detail.body);
                onRevisionSaved?.(detail);
              }}/>
          )}
          {detectedVars.length > 0 && (
            <span className="pp-playbook-var-hint">
              {tr("运行时会提示填写：{vars}", "Prompts for input when run: {vars}", {
                vars: detectedVars.map(displayVarLabel).join(tr("、", ", ")),
              })}
            </span>
          )}
        </div>

        {!isBuiltinShortcut && selectableProjects.length > 0 && (
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pb-project">
              {tr("归属范围", "Scope")}
              <span className="pp-onboard-optional">{tr("日常都能用选「日常通用」，只在这个项目里用选对应项目", "Choose \"General\" for everyday use, or bind to a specific project")}</span>
            </label>
            <CapsuleSelect
              id="pb-project"
              className="pp-onboard-select"
              variant="compact"
              selectedLabel={selectedProject ? tr("仅「{name}」使用", "Only in \"{name}\"", { name: selectedProject.name }) : tr("日常通用", "General")}
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">{tr("日常通用", "General")}</option>
              {selectableProjects.map((p) => (
                <option key={p.id} value={p.id}>
                  {tr("仅「{name}」使用", "Only in \"{name}\"", { name: p.name })}{p.archived ? tr("（已归档）", " (Archived)") : ""}
                </option>
              ))}
            </CapsuleSelect>
          </div>
        )}

        <div className="pp-project-advanced-wrap">
          <button
            type="button"
            className="pp-project-advanced-toggle"
            aria-expanded={showMore}
            onClick={() => setShowMore((v) => !v)}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ transform: showMore ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
              aria-hidden="true"
            >
              <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
            </svg>
            <span>{tr("更多设置", "More Settings")}</span>
            {!showMore && advancedCount > 0 && (
              <span className="pp-auto-advanced-badge">{tr("已设 {count} 项", "{count} configured", { count: advancedCount })}</span>
            )}
          </button>

          {showMore && (
            <div className="pp-project-advanced-body">
              <div className="pp-auto-modal-grid">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-agent">{tr("负责伙伴", "Partner")}</label>
                  <CapsuleSelect
                    id="pb-agent"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedAgent ? selectedAgent.name : tr("跟随默认", "Default")}
                    value={agentId}
                    onChange={(e) => setAgentId(e.target.value)}
                  >
                    <option value="">{tr("跟随默认", "Default")}</option>
                    {activeAgents.map((a) => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </CapsuleSelect>
                </div>

                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-accepts">{tr("适用内容", "Input Type")}</label>
                  <CapsuleSelect
                    id="pb-accepts"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={localizeAcceptsLabel(formatShortcutAcceptsLabel(acceptsInput))}
                    value={acceptsInput}
                    onChange={(e) => setAcceptsInput(e.target.value as QuickActionAcceptsInput)}
                  >
                    <option value="any">{tr("任意内容", "Any input")}</option>
                    <option value="text">{tr("文本（选区文字、代码与对话）", "Text (selected text, code & chat)")}</option>
                    <option value="image">{tr("图片（截屏、剪贴板图或图片文件）", "Image (screenshot, clipboard, or image file)")}</option>
                    <option value="file">{tr("文件（文档、表格、代码文件等）", "File (documents, spreadsheets, code, etc.)")}</option>
                    <option value="folder">{tr("文件夹（目录概览与任务处理）", "Folder (directory overview & tasks)")}</option>
                  </CapsuleSelect>
                </div>
              </div>

              {acceptsInput === "file" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-file-exts">
                    {tr("限定文件类型", "File Types")}
                    <span className="pp-onboard-optional">{tr("选填 · 仅选中匹配后缀的文件时在闪派中出现", "Optional · Show in Quick Dispatch only when matching files are selected")}</span>
                  </label>
                  <div className="pp-shortcut-ext-presets" role="group" aria-label={tr("常用文件类型预设", "Common file type presets")}>
                    {SHORTCUT_FILE_EXTENSION_PRESETS.map((preset) => {
                      const active = !showCustomExtInput
                        && normalizeExtensionListKey(extensionsText) === normalizeExtensionListKey(preset.value);
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          className="pp-shortcuts-filter-pill"
                          data-active={active || undefined}
                          onClick={() => {
                            setShowCustomExtInput(false);
                            setExtensionsText(preset.value);
                          }}
                        >
                          {localizeFileExtPresetLabel(preset.label)}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="pp-shortcuts-filter-pill"
                      data-active={showCustomExtInput || undefined}
                      onClick={() => setShowCustomExtInput(true)}
                    >
                      {tr("自定义", "Custom")}
                    </button>
                  </div>
                  {showCustomExtInput && (
                    <input
                      id="pb-file-exts"
                      type="text"
                      className="pp-onboard-input"
                      value={extensionsText}
                      placeholder={tr("例如：.pdf, .csv, .md（逗号或空格分隔）", "e.g., .pdf, .csv, .md (comma or space separated)")}
                      onChange={(e) => setExtensionsText(e.target.value)}
                    />
                  )}
                </div>
              )}

              <div className="pp-auto-modal-grid">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-slug">
                    {tr("对话触发词", "Slash Command")}
                  </label>
                  <div className="pp-onboard-prefix-wrap">
                    <span className="pp-onboard-prefix" aria-hidden="true">/</span>
                    <input
                      id="pb-slug"
                      type="text"
                      className="pp-onboard-input pp-onboard-input-prefix"
                      value={slashSlug}
                      placeholder={tr("留空按名称搜索", "Leave blank to search by name")}
                      onChange={(e) => setSlashSlug(e.target.value.replace(/^\/+/, ""))}
                    />
                  </div>
                </div>

                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-mode">{tr("对话执行方式", "Chat Run Mode")}</label>
                  <CapsuleSelect
                    id="pb-mode"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={defaultMode === "task" ? tr("后台任务", "Background Task") : tr("当前对话发送", "Send in Chat")}
                    value={defaultMode}
                    onChange={(e) => setDefaultMode(e.target.value as QuickActionRunMode)}
                  >
                    <option value="chat">{tr("当前对话发送", "Send in Chat")}</option>
                    <option value="task">{tr("后台任务", "Background Task")}</option>
                  </CapsuleSelect>
                </div>
              </div>

              {!isBuiltinShortcut && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      {tr("限定出现应用", "Target Apps")}
                      <span className="pp-onboard-optional">{tr("选填 · 仅在指定软件里自动推荐，留空表示所有软件通用", "Optional · Auto-suggest only in these apps; leave blank for all apps")}</span>
                    </label>
                    <div className="pp-shortcut-ext-presets" role="group" aria-label={tr("常用应用预设", "Common app presets")}>
                      {SHORTCUT_APP_PRESET_LABELS.map((label, index) => {
                        const active = matchApps.some((item) => item.toLowerCase() === label.toLowerCase());
                        return (
                          <button
                            key={label}
                            type="button"
                            className="pp-shortcuts-filter-pill"
                            data-active={active || undefined}
                            onClick={() => {
                              setMatchApps((prev) =>
                                prev.some((item) => item.toLowerCase() === label.toLowerCase())
                                  ? prev.filter((item) => item.toLowerCase() !== label.toLowerCase())
                                  : [...prev, label],
                              );
                            }}
                          >
                            {APP_RULE_PRESETS[index]?.label ?? label}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        className="pp-shortcuts-filter-pill"
                        data-active={(showCustomAppsInput || Boolean(customAppsText.trim())) || undefined}
                        onClick={() => setShowCustomAppsInput((v) => !v)}
                      >
                        {tr("其他应用", "Other Apps")}
                      </button>
                    </div>
                    {showCustomAppsInput && (
                      <input
                        id="pb-match-apps"
                        type="text"
                        className="pp-onboard-input"
                        value={customAppsText}
                        placeholder={tr("输入应用名，逗号分隔，例如：Notion, Slack, Figma", "Enter app names separated by commas, e.g., Notion, Slack, Figma")}
                        onChange={(e) => setCustomAppsText(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="pb-match-urls">
                      {tr("限定出现网址", "Target Websites")}
                      <span className="pp-onboard-optional">{tr("选填 · 仅在打开匹配网页时自动推荐", "Optional · Auto-suggest only on matching websites")}</span>
                    </label>
                    <input
                      id="pb-match-urls"
                      type="text"
                      className="pp-onboard-input"
                      value={matchUrlsText}
                      placeholder={tr("例如：example.org, docs.example.com（逗号分隔，留空不限）", "e.g., example.org, docs.example.com (comma separated, blank for any)")}
                      onChange={(e) => setMatchUrlsText(e.target.value)}
                    />
                  </div>
                </>
              )}

              <div className="pp-auto-flat-switch">
                <div className="pp-auto-flat-switch-copy">
                  <span className="pp-auto-flat-switch-title">
                    {projectId ? tr("允许在浮窗搜索中调用", "Allow in Launcher Search") : tr("在闪派中显示", "Show in Quick Dispatch")}
                  </span>
                  <span className="pp-auto-flat-switch-sub">
                    {projectId
                      ? tr("项目专属指令默认不打扰日常闪派；开启后在浮窗输入 / 搜索即可跨应用唤起", "Project-scoped actions stay out of everyday Quick Dispatch by default; enable to invoke from anywhere by typing / in the Launcher")
                      : tr("开启后在右键闪派、截屏闪派与浮窗闪派中自动展示", "Show automatically in right-click, screenshot, and Launcher Quick Dispatch")}
                  </span>
                </div>
                <Switch
                  checked={showInContext}
                  aria-label={projectId ? tr("允许在浮窗搜索中调用", "Allow in Launcher Search") : tr("在闪派中显示", "Show in Quick Dispatch")}
                  onChange={(e) => setShowInContext(e.target.checked)}
                />
              </div>
            </div>
          )}
        </div>

        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

export function PlaybookRunParamsModal({
  playbook,
  trailingBody = "",
  destination,
  onCancel,
  onRun,
}: {
  playbook: QuickAction | null;
  trailingBody?: string;
  destination?: { agent: string; project?: string };
  onCancel: () => void;
  onRun: (renderedText: string, mode: QuickActionRunMode, playbook: QuickAction) => void;
}) {
  const { tr } = useI18n();
  const vars = useMemo(
    () => (playbook?.promptTemplate ? extractPlaybookVariables(playbook.promptTemplate) : []),
    [playbook?.promptTemplate],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<QuickActionRunMode>("chat");

  useEffect(() => {
    if (!playbook) return;
    const init: Record<string, string> = {};
    if (vars.length === 1 && trailingBody.trim()) {
      init[vars[0]!] = trailingBody.trim();
    }
    setValues(init);
    setMode(playbook.defaultMode === "task" ? "task" : "chat");
  }, [playbook, vars, trailingBody]);

  if (!playbook) return null;

  const incomplete = !!destination && vars.some(name => !values[name]?.trim());
  const submitWithMode = (targetMode: QuickActionRunMode) => {
    if (incomplete) return;
    const rendered = applyPlaybookVariables(
      playbook.promptTemplate ?? "",
      values,
      vars.length === 1 ? "" : trailingBody,
    );
    if (!rendered.trim()) return;
    onRun(rendered, targetMode, playbook);
  };

  const handleRun = (e?: FormEvent) => {
    e?.preventDefault();
    submitWithMode(mode);
  };

  const useMultiline = vars.length === 1;

  return (
    <Modal
      open
      title={playbook.title}
      onCancel={onCancel}
      className="pp-org-modal pp-playbook-modal"
      actions={(
        <div className="pp-org-modal-footer">
          <button type="button" className="pp-org-ghost-btn" onClick={onCancel}>
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={incomplete}
            onClick={() => submitWithMode(mode === "task" ? "chat" : "task")}
          >
            {mode === "task" ? tr("对话发送", "Send in Chat") : tr("后台运行", "Run in Background")}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={incomplete}
            onClick={() => handleRun()}
          >
            {mode === "task" ? tr("启动任务", "Start Task") : tr("发送", "Send")}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={handleRun}>
        {destination && <p className="pp-playbook-run-desc">
          {tr("执行伙伴 · {name}", "Partner · {name}", { name: destination.agent })}
          {destination.project && tr("　后台任务归入「{name}」", " · Background tasks in {name}", { name: destination.project })}
        </p>}
        {playbook.description && (
          <p className="pp-playbook-run-desc">{playbook.description}</p>
        )}
        {!vars.length && (
          <div className="pp-playbook-run-desc" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {playbook.promptTemplate}
          </div>
        )}
        {vars.map((varName, idx) => {
          const label = displayVarLabel(varName);
          return (
            <div key={varName} className="pp-onboard-field">
              <label className="pp-onboard-label" htmlFor={`pb-var-${idx}`}>{label}</label>
              {useMultiline ? (
                <textarea
                  id={`pb-var-${idx}`}
                  autoFocus={idx === 0}
                  rows={4}
                  className="pp-onboard-textarea"
                  value={values[varName] ?? ""}
                  placeholder={tr("粘贴或输入要处理的内容…", "Paste or enter content to process…")}
                  onChange={(e) => setValues((prev) => ({ ...prev, [varName]: e.target.value }))}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      handleRun();
                    }
                  }}
                />
              ) : (
                <input
                  id={`pb-var-${idx}`}
                  type="text"
                  autoFocus={idx === 0}
                  className="pp-onboard-input"
                  value={values[varName] ?? ""}
                  placeholder={tr("输入{label}…", "Enter {label}…", { label })}
                  onChange={(e) => setValues((prev) => ({ ...prev, [varName]: e.target.value }))}
                />
              )}
            </div>
          );
        })}
      </form>
    </Modal>
  );
}
