import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Button, Modal, Switch, TextField } from "../../packages/ui/index.js";
import type {
  ToolRegistryRecord,
  ToolRunResult,
  VibeMicroToolDraft,
} from "../../packages/agent/protocol.ts";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { extractSchemaFields } from "../shared/tool-schema-form";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

const PERMISSION_LABELS: Record<string, string> = {
  "fs:read": "只读本地文件",
  "fs:write": "写入本地文件",
  "net:read": "只读网络请求",
  "clipboard:write": "写入剪贴板",
  "env:read": "读取环境变量（脱敏）",
};

const QUICK_TOOL_IDEAS = [
  { label: "JSON 格式化与提取", brief: "把粘贴的 JSON 美化、压缩或提取顶层字段名，零 Token 本地瞬间执行" },
  { label: "文本行去重统计", brief: "对多行文本清单去重、按字母排序并统计前后行数变化" },
  { label: "目录文件清单汇总", brief: "扫描本地目录中指定后缀的文件数量、大小与清单" },
];

export interface VibeMicroToolSeed {
  brief?: string;
  titleHint?: string;
  sourceContext?: string;
  authorAgentId?: string;
}

export function VibeMicroToolCreateModal({
  open,
  seed,
  onClose,
  onPublished,
}: {
  open: boolean;
  seed?: VibeMicroToolSeed | null;
  onClose: () => void;
  onPublished: (tool: ToolRegistryRecord) => void;
}) {
  const [brief, setBrief] = useState("");
  const [draft, setDraft] = useState<VibeMicroToolDraft | null>(null);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [code, setCode] = useState("");
  const [showInLauncher, setShowInLauncher] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testInputJson, setTestInputJson] = useState("{}");
  const [testOutput, setTestOutput] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const importInputRef = useRef<HTMLInputElement>(null);

  const handleImportKltoolFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || importing) return;
    setImporting(true);
    setError("");
    try {
      const rawJson = await file.text();
      const saved = await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
        method: "tool_import_kltool",
        args: { rawJson },
      });
      onPublished(saved);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "导入 .kltool 工具包失败。");
    } finally {
      setImporting(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setBrief(seed?.brief ?? "");
    setDraft(null);
    setTitle(seed?.titleHint ?? "");
    setSlug("");
    setDescription("");
    setCode("");
    setShowInLauncher(true);
    setGenerating(false);
    setPublishing(false);
    setTesting(false);
    setTestInputJson("{}");
    setTestOutput(null);
    setTestError(null);
    setError("");
  }, [open, seed]);

  const previewFields = useMemo(
    () => (draft ? extractSchemaFields(draft.inputSchema) : []),
    [draft],
  );

  const buildSampleInputJson = (schema: Record<string, unknown>) => {
    const fields = extractSchemaFields(schema);
    const sample: Record<string, unknown> = {};
    for (const f of fields) {
      if (f.defaultValue !== undefined) sample[f.name] = f.defaultValue;
      else if (f.enumValues?.length) sample[f.name] = f.enumValues[0];
      else if (f.kind === "boolean") sample[f.name] = true;
      else if (f.kind === "number" || f.kind === "integer") sample[f.name] = 10;
      else sample[f.name] = f.name.toLowerCase().includes("json") ? '{"hello":"keyline"}' : "示例输入";
    }
    return JSON.stringify(sample, null, 2);
  };

  const handleTestDraft = async () => {
    if (!draft || testing) return;
    setTesting(true);
    setTestError(null);
    setTestOutput(null);
    try {
      const parsedInput = JSON.parse(testInputJson.trim() || "{}") as Record<string, unknown>;
      const res = await invoke<{ output: unknown; durationMs: number; clipboardText?: string }>("agent_workspace_rpc", {
        method: "micro_tool_test",
        args: {
          slug: slug.trim() || draft.slug,
          title: title.trim() || draft.title,
          description: description.trim(),
          inputSchema: draft.inputSchema,
          permissions: draft.permissions,
          code,
          input: parsedInput,
        },
      });
      const text = typeof res.output === "string" ? res.output : JSON.stringify(res.output, null, 2);
      setTestOutput(`✓ 试跑通过（${res.durationMs}ms）\n${text}`);
    } catch (failure) {
      setTestError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "样例试跑失败。");
    } finally {
      setTesting(false);
    }
  };

  const handleGenerate = async (overrideBrief?: string) => {
    const clean = (overrideBrief ?? brief).trim();
    if (!clean || generating) return;
    setGenerating(true);
    setError("");
    try {
      const next = await invoke<VibeMicroToolDraft>("agent_workspace_rpc", {
        method: "micro_tool_draft",
        args: {
          brief: clean,
          ...(seed?.titleHint ? { titleHint: seed.titleHint } : {}),
          ...(seed?.sourceContext ? { sourceContext: seed.sourceContext } : {}),
        },
      });
      setDraft(next);
      setTitle(next.title);
      setSlug(next.slug);
      setTestInputJson(buildSampleInputJson(next.inputSchema));
      setTestOutput(null);
      setTestError(null);
      setDescription(next.description);
      setCode(next.code);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "生成微工具草案失败。");
    } finally {
      setGenerating(false);
    }
  };

  const handlePublish = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!draft || !title.trim() || !code.trim() || publishing) return;
    setPublishing(true);
    setError("");
    try {
      const saved = await invoke<ToolRegistryRecord>("agent_workspace_rpc", {
        method: "micro_tool_publish",
        args: {
          slug: slug.trim() || draft.slug,
          title: title.trim(),
          description: description.trim(),
          inputSchema: draft.inputSchema,
          permissions: draft.permissions,
          code,
          showInLauncher,
          ...(seed?.authorAgentId ? { authorAgentId: seed.authorAgentId } : {}),
        },
      });
      onPublished(saved);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "保存小工具失败。");
    } finally {
      setPublishing(false);
    }
  };

  if (!open) return null;

  return (
    <Modal
      open
      className="agent-form-modal pp-vibe-tool-modal"
      title="一句话沉淀为常驻小工具"
      description="将重复性处理封装为本机沙箱微工具：之后从闪派或 ⌘K 瞬间调用，零 Token、秒出结果。"
      onCancel={onClose}
      actions={(
        <>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,.kltool"
            style={{ display: "none" }}
            onChange={(e) => { void handleImportKltoolFile(e); }}
          />
          <Button
            variant="glass"
            type="button"
            disabled={importing || generating || publishing}
            onClick={() => importInputRef.current?.click()}
          >
            {importing ? "导入中…" : "导入 .kltool"}
          </Button>
          <Button variant="text" onClick={onClose}>取消</Button>
          {draft ? (
            <Button
              variant="filled"
              className="agent-modal-primary"
              disabled={!title.trim() || !code.trim() || publishing}
              onClick={() => { void handlePublish(); }}
            >
              {publishing ? "保存中…" : "保存并立即试用"}
            </Button>
          ) : (
            <Button
              variant="filled"
              className="agent-modal-primary"
              disabled={!brief.trim() || generating}
              onClick={() => { void handleGenerate(); }}
            >
              {generating ? "正在生成…" : "生成微工具"}
            </Button>
          )}
        </>
      )}
    >
      <div className="agent-modal-form">
        <div className="agent-modal-field">
          <label htmlFor="vibe-tool-brief">你想要什么小工具？</label>
          <textarea
            id="vibe-tool-brief"
            className="keyline-input agent-modal-textarea"
            rows={3}
            autoFocus={!draft}
            value={brief}
            placeholder="例如：把粘贴的 JSON 格式化或提取关键字段；或把多行文本去重排序并统计数量…"
            onChange={(e) => setBrief(e.target.value)}
          />
          {!draft && (
            <div className="pp-vibe-idea-row">
              {QUICK_TOOL_IDEAS.map((idea) => (
                <button
                  key={idea.label}
                  type="button"
                  className="pp-vibe-idea-chip"
                  disabled={generating}
                  onClick={() => {
                    setBrief(idea.brief);
                    void handleGenerate(idea.brief);
                  }}
                >
                  {idea.label}
                </button>
              ))}
            </div>
          )}
          {draft && (
            <div className="pp-vibe-regen-row">
              <span className="pp-vibe-badge">{draft.usedAi ? "AI 智能生成" : "本地安全模板"}</span>
              <button
                type="button"
                className="pp-text-link"
                disabled={generating || !brief.trim()}
                onClick={() => { void handleGenerate(); }}
              >
                {generating ? "重新生成中…" : "根据描述重新生成"}
              </button>
            </div>
          )}
        </div>

        {draft && (
          <>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="vibe-tool-title">小工具名称</label>
                <TextField
                  id="vibe-tool-title"
                  value={title}
                  placeholder="例如：JSON 快速整理"
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              <div className="agent-modal-field">
                <label htmlFor="vibe-tool-slug">唯一标识 (Slug)</label>
                <TextField
                  id="vibe-tool-slug"
                  value={slug}
                  placeholder="json-quick-transform"
                  onChange={(e) => setSlug(e.target.value)}
                />
              </div>
            </div>

            <div className="agent-modal-field">
              <label htmlFor="vibe-tool-desc">一句话说明</label>
              <TextField
                id="vibe-tool-desc"
                value={description}
                placeholder="说明这个小工具能帮你完成什么"
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="pp-vibe-preview-box">
              <div className="pp-vibe-preview-meta">
                <span>
                  自动表单字段：{previewFields.length > 0 ? previewFields.map((f) => f.label).join("、") : "JSON 参数"}
                </span>
                <span>
                  权限：{draft.permissions.length > 0
                    ? draft.permissions.map((p) => PERMISSION_LABELS[p] ?? p).join(" / ")
                    : "零权限 · 纯本地计算"}
                </span>
              </div>
              <div className="pp-schema-switch-row" style={{ marginTop: 8 }}>
                <div className="pp-schema-field-copy">
                  <span className="pp-schema-label">常驻闪派工具栏</span>
                  <span className="pp-schema-desc">开启后可直接从闪派框与 ⌘K 一键打开运行</span>
                </div>
                <Switch
                  checked={showInLauncher}
                  aria-label="常驻闪派工具栏"
                  onChange={(e) => setShowInLauncher(e.target.checked)}
                />
              </div>
            </div>

            <details className="pp-vibe-code-details">
              <summary>查看或微调执行脚本（command.mjs）</summary>
              <textarea
                className="keyline-input pp-schema-textarea pp-mono"
                rows={10}
                spellCheck={false}
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </details>

            <details className="pp-vibe-code-details">
              <summary>沙盒样例试跑（发布前验证）</summary>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                <textarea
                  className="keyline-input pp-schema-textarea pp-mono"
                  rows={4}
                  spellCheck={false}
                  value={testInputJson}
                  onChange={(e) => setTestInputJson(e.target.value)}
                  placeholder='{"text": "测试内容"}'
                />
                <div>
                  <Button
                    variant="glass"
                    type="button"
                    disabled={testing || !code.trim()}
                    onClick={() => { void handleTestDraft(); }}
                  >
                    {testing ? "沙盒试跑中…" : "运行样例测试"}
                  </Button>
                </div>
                {testOutput && (
                  <pre className="pp-mono" style={{ margin: 0, padding: 8, borderRadius: 8, background: "rgba(34,197,94,0.08)", fontSize: 12, maxHeight: 160, overflow: "auto", whiteSpace: "pre-wrap" }}>
                    {testOutput}
                  </pre>
                )}
                {testError && <div className="pp-schema-err">{testError}</div>}
              </div>
            </details>
          </>
        )}

        {error && <div className="pp-schema-err">{error}</div>}
      </div>
    </Modal>
  );
}

export function MicroToolRunnerModal({
  tool,
  initialInput,
  onClose,
  onChanged,
  onOpenTool,
  onOpenLink,
}: {
  tool: ToolRegistryRecord | null;
  initialInput?: Record<string, unknown>;
  onClose: () => void;
  onChanged?: () => void;
  onOpenTool?: (toolId: string, initialInput?: Record<string, unknown>) => void;
  onOpenLink?: (url: string) => void;
}) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busyMeta, setBusyMeta] = useState(false);
  const [exportNotice, setExportNotice] = useState("");

  useEffect(() => {
    setRunning(false);
    setResult(null);
    setError(null);
    setConfirmDelete(false);
    setBusyMeta(false);
    setExportNotice("");
  }, [tool?.id]);

  if (!tool) return null;

  const isA2UIPanel = toolSupportsA2UIPanel(tool);

  const handleRun = async (args: Record<string, unknown>) => {
    if (running) return;
    setRunning(true);
    setError(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: tool.id,
          input: args,
          actor: "human",
        },
      });
      setResult({
        output: res.output,
        artifacts: res.artifacts,
        ...(res.a2ui ? { a2ui: res.a2ui } : {}),
        ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
        durationMs: res.durationMs,
      });
      onChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "运行微工具失败。");
    } finally {
      setRunning(false);
    }
  };

  const handleToggleLauncher = async (next: boolean) => {
    if (busyMeta) return;
    setBusyMeta(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_launcher",
        args: { id: tool.id, showInLauncher: next },
      });
      onChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新闪派展示状态失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleExportKltool = async () => {
    if (busyMeta) return;
    setBusyMeta(true);
    setError(null);
    try {
      const res = await invoke<{ filename: string; json: string }>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      const blob = new Blob([res.json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = res.filename || `${tool.slug}.kltool.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportNotice(`已导出 ${res.filename}`);
      window.setTimeout(() => setExportNotice(""), 2400);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出 .kltool 工具包失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleDelete = async () => {
    if (busyMeta) return;
    setBusyMeta(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_delete",
        args: { id: tool.id },
      });
      onChanged?.();
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "删除小工具失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const permBadges = tool.permissions.length > 0
    ? tool.permissions.map((p) => PERMISSION_LABELS[p] ?? p)
    : ["零权限 · 沙箱本地执行"];

  return (
    <Modal
      open
      className={isA2UIPanel ? "agent-form-modal a2ui-tool-modal" : "agent-form-modal pp-vibe-tool-modal"}
      title={tool.title}
      description={isA2UIPanel ? (tool.description || "0-Token A2UI 交互面板") : (tool.description || "本地微工具 · 零 Token 即点即用")}
      onCancel={onClose}
      actions={(
        <div className="pp-vibe-runner-footer">
          <div className="pp-vibe-runner-footer-left" style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
            {isA2UIPanel && (
              <Button
                variant="glass"
                size="small"
                onClick={() => {
                  void openPinnedToolWindow({ toolId: tool.id, title: tool.title, initialInput })
                    .then(() => onClose())
                    .catch(() => {});
                }}
              >
                弹出置顶独立窗 ↗
              </Button>
            )}
            {tool.sourceKind !== "builtin" && (
              <>
                <button
                  type="button"
                  className="pp-text-link"
                  disabled={busyMeta}
                  onClick={() => { void handleExportKltool(); }}
                >
                  {exportNotice || "导出 .kltool"}
                </button>
                {confirmDelete ? (
                  <>
                    <button
                      type="button"
                      className="pp-text-link"
                      data-destructive="true"
                      disabled={busyMeta}
                      onClick={() => { void handleDelete(); }}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="pp-text-link"
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="pp-text-link"
                    data-destructive="true"
                    onClick={() => setConfirmDelete(true)}
                  >
                    删除小工具
                  </button>
                )}
              </>
            )}
          </div>
          <Button variant="text" onClick={onClose}>关闭</Button>
        </div>
      )}
    >
      {isA2UIPanel ? (
        <div className="a2ui-tool-modal-stage">
          <ToolPanelHost
            toolId={tool.id}
            title={tool.title}
            initialInput={initialInput}
            onOpenTool={onOpenTool}
            onUsageChanged={onChanged}
          />
        </div>
      ) : (
        <>
          <div className="pp-vibe-runner-head-meta">
            <div className="pp-vibe-perm-list">
              {permBadges.map((label) => (
                <span key={label} className="pp-vibe-badge">{label}</span>
              ))}
              {tool.humanRunCount > 0 && (
                <span className="pp-vibe-meta-muted">已使用 {tool.humanRunCount} 次</span>
              )}
            </div>
            <label className="pp-vibe-launcher-toggle">
              <span>闪派可见</span>
              <Switch
                checked={tool.showInLauncher}
                disabled={busyMeta}
                aria-label="在闪派中显示"
                onChange={(e) => { void handleToggleLauncher(e.target.checked); }}
              />
            </label>
          </div>

          <ToolSchemaForm
            schema={tool.inputSchema}
            submitLabel="立即运行（0 Token）"
            running={running}
            disabled={!tool.enabled}
            result={result}
            error={error}
            onRun={handleRun}
            onOpenLink={onOpenLink}
          />
        </>
      )}
    </Modal>
  );
}
