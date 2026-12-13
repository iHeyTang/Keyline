import { useEffect, useMemo, useState, type FormEvent } from "react";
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

const SHORTCUT_APP_PRESET_LABELS = APP_RULE_PRESETS.slice(0, 6).map((p) => p.label);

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
    return "输入内容";
  }
  return varName;
}

export function PlaybookEditorModal({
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
  agents: AgentProfile[];
  projects?: readonly TaskProject[];
  onClose: () => void;
  onSaved: (saved: QuickAction) => void;
  onDeleted?: (id: string) => void;
}) {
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
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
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
    if (!title.trim() || !promptTemplate.trim() || saving) return;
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
        autoSend: true,
        showInLauncher: showInContext,
        showInContext,
        acceptsInput,
        acceptExtensions: acceptsInput === "file" ? parsedExtensions : [],
        ...(isBuiltinShortcut ? {} : {
          matchApps: combinedMatchApps,
          matchUrlPatterns: parsedMatchUrls,
        }),
        pinned: true,
      });
      onSaved(saved);
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存快捷指令失败。");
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
      setError(typeof failure === "string" ? failure : "删除失败。");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={isEditing ? "编辑快捷指令" : "新建快捷指令"}
      description="把常用提问存成一键指令，随时在对话和闪派中调用。"
      onCancel={() => {
        if (!saving && !deleting) onClose();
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
                  disabled={deleting || saving}
                  onClick={() => setConfirmDelete(false)}
                >
                  取消删除
                </button>
                <button
                  type="button"
                  className="pp-org-danger-btn"
                  disabled={deleting || saving}
                  onClick={() => { void handleDelete(); }}
                >
                  {deleting ? "删除中…" : "确认删除"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="pp-text-link"
                data-destructive="true"
                disabled={deleting || saving}
                onClick={() => setConfirmDelete(true)}
              >
                删除
              </button>
            )
          )}
          <div className="pp-playbook-modal-actions-right">
            <button
              type="button"
              className="pp-org-ghost-btn"
              disabled={saving || deleting}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="pp-onboard-primary-btn pp-org-save-btn"
              disabled={!title.trim() || !promptTemplate.trim() || saving || deleting}
              onClick={() => { void handleSubmit(); }}
            >
              {saving ? "保存中…" : isEditing ? "保存" : "创建"}
            </button>
          </div>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pb-title">名称</label>
          <input
            id="pb-title"
            type="text"
            required
            autoFocus
            className="pp-onboard-input"
            value={title}
            placeholder="例如：3 句话提炼要点、翻译并润色"
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="pb-template">指令内容</label>
          <textarea
            id="pb-template"
            className="pp-onboard-textarea"
            rows={5}
            required
            value={promptTemplate}
            placeholder="写清楚每次调用时想让伙伴做什么；如需每次临时填入内容，可用 {{input}} 占位"
            onChange={(e) => setPromptTemplate(e.target.value)}
          />
          {detectedVars.length > 0 && (
            <span className="pp-playbook-var-hint">
              运行时会提示填写：{detectedVars.map(displayVarLabel).join("、")}
            </span>
          )}
        </div>

        {!isBuiltinShortcut && selectableProjects.length > 0 && (
          <div className="pp-onboard-field">
            <label className="pp-onboard-label" htmlFor="pb-project">
              归属范围
              <span className="pp-onboard-optional">日常都能用选「日常通用」，只在这个项目里用选对应项目</span>
            </label>
            <CapsuleSelect
              id="pb-project"
              className="pp-onboard-select"
              variant="compact"
              selectedLabel={selectedProject ? `仅「${selectedProject.name}」使用` : "日常通用"}
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">日常通用</option>
              {selectableProjects.map((p) => (
                <option key={p.id} value={p.id}>
                  仅「{p.name}」使用{p.archived ? "（已归档）" : ""}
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
            <span>更多设置</span>
            {!showMore && advancedCount > 0 && (
              <span className="pp-auto-advanced-badge">已设 {advancedCount} 项</span>
            )}
          </button>

          {showMore && (
            <div className="pp-project-advanced-body">
              <div className="pp-auto-modal-grid">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-agent">负责伙伴</label>
                  <CapsuleSelect
                    id="pb-agent"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={selectedAgent ? selectedAgent.name : "跟随默认"}
                    value={agentId}
                    onChange={(e) => setAgentId(e.target.value)}
                  >
                    <option value="">跟随默认</option>
                    {activeAgents.map((a) => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </CapsuleSelect>
                </div>

                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-accepts">适用内容</label>
                  <CapsuleSelect
                    id="pb-accepts"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={formatShortcutAcceptsLabel(acceptsInput)}
                    value={acceptsInput}
                    onChange={(e) => setAcceptsInput(e.target.value as QuickActionAcceptsInput)}
                  >
                    <option value="any">任意内容</option>
                    <option value="text">文本（选区文字、代码与对话）</option>
                    <option value="image">图片（截屏、剪贴板图或图片文件）</option>
                    <option value="file">文件（文档、表格、代码文件等）</option>
                    <option value="folder">文件夹（目录概览与任务处理）</option>
                  </CapsuleSelect>
                </div>
              </div>

              {acceptsInput === "file" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-file-exts">
                    限定文件类型
                    <span className="pp-onboard-optional">选填 · 仅选中匹配后缀的文件时在闪派中出现</span>
                  </label>
                  <div className="pp-shortcut-ext-presets" role="group" aria-label="常用文件类型预设">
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
                          {preset.label}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="pp-shortcuts-filter-pill"
                      data-active={showCustomExtInput || undefined}
                      onClick={() => setShowCustomExtInput(true)}
                    >
                      自定义
                    </button>
                  </div>
                  {showCustomExtInput && (
                    <input
                      id="pb-file-exts"
                      type="text"
                      className="pp-onboard-input"
                      value={extensionsText}
                      placeholder="例如：.pdf, .csv, .md（逗号或空格分隔）"
                      onChange={(e) => setExtensionsText(e.target.value)}
                    />
                  )}
                </div>
              )}

              <div className="pp-auto-modal-grid">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-slug">
                    对话触发词
                  </label>
                  <div className="pp-onboard-prefix-wrap">
                    <span className="pp-onboard-prefix" aria-hidden="true">/</span>
                    <input
                      id="pb-slug"
                      type="text"
                      className="pp-onboard-input pp-onboard-input-prefix"
                      value={slashSlug}
                      placeholder="留空按名称搜索"
                      onChange={(e) => setSlashSlug(e.target.value.replace(/^\/+/, ""))}
                    />
                  </div>
                </div>

                <div className="pp-onboard-field">
                  <label className="pp-onboard-label" htmlFor="pb-mode">对话执行方式</label>
                  <CapsuleSelect
                    id="pb-mode"
                    className="pp-onboard-select"
                    variant="compact"
                    selectedLabel={defaultMode === "task" ? "后台任务" : "当前对话发送"}
                    value={defaultMode}
                    onChange={(e) => setDefaultMode(e.target.value as QuickActionRunMode)}
                  >
                    <option value="chat">当前对话发送</option>
                    <option value="task">后台任务</option>
                  </CapsuleSelect>
                </div>
              </div>

              {!isBuiltinShortcut && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      限定出现应用
                      <span className="pp-onboard-optional">选填 · 仅在指定软件里自动推荐，留空表示所有软件通用</span>
                    </label>
                    <div className="pp-shortcut-ext-presets" role="group" aria-label="常用应用预设">
                      {SHORTCUT_APP_PRESET_LABELS.map((label) => {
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
                            {label}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        className="pp-shortcuts-filter-pill"
                        data-active={(showCustomAppsInput || Boolean(customAppsText.trim())) || undefined}
                        onClick={() => setShowCustomAppsInput((v) => !v)}
                      >
                        其他应用
                      </button>
                    </div>
                    {showCustomAppsInput && (
                      <input
                        id="pb-match-apps"
                        type="text"
                        className="pp-onboard-input"
                        value={customAppsText}
                        placeholder="输入应用名，逗号分隔，例如：Notion, Slack, Figma"
                        onChange={(e) => setCustomAppsText(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="pb-match-urls">
                      限定出现网址
                      <span className="pp-onboard-optional">选填 · 仅在打开匹配网页时自动推荐</span>
                    </label>
                    <input
                      id="pb-match-urls"
                      type="text"
                      className="pp-onboard-input"
                      value={matchUrlsText}
                      placeholder="例如：github.com, feishu.cn（逗号分隔，留空不限）"
                      onChange={(e) => setMatchUrlsText(e.target.value)}
                    />
                  </div>
                </>
              )}

              <div className="pp-auto-flat-switch">
                <div className="pp-auto-flat-switch-copy">
                  <span className="pp-auto-flat-switch-title">{projectId ? "允许在浮窗搜索中调用" : "在闪派中显示"}</span>
                  <span className="pp-auto-flat-switch-sub">
                    {projectId
                      ? "项目专属指令默认不打扰日常闪派；开启后在浮窗输入 / 搜索即可跨应用唤起"
                      : "开启后在右键闪派、截屏闪派与浮窗闪派中自动展示"}
                  </span>
                </div>
                <Switch
                  checked={showInContext}
                  aria-label={projectId ? "允许在浮窗搜索中调用" : "在闪派中显示"}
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
  onCancel,
  onRun,
}: {
  playbook: QuickAction | null;
  trailingBody?: string;
  onCancel: () => void;
  onRun: (renderedText: string, mode: QuickActionRunMode, playbook: QuickAction) => void;
}) {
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

  const submitWithMode = (targetMode: QuickActionRunMode) => {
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
            取消
          </button>
          <button
            type="button"
            className="pp-org-ghost-btn"
            onClick={() => submitWithMode(mode === "task" ? "chat" : "task")}
          >
            {mode === "task" ? "对话发送" : "后台运行"}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            onClick={() => handleRun()}
          >
            {mode === "task" ? "启动任务" : "发送"}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={handleRun}>
        {playbook.description && (
          <p className="pp-playbook-run-desc">{playbook.description}</p>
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
                  placeholder="粘贴或输入要处理的内容…"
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
                  placeholder={`输入${label}…`}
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
