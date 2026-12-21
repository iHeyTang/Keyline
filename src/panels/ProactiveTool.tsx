import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { ProactiveSuggestion } from "../../packages/agent/proactive-types.ts";
import { localToolKind, localToolSpec, runLocal } from "../../packages/agent/proactive-tool-templates.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useI18n } from "../shared/i18n";
import { coerceFormValues, defaultFormValues, extractSchemaFields, formatToolOutput } from "../shared/tool-schema-form.ts";
import "./proactive-tool.css";

interface Props {
  suggestion: ProactiveSuggestion;
  orgId: string;
  onSaved: (id?: string) => void;
  onClose: () => void;
  onOpen?: (id: string) => void;
}

type Conflict = { existingId: string; enabled: boolean };
type Draft = { draftId: string; inputSchema: Record<string, unknown>; description: string };
type Trial = { output: unknown; receipt: string };

function TrialOutput({ text }: { text: string }) {
  const { tr } = useI18n();
  const [status, setStatus] = useState<"copied" | "failed">();
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(undefined), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  return <>
    <div className="pt-output-label">
      <span>{tr("试运行结果", "Test output")}</span>
      <button type="button" className="pt-link" onClick={() => {
        void copyTextToClipboard(text).then(() => setStatus("copied"), () => setStatus("failed"));
      }}>{status === "copied" ? tr("已复制", "Copied") : tr("复制结果", "Copy result")}</button>
    </div>
    {status === "failed" && <p role="alert">{tr("请选中下方结果并手动复制。", "Select the result below to copy manually.")}</p>}
    <pre className="pt-output" aria-label={tr("试运行结果", "Test output")}>{text}</pre>
  </>;
}

export function ProactiveTool(props: Props) {
  const { suggestion, orgId } = props;
  return <TrialPanel key={JSON.stringify([orgId, suggestion.key, suggestion.evidence, suggestion.variables])} {...props} />;
}

function TrialPanel({ suggestion, orgId, onSaved, onClose, onOpen }: Props) {
  const { tr, locale, isEn } = useI18n();
  const kind = localToolKind(suggestion.kind, suggestion.slug);
  const local = kind && localToolSpec(kind, isEn);
  const [title, setTitle] = useState((local?.title || suggestion.title).slice(0, 64));
  const [brief, setBrief] = useState((suggestion.brief || suggestion.title).slice(0, 2000));
  const [draft, setDraft] = useState<Draft>();
  const [tested, setTested] = useState<Trial>();
  const [confirming, setConfirming] = useState(false);
  const [conflict, setConflict] = useState<Conflict>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"draft" | "test" | "save">();
  const waiting = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const fields = extractSchemaFields(local?.inputSchema ?? draft?.inputSchema);
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const initial = defaultFormValues(fields);
    for (const field of fields) {
      const amount = suggestion.variables?.[field.name];
      if (typeof amount === "number" && Number.isFinite(amount)) initial[field.name] = amount;
    }
    return initial;
  });
  const [moreCosts, setMoreCosts] = useState(Boolean(values.refund || values.ads));
  const inputs = coerceFormValues(fields, values);
  let preview: ReturnType<typeof runLocal> | undefined;
  let invalid = "";
  if (kind && inputs.ok) {
    try { preview = runLocal(kind, inputs.value, isEn); }
    catch (e) { invalid = e instanceof Error ? e.message : String(e); }
  }
  const canSave = !!(inputs.ok && (kind ? preview != null : tested?.receipt));
  const output = typeof preview === "string" ? preview : tested && formatToolOutput(tested.output).text;
  const invokeTool = <T,>(action: string, args: Record<string, unknown>) => invoke<T>("agent_workspace_rpc", {
    method: "proactive_tool", args: { orgId, action, locale, ...args },
  });

  async function run(action: "draft" | "test" | "save") {
    if (waiting.current) return;
    waiting.current = true;
    setBusy(action);
    setError("");
    setConflict(undefined);
    try {
      if (action === "draft") {
        const result = await invokeTool<Draft | Conflict>("draft", { title, brief });
        if (!active.current) return;
        if ("existingId" in result) { setConflict(result); return; }
        setTested(undefined);
        setDraft(result);
        setValues(defaultFormValues(extractSchemaFields(result.inputSchema)));
      } else if (!inputs.ok) {
        setError(Object.values(inputs.errors)[0]);
      } else if (action === "test" && draft) {
        setTested(undefined);
        const result = await invokeTool<Trial>("test", { draftId: draft.draftId, input: inputs.value });
        if (active.current) setTested(result);
      } else if (action === "save" && canSave && confirming) {
        const result = await invokeTool<{id: string} | Conflict>("save", {
          title, confirmed: true, ...(kind
            ? { kind: suggestion.kind, slug: suggestion.slug, input: inputs.value, preview }
            : { draftId: draft?.draftId, receipt: tested?.receipt }),
        });
        if (!active.current) return;
        if ("existingId" in result) setConflict(result);
        else onSaved(result.id);
      }
    } catch (failure) {
      if (active.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      waiting.current = false;
      if (active.current) setBusy(undefined);
    }
  }

  const name = <label className="pt-name">
    <span>{tr("工具名称", "Tool name")}</span>
    <input value={title} aria-label={tr("工具名称", "Tool name")} disabled={!!busy} maxLength={64}
      onChange={e => { setTitle(e.target.value); setConflict(undefined); setError(""); }} />
  </label>;

  function fieldValue(key: string, value: unknown) {
    setValues(prev => ({ ...prev, [key]: value }));
    setTested(undefined);
    setConfirming(false);
    setConflict(undefined);
    setError("");
  }

  const adjust = () => {
    setDraft(undefined);
    setTested(undefined);
    setConfirming(false);
    setError("");
    setConflict(undefined);
  };

  return <div className="pt-tool" aria-busy={!!busy}
    onKeyDown={e => {
      // Input in the trial must never hit the chat composer's submit shortcut.
      if (e.key !== "Tab") e.stopPropagation();
      if (e.key === "Escape" && !busy && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (confirming) setConfirming(false);
        else onClose();
      }
    }}>
    {!kind && !draft && <>
      {name}
      <label className="pt-name">
        <span>{tr("处理规则", "What should the tool do?")}</span>
        <textarea rows={3} maxLength={2000} disabled={!!busy} value={brief}
          onChange={e => { setBrief(e.target.value); setError(""); }}/>
      </label>
      <p>{tr("仅将上方名称和规则交给模型生成本地工具，可能消耗额度。请移除私人信息。", "Only the name and instructions above go to the model. Usage may apply. Remove private details.")}</p>
    </>}
    {draft && <p>{draft.description}</p>}
    {fields.length > 0 && <div className="pt-fields" data-calculator={kind === "profit" && !moreCosts || undefined}>
      {fields.map(f => {
        if (kind === "profit" && !moreCosts && (f.name === "ads" || f.name === "refund")) return null;
        const value = values[f.name];
        const props = {
          disabled: !!busy, "aria-label": f.label, value: String(value ?? ""),
          onChange: (e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>) =>
            fieldValue(f.name, e.target.value),
        };
        return <label key={f.name} className="pt-field" data-kind={f.kind}>
          <span>{f.label}{draft && f.required ? " *" : ""}</span>
          {f.kind === "boolean" ? <input type="checkbox" disabled={!!busy} checked={!!value}
            onChange={e => fieldValue(f.name, e.target.checked)} />
            : f.kind === "select" ? <select className="keyline-select" {...props}>
              {!f.required && <option value="">—</option>}
              {f.enumValues?.map(v => <option key={v} value={v}>{v}</option>)}
            </select>
            : f.kind === "textarea" ? <textarea {...props} rows={3} maxLength={f.maxLength ?? 32_000} />
            : <input {...props} type={f.kind === "string" ? "text" : "number"}
              maxLength={f.maxLength} step={f.kind === "integer" ? 1 : "any"} />}
          {draft && f.description && <small>{f.description}</small>}
        </label>;
      })}
    </div>}
    {kind === "profit" && !moreCosts && <button type="button" className="pt-link"
      disabled={!!busy} onClick={() => setMoreCosts(true)}>{tr("＋ 退款损耗和广告费", "+ Refund loss and advertising")}</button>}
    {kind === "discount-price" && <p>{local?.description}</p>}
    {preview != null && typeof preview !== "string" && <dl className="pt-results" aria-live="polite">
      {Object.entries(preview).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>}
    {output && <TrialOutput key={output} text={output} />}
    {invalid && <p role="alert">{invalid}</p>}
    {kind && kind !== "discount-price" && <details><summary>{tr("处理规则", "How it works")}</summary>
      <p>{local?.description}</p>
    </details>}
    {confirming && <>
      {name}
      <p>{kind ? tr("只保存计算或处理规则。本次填写的内容不会保存。", "Only the rules are saved. Sample inputs stay temporary.")
        : tr("请核对样例结果。该工具不申请额外权限，保存后可从「工具」使用。", "Check the output against your sample. No extra permissions are requested. Find the saved tool in Tools.")}</p>
    </>}
    {conflict && <p role="alert">{tr("已有同名工具。如需另存，请修改名称。", "A tool already has this name. Rename to save a copy.")}
      {onOpen && conflict.enabled && <button type="button" className="pt-link" onClick={() => onOpen(conflict.existingId)}>{tr("打开已有工具", "Open existing tool")}</button>}
    </p>}
    {error && <p role="alert">{error}</p>}
    <div className="pt-actions">
      {confirming ? <>
        <button type="button" disabled={!!busy} onClick={() => { setConfirming(false); setError(""); setConflict(undefined); }}>{tr("取消", "Cancel")}</button>
        <button type="button" data-primary disabled={!!busy || !title.trim() || !canSave || !!conflict}
          onClick={() => void run("save")}>{busy === "save" ? tr("核对并保存中…", "Saving…") : tr("确认保存", "Confirm save")}</button>
      </> : <>
        {draft && <button type="button" disabled={!!busy} onClick={adjust}>{tr("调整规则", "Edit rules")}</button>}
        {draft && <button type="button" disabled={!!busy} onClick={() => void run("test")}>
          {busy === "test" ? tr("试运行中…", "Testing…") : tested ? tr("再次测试", "Test again") : tr("试运行", "Test")}
        </button>}
        {!draft && !kind && <button type="button" disabled={!!busy || !!conflict || !brief.trim() || !title.trim()} data-primary onClick={() => void run("draft")}>
          {busy === "draft" ? tr("生成中…", "Preparing…") : tr("生成试用版", "Prepare trial")}
        </button>}
        {(kind || tested) && <button type="button" disabled={!canSave || !!busy} data-primary onClick={() => setConfirming(true)}>
          {tr("保存到工具", "Save to Tools")}
        </button>}
      </>}
    </div>
  </div>;
}
