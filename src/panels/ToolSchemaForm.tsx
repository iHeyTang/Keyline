import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button, CapsuleSelect, Modal, SegmentedCapsule, Switch, TextField } from "../../packages/ui/index.js";
import { applyA2UIMessages, type A2UIResponse } from "../../packages/agent/a2ui.ts";
import type { Artifact } from "../../packages/agent/protocol.ts";
import { A2UIErrorBoundary } from "../a2ui/A2UIErrorBoundary";
import { KeylineA2UIRenderer } from "../a2ui/KeylineA2UIRenderer";
import {
  coerceFormValues, defaultFormValues, extractSchemaFields, formatToolOutput,
} from "../shared/tool-schema-form";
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
  submitLabel = "运行工具",
  running = false,
  disabled = false,
  result,
  error,
  onRun,
  onOpenLink,
}: {
  schema?: Record<string, unknown> | null;
  submitLabel?: string;
  running?: boolean;
  disabled?: boolean;
  result?: ToolExecutionDisplayResult | null;
  error?: string | null;
  onRun: (args: Record<string, unknown>) => Promise<void> | void;
  onOpenLink?: (url: string) => void;
}) {
  const fields = useMemo(() => extractSchemaFields(schema), [schema]);
  const schemaSignature = useMemo(() => JSON.stringify(schema ?? {}), [schema]);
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
        setJsonError("请输入合法的 JSON 对象。");
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setJsonError("参数根节点必须是 JSON 对象（{ ... }）。");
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
    <div className="pp-schema-form-wrap" onKeyDown={handleKeyDown}>
      <div className="pp-schema-form-head">
        <span className="pp-insp-heading" style={{ margin: 0 }}>
          {fields.length > 0 ? `输入参数（${fields.length} 项）` : "输入参数（JSON）"}
        </span>
        {fields.length > 0 && (
          <SegmentedCapsule aria-label="参数填写模式">
            <Button variant="capsule" aria-pressed={inputMode === "form"} onClick={() => switchMode("form")}>
              自动表单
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
                      {field.kind === "select" ? "枚举" : field.kind}
                    </span>
                  </div>
                  {field.description && <div className="pp-schema-desc">{field.description}</div>}

                  {field.kind === "select" && field.enumValues ? (
                    <CapsuleSelect
                      id={fieldId}
                      variant="compact"
                      disabled={disabled || running}
                      selectedLabel={String(val || (field.required ? field.enumValues[0] : "不指定（可选）"))}
                      value={String(val ?? "")}
                      onChange={(e) => {
                        setValues((prev) => ({ ...prev, [field.name]: e.target.value }));
                        if (err) setFieldErrors((prev) => { const n = { ...prev }; delete n[field.name]; return n; });
                      }}
                    >
                      {!field.required && <option value="">不指定（可选）</option>}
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
                      placeholder={field.placeholder ?? (field.kind === "json" ? '{ "key": "value" }' : `输入 ${field.label}…`)}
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
                      placeholder={field.placeholder ?? `输入 ${field.label}…`}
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
              placeholder='{ "text": "示例输入" }'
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
            {running ? "正在执行…" : `${submitLabel} (${mac ? "⌘↵" : "Ctrl+↵"})`}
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
              重置参数
            </Button>
          )}
        </div>
      </form>

      {error && (
        <div className="pp-tool-result-card" data-tone="error" role="alert">
          <div className="pp-tool-result-head">
            <span className="pp-tool-result-title">执行出错</span>
          </div>
          <div className="pp-tool-result-error">{error}</div>
        </div>
      )}

      {result && !error && (
        <div className="pp-tool-result-card" data-tone="ok">
          <div className="pp-tool-result-head">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className="pp-dot" data-state="ok" />
              <span className="pp-tool-result-title">运行结果</span>
              {typeof result.durationMs === "number" && (
                <span className="pp-mono pp-tool-duration">{result.durationMs} ms</span>
              )}
            </div>
            {formattedOutput && formattedOutput.text && (
              <Button variant="glass" size="small" onClick={() => { void handleCopyOutput(); }}>
                {copied ? "已复制" : "复制结果"}
              </Button>
            )}
          </div>

          {inlineA2UISurface ? (
            <div style={{ marginBottom: 8 }}>
              <A2UIErrorBoundary resetKey={inlineA2UISurface} contextLabel="ToolSchemaForm">
                <KeylineA2UIRenderer
                  surface={inlineA2UISurface}
                  onDataChange={() => {}}
                  onUserAction={() => {}}
                />
              </A2UIErrorBoundary>
            </div>
          ) : result.viewHtml ? (
            <SandboxedHtmlFrame
              mode="interactive"
              html={result.viewHtml}
              title="微工具视图预览"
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
            <div className="pp-empty-note" style={{ padding: "8px 0" }}>执行完成（无文本输出）。</div>
          ) : null}

          {result.artifacts && result.artifacts.length > 0 && (
            <div className="pp-tool-artifacts">
              <div className="pp-insp-heading">生成产物（{result.artifacts.length}）</div>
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
          actions={<Button variant="filled" onClick={() => setPreviewArtifact(null)}>关闭</Button>}
        >
          <AgentArtifactPreview artifact={previewArtifact} onOpenLink={onOpenLink ?? (() => {})} />
        </Modal>
      )}
    </div>
  );
}
