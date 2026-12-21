import { invoke } from "@tauri-apps/api/core";
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type Ref } from "react";
import { Button, CapsuleSelect, Modal, SegmentedCapsule, Switch, TextField } from "../../packages/ui/index.js";
import { applyA2UIMessages, type A2UIResponse } from "../../packages/agent/a2ui.ts";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { A2UIErrorBoundary } from "../a2ui/A2UIErrorBoundary";
import { KeylineA2UIRenderer } from "../a2ui/KeylineA2UIRenderer";
import {
  coerceFormValues, defaultFormValues, extractSchemaFields, formatToolOutput,
} from "../shared/tool-schema-form";
import { captureToolViewContext, cleanToolViewContext, type ToolContextCapture } from "../shared/tool-view-context";
import { useI18n } from "../shared/i18n";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";

export interface ToolExecutionDisplayResult {
  output: unknown;
  artifacts?: (Artifact & { previewLink?: string })[];
  a2ui?: A2UIResponse;
  viewHtml?: string;
  durationMs?: number;
}

export function ToolSchemaForm({
  schema,
  submitLabel,
  running = false,
  disabled = false,
  result,
  error,
  onRun,
  onScheduleResult,
  onOpenLink,
  captureContextRef,
}: {
  schema?: Record<string, unknown> | null;
  submitLabel?: string;
  running?: boolean;
  disabled?: boolean;
  result?: ToolExecutionDisplayResult | null;
  error?: string | null;
  onRun: (args: Record<string, unknown>) => Promise<void> | void;
  onScheduleResult?: () => void;
  onOpenLink?: (url: string) => void;
  captureContextRef?: Ref<ToolContextCapture>;
}) {
  const { tr } = useI18n();
  const contextRoot = useRef<HTMLDivElement>(null);
  const frameContext = useRef<ToolContextCapture>(null);
  useImperativeHandle(captureContextRef, () => async () => {
    const parent = captureToolViewContext(contextRoot.current);
    const frame = await frameContext.current?.();
    return frame ? cleanToolViewContext({
      selection: frame.selection ?? parent.selection,
      visibleText: [frame.visibleText, parent.visibleText].filter(Boolean).join("\n"),
    }) : parent;
  }, []);
  const effectiveSubmitLabel = submitLabel ?? tr("运行工具", "Run Tool");
  const schemaSignature = useMemo(() => JSON.stringify(schema ?? {}), [schema]);
  // A successful run refreshes the catalog, often returning a fresh copy of the same schema.
  const fields = useMemo(() => extractSchemaFields(JSON.parse(schemaSignature)), [schemaSignature]);
  const [inputMode, setInputMode] = useState<"form" | "json">(fields.length > 0 ? "form" : "json");
  const [values, setValues] = useState<Record<string, unknown>>(() => defaultFormValues(fields));
  const [rawJson, setRawJson] = useState<string>("{}");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [jsonError, setJsonError] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);

  useEffect(() => {
    const nextDefaults = defaultFormValues(fields);
    setValues(nextDefaults);
    setRawJson(JSON.stringify(nextDefaults, null, 2));
    setInputMode(fields.length > 0 ? "form" : "json");
    setFieldErrors({});
    setJsonError("");
  }, [schemaSignature, fields]);

  const switchMode = (next: "form" | "json") => {
    if (next === inputMode) return;
    if (next === "json") {
      const coerced = coerceFormValues(fields, values);
      setRawJson(JSON.stringify(coerced.ok ? coerced.value : values, null, 2));
      setJsonError("");
    }
    setInputMode(next);
  };

  const submitForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (running || disabled) return;
    if (inputMode === "json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson.trim() || "{}");
      } catch {
        setJsonError(tr("请输入合法的 JSON 对象。", "Please enter a valid JSON object."));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setJsonError(tr("参数根节点必须是 JSON 对象（{ ... }）。", "Root arguments must be a JSON object ({ ... })."));
        return;
      }
      setJsonError("");
      await onRun(parsed as Record<string, unknown>);
      return;
    }

    const coerced = coerceFormValues(fields, values);
    if (!coerced.ok) {
      setFieldErrors(coerced.errors);
      return;
    }
    setFieldErrors({});
    await onRun(coerced.value);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitForm();
    }
  };

  const formattedOutput = useMemo(
    () => (result ? formatToolOutput(result.output) : null),
    [result],
  );
  const inlineA2UISurface = useMemo(
    () => (result?.a2ui?.messages?.length ? applyA2UIMessages(null, result.a2ui.messages) : null),
    [result?.a2ui],
  );

  const handleCopyOutput = async () => {
    if (!formattedOutput || !formattedOutput.text) return;
    try {
      await invoke("copy_text", { text: formattedOutput.text });
    } catch {
      try { await navigator.clipboard.writeText(formattedOutput.text); } catch { /* ignore */ }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const mac = navigator.platform.toLowerCase().includes("mac");

  return (
    <div ref={contextRoot} className="pp-schema-form-wrap" onKeyDown={handleKeyDown}>
      <div className="pp-schema-form-head">
        <span className="pp-insp-heading" style={{ margin: 0 }}>
          {fields.length > 0
            ? tr("输入参数（{count} 项）", "Parameters ({count})", { count: fields.length })
            : tr("输入参数（JSON）", "Parameters (JSON)")}
        </span>
        {fields.length > 0 && (
          <SegmentedCapsule aria-label={tr("参数填写模式", "Parameter input mode")}>
            <Button variant="capsule" aria-pressed={inputMode === "form"} onClick={() => switchMode("form")}>
              {tr("自动表单", "Form")}
            </Button>
            <Button variant="capsule" aria-pressed={inputMode === "json"} onClick={() => switchMode("json")}>
              JSON
            </Button>
          </SegmentedCapsule>
        )}
      </div>

      <form className="pp-schema-form" onSubmit={(e) => { void submitForm(e); }}>
        {inputMode === "form" && fields.length > 0 ? (
          <div className="pp-schema-fields">
            {fields.map((field) => {
              const err = fieldErrors[field.name];
              const fieldId = `tool-field-${field.name}`;
              const val = values[field.name];
              if (field.kind === "boolean") {
                return (
                  <div key={field.name} className="pp-schema-switch-row">
                    <div className="pp-schema-field-copy">
                      <label htmlFor={fieldId} className="pp-schema-label">
                        {field.label}
                        {field.required && <span className="pp-schema-req">*</span>}
                      </label>
                      {field.description && <span className="pp-schema-desc">{field.description}</span>}
                    </div>
                    <Switch
                      id={fieldId}
                      checked={Boolean(val)}
                      disabled={disabled || running}
                      aria-label={field.label}
                      onChange={(e) => {
                        setValues((prev) => ({ ...prev, [field.name]: e.target.checked }));
                        if (err) setFieldErrors((prev) => { const n = { ...prev }; delete n[field.name]; return n; });
                      }}
                    />
                  </div>
                );
              }
              return (
                <div key={field.name} className="pp-schema-field">
                  <div className="pp-schema-label-row">
                    <label htmlFor={fieldId} className="pp-schema-label">
                      {field.label}
                      {field.required && <span className="pp-schema-req">*</span>}
                    </label>
                    <span className="pp-mono pp-schema-type">
                      {field.kind === "select" ? tr("枚举", "enum") : field.kind}
                    </span>
                  </div>
                  {field.description && <div className="pp-schema-desc">{field.description}</div>}

                  {field.kind === "select" && field.enumValues ? (
                    <CapsuleSelect
                      id={fieldId}
                      variant="compact"
                      disabled={disabled || running}
                      selectedLabel={String(val || (field.required ? field.enumValues[0] : tr("不指定（可选）", "None (optional)")))}
                      value={String(val ?? "")}
                      onChange={(e) => {
                        setValues((prev) => ({ ...prev, [field.name]: e.target.value }));
                        if (err) setFieldErrors((prev) => { const n = { ...prev }; delete n[field.name]; return n; });
                      }}
                    >
                      {!field.required && <option value="">{tr("不指定（可选）", "None (optional)")}</option>}
                      {field.enumValues.map((opt) => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </CapsuleSelect>
                  ) : field.kind === "textarea" || field.kind === "json" ? (
                    <textarea
                      id={fieldId}
                      className={`pp-schema-textarea ${field.kind === "json" ? "pp-mono" : ""}`}
                      rows={field.kind === "json" ? 4 : 3}
                      disabled={disabled || running}
                      value={String(val ?? "")}
                      placeholder={field.placeholder ?? (field.kind === "json" ? '{ "key": "value" }' : tr("输入 {label}…", "Enter {label}…", { label: field.label }))}
                      onChange={(e) => {
                        setValues((prev) => ({ ...prev, [field.name]: e.target.value }));
                        if (err) setFieldErrors((prev) => { const n = { ...prev }; delete n[field.name]; return n; });
                      }}
                    />
                  ) : (
                    <TextField
                      id={fieldId}
                      type={field.kind === "number" || field.kind === "integer" ? "number" : "text"}
                      step={field.kind === "integer" ? "1" : "any"}
                      disabled={disabled || running}
                      value={String(val ?? "")}
                      placeholder={field.placeholder ?? tr("输入 {label}…", "Enter {label}…", { label: field.label })}
                      onChange={(e) => {
                        setValues((prev) => ({ ...prev, [field.name]: e.target.value }));
                        if (err) setFieldErrors((prev) => { const n = { ...prev }; delete n[field.name]; return n; });
                      }}
                    />
                  )}
                  {err && <div className="pp-schema-err" role="alert">{err}</div>}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="pp-schema-field">
            <textarea
              className="pp-schema-textarea pp-mono"
              rows={5}
              disabled={disabled || running}
              value={rawJson}
              placeholder={tr('{ "text": "示例输入" }', '{ "text": "example input" }')}
              onChange={(e) => {
                setRawJson(e.target.value);
                if (jsonError) setJsonError("");
              }}
            />
            {jsonError && <div className="pp-schema-err" role="alert">{jsonError}</div>}
          </div>
        )}

        <div className="pp-schema-actions">
          <button
            type="submit"
            className="pp-btn-primary"
            disabled={disabled || running}
          >
            {running ? tr("正在执行…", "Running…") : `${effectiveSubmitLabel} (${mac ? "⌘↵" : "Ctrl+↵"})`}
          </button>
          {fields.length > 0 && inputMode === "form" && (
            <Button
              variant="text"
              size="small"
              disabled={disabled || running}
              onClick={() => {
                setValues(defaultFormValues(fields));
                setFieldErrors({});
              }}
            >
              {tr("重置参数", "Reset")}
            </Button>
          )}
        </div>
      </form>

      {error && (
        <div className="pp-tool-result-card" data-tone="error" role="alert">
          <div className="pp-tool-result-head">
            <span className="pp-tool-result-title">{tr("执行出错", "Execution Error")}</span>
          </div>
          <div className="pp-tool-result-error">{error}</div>
        </div>
      )}

      {result && !error && (
        <div className="pp-tool-result-card" data-tone="ok">
          <div className="pp-tool-result-head">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className="pp-dot" data-state="ok" />
              <span className="pp-tool-result-title">{tr("运行结果", "Output")}</span>
              {typeof result.durationMs === "number" && (
                <span className="pp-mono pp-tool-duration">{result.durationMs} ms</span>
              )}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {onScheduleResult && <Button variant="glass" size="small" disabled={running} onClick={onScheduleResult}>
                {tr("用这次参数定时运行", "Schedule with these inputs")}
              </Button>}
              {formattedOutput && formattedOutput.text && (
                <Button variant="glass" size="small" onClick={() => { void handleCopyOutput(); }}>
                  {copied ? tr("已复制", "Copied") : tr("复制结果", "Copy output")}
                </Button>
              )}
            </div>
          </div>

          {inlineA2UISurface ? (
            <div style={{ marginBottom: 8 }}>
              <A2UIErrorBoundary resetKey={inlineA2UISurface} contextLabel="ToolSchemaForm">
                <KeylineA2UIRenderer
                  surface={inlineA2UISurface}
                  selectChartPoints={!!captureContextRef}
                  onDataChange={() => {}}
                  onUserAction={() => {}}
                />
              </A2UIErrorBoundary>
            </div>
          ) : result.viewHtml ? (
            <SandboxedHtmlFrame
              mode="interactive"
              html={result.viewHtml}
              captureContextRef={captureContextRef ? frameContext : undefined}
              title={tr("小工具视图预览", "Micro-Tool view preview")}
              style={{
                width: "100%",
                minHeight: 220,
                maxHeight: 360,
                border: "1px solid var(--keyline-surface-border)",
                borderRadius: 10,
                background: "var(--keyline-surface-canvas)",
                marginBottom: 8,
              }}
            />
          ) : null}

          {!inlineA2UISurface && formattedOutput && formattedOutput.kind !== "empty" ? (
            <pre className="pp-tool-output-pre">{formattedOutput.text}</pre>
          ) : !inlineA2UISurface && !result.viewHtml ? (
            <div className="pp-empty-note" style={{ padding: "8px 0" }}>
              {tr("执行完成（无文本输出）。", "Completed (no text output).")}
            </div>
          ) : null}

          {result.artifacts && result.artifacts.length > 0 && (
            <div className="pp-tool-artifacts">
              <div className="pp-insp-heading">
                {tr("生成产物（{count}）", "Artifacts ({count})", { count: result.artifacts.length })}
              </div>
              <div className="agent-artifacts">
                {result.artifacts.map((art) => (
                  <AgentArtifactCard
                    key={art.id}
                    artifact={art}
                    onOpenPreview={() => setPreviewArtifact(art)}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {previewArtifact && (
        <Modal
          open
          className="agent-form-modal"
          title={previewArtifact.name}
          onCancel={() => setPreviewArtifact(null)}
          actions={<Button variant="filled" onClick={() => setPreviewArtifact(null)}>{tr("关闭", "Close")}</Button>}
        >
          <AgentArtifactPreview artifact={previewArtifact} onOpenLink={onOpenLink ?? (() => {})} />
        </Modal>
      )}
    </div>
  );
}
