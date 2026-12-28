import { useRef } from "react";
import { CapsuleSelect, Switch } from "../../packages/ui/index.js";
import type { AutomationToolGateMode, ScheduleSetupField, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { ToolDraft, scheduleEditorState } from "../shared/schedule-editor";
import { useI18n } from "../shared/i18n";
import "./schedule-steps.css";

type Model = ReturnType<typeof scheduleEditorState>;

export function ScheduleSteps({ tools, toolId, onTool, draft, onDraft, model, onVariable, mode, onMode, withPrompt }: {
  tools: ToolRegistryRecord[];
  toolId: string;
  onTool: (id: string) => void;
  draft: ToolDraft;
  onDraft: (input: ToolDraft) => void;
  model: Model;
  onVariable: (key: string, value: string) => void;
  mode: AutomationToolGateMode;
  onMode: (mode: AutomationToolGateMode) => void;
  withPrompt: boolean;
}) {
  const { tr } = useI18n();
  const tool = tools.find(t => t.id === toolId);
  const fixedValues = useRef(new Map<string, string>());
  const gateLabels = withPrompt ? {
    always: tr("每次都分析", "Analyze every run"),
    on_non_empty: tr("工具有结果时分析", "Only when the tool returns data"),
    on_change: tr("工具结果有变化时分析", "Only when the tool output changes"),
  } : {
    always: tr("保留每次结果", "Keep every result"),
    on_non_empty: tr("仅保留有内容的结果", "Only nonempty results"),
    on_change: tr("仅保留有变化的结果", "Only changed results"),
  };
  const sources = {
    "{{date}}": tr("执行日期", "Run date"),
    "{{time}}": tr("执行时间", "Run time"),
    "{{datetime}}": tr("执行日期和时间", "Run date and time"),
    "{{toolOutput}}": tr("小工具结果", "Tool output"),
  };
  const none = tr("不使用小工具", "No tool");
  return <>
    {(tools.length > 0 || toolId || model.requiresTool) && <div className="pp-onboard-field">
      <label className="pp-onboard-label" htmlFor="sched-tool">{tr("先运行小工具", "Run a tool first")}
        <span className="pp-onboard-optional">{model.requiresTool ? tr("必选", "Required") : tr("选填", "Optional")}</span>
      </label>
      <CapsuleSelect id="sched-tool" className="pp-onboard-select" variant="compact" value={toolId}
        selectedLabel={tool?.title ?? (toolId ? tr("工具不可用", "Tool unavailable") : none)}
        onChange={e => onTool(e.target.value)}>
        <option value="">{none}</option>
        {toolId && !tool && <option disabled value={toolId}>{tr("工具不可用", "Tool unavailable")}</option>}
        {tools.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
      </CapsuleSelect>
      {!tools.length && <small>{tr("暂无可用的小工具，请先在工具页安装或启用。", "Install or enable a tool in Tools first.")}</small>}
    </div>}
    {tool && <div className="pp-sched-fields">
      {model.choices.length > 1 && <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="sched-input-kind">{tr("数据来源", "Data source")}</label>
        <CapsuleSelect id="sched-input-kind" className="pp-onboard-select" variant="compact"
          value={model.fields[0]?.name} selectedLabel={model.choices.find(f => f.name === model.fields[0]?.name)?.choiceLabel ?? ""}
          onChange={e => onDraft({ ...draft, inputField: e.target.value })}>
          {model.choices.map(f => <option key={f.name} value={f.name}>{f.choiceLabel}</option>)}
        </CapsuleSelect>
      </div>}
      <div className="pp-sched-inputs">{model.fields.map((field, index) => {
        const id = "sched-input-" + index;
        const value = draft.values[field.name];
        const set = (v: unknown) => onDraft({ ...draft, values: { ...draft.values, [field.name]: v } });
        const error = model.issues.find(i => i.target === id)?.message;
        const shared = { id, required: field.required, value: String(value ?? ""), placeholder: field.placeholder, maxLength: field.maxLength, "aria-invalid": Boolean(error) };
        return <div className="pp-onboard-field" data-kind={field.kind} key={field.name}>
          <label className="pp-onboard-label" htmlFor={id}>{field.label}{field.required ? " *" : ""}</label>
          {field.kind === "boolean" ? <Switch id={id} checked={Boolean(value)} onChange={e => set(e.target.checked)} />
            : field.kind === "select" ? <CapsuleSelect {...shared} className="pp-onboard-select" variant="compact"
                selectedLabel={String(value || tr("请选择", "Select"))} onChange={e => set(e.target.value)}>
                {!field.required && <option value="">{tr("不指定", "None")}</option>}
                {field.enumValues?.map(v => <option key={v} value={v}>{v}</option>)}
              </CapsuleSelect>
            : field.kind === "textarea" || field.kind === "json"
              ? <textarea {...shared} rows={3} className="pp-onboard-textarea" onChange={e => set(e.target.value)} />
              : <input {...shared} className="pp-onboard-input" type={["integer", "number"].includes(field.kind) ? "number" : "text"}
                  step={field.kind === "integer" ? 1 : "any"} onChange={e => set(e.target.value)} />}
          {error && String(value ?? "").trim() ? <small role="alert">{error}</small> : field.description && <small>{field.description}</small>}
        </div>;
      })}</div>
      {(!model.fields.length || draft.hasExtra) && <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="sched-tool-raw">{model.fields.length
          ? tr("原配置中的其他输入（JSON 对象）", "Other saved inputs (JSON object)")
          : tr("工具输入（可选 JSON 对象）", "Tool input (optional JSON object)")}</label>
        <textarea className="pp-onboard-textarea" id="sched-tool-raw" rows={2} value={draft.raw} placeholder="{}"
          onChange={e => onDraft({ ...draft, raw: e.target.value })} />
      </div>}
      <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="sched-gate">{withPrompt ? tr("何时请伙伴分析", "When to involve the Partner") : tr("何时输出结果", "When to return a result")}</label>
        <CapsuleSelect id="sched-gate" className="pp-onboard-select" variant="compact" value={mode} selectedLabel={gateLabels[mode]}
          onChange={e => onMode(e.target.value as AutomationToolGateMode)}>
          {Object.entries(gateLabels).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </CapsuleSelect>
        {withPrompt && mode !== "always" && <small>{mode === "on_change"
          ? tr("首次有结果时分析。空结果或内容与上次一致时跳过 AI。", "Analyze the first result. Skip AI for empty or unchanged output.")
          : tr("工具返回空结果时跳过 AI。", "Skip AI when the tool returns no data.")}</small>}
      </div>
      {!withPrompt && <small>{tr("只运行小工具。填写执行内容后将结果交给伙伴。", "Tool only. Add instructions to pass its result to a Partner.")}</small>}
    </div>}
    {model.keys.map((key, index) => {
      const v = model.variableValues[key];
      const source = Object.hasOwn(sources, v) ? v as keyof typeof sources : "";
      const fixed = tr("固定值", "Fixed value");
      const id = "sched-var-" + index;
      return <div className="pp-onboard-field" key={key}>
        <label className="pp-onboard-label" htmlFor={id}>{key}</label>
        <div className="pp-sched-var">
          <CapsuleSelect id={id} className="pp-onboard-select" variant="compact" value={source}
            selectedLabel={source ? sources[source] : fixed} onChange={e => {
              if (!source) fixedValues.current.set(key, v);
              onVariable(key, e.target.value || fixedValues.current.get(key) || "");
            }}>
            <option value="">{fixed}</option>
            {Object.entries(sources).map(([k, label]) => <option key={k} value={k} disabled={!tool && k === "{{toolOutput}}"}>{label}</option>)}
          </CapsuleSelect>
          {!source && <input className="pp-onboard-input" id={"sched-value-" + index} aria-label={key} required value={v}
            placeholder={tr("每次使用相同内容", "Use the same value every run")} onChange={e => onVariable(key, e.target.value)} />}
        </div>
      </div>;
    })}
  </>;
}

export function ScheduleSetupNote({ fields }: { fields: ScheduleSetupField[] }) {
  const { tr } = useI18n();
  const labels = {
    agent: tr("伙伴", "Partner"), project: tr("关联空间", "Linked Space"), tool: tr("小工具", "Tool"),
    input: tr("工具输入", "Tool input"), shortcut: tr("指令及变量", "Shortcut and variables"),
    notification: tr("通知去向", "Notifications"), time: tr("执行时间", "Time"),
  };
  return <div className="pp-sched-note" role="status">
    {tr("导入的规则已暂停。请核对{names}，保存后再开启。", "Imported rule paused. Check {names}, save, then enable the rule.",
      { names: fields.map(f => labels[f]).join(tr("、", ", ")) })}
  </div>;
}

export function SchedulePreview({ tool, agent, gate, onlyChanges, destination, project, when, prompt }: {
  tool?: string; agent?: string; gate: AutomationToolGateMode; onlyChanges: boolean;
  destination?: string; project?: string; when: string; prompt?: string;
}) {
  const { tr } = useI18n();
  const policy = !agent && !tool ? tr("请填写执行内容或选择小工具", "Enter instructions or select a tool")
    : !agent && gate === "on_change" ? tr("本地比对，仅输出变化的结果", "Check locally and return changes only")
    : !agent && gate === "on_non_empty" ? tr("仅输出非空的工具结果", "Only nonempty tool results")
    : !agent ? tr("无需伙伴分析", "No Partner analysis")
    : tool && gate === "on_change" ? tr("有结果且变化时交给 {name}", "Send changed, nonempty results to {name}", { name: agent })
    : tool && gate === "on_non_empty" ? tr("有结果时交给 {name}", "Send nonempty results to {name}", { name: agent })
    : tr("每次由 {name} 处理", "Run with {name} every time", { name: agent });
  return <div className="pp-sched-review">
    <details onToggle={e => {
      if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: "nearest" });
    }}>
      <summary>{tr("预览执行步骤", "Preview steps")}</summary>
      <dl>
        <dt>{tr("触发条件", "Trigger")}</dt>
        <dd>{[when, project, tool].filter(Boolean).join(" · ")}</dd>
        <dt>{tr("执行方式", "Action")}</dt>
        <dd>{policy}{prompt && <div className="pp-sched-prompt">{prompt}</div>}</dd>
        <dt>{tr("结果去向", "Delivery")}</dt>
        <dd>{destination || tr("仅保留在工作台", "Workspace only")}{onlyChanges ? tr(" · 最终结果相同时静默", " · Suppress unchanged results") : ""}</dd>
      </dl>
      <small>{tr("这里只检查配置，不会运行工具、调用模型、对外发送或更改上次结果。", "Configuration only. No tools, models, deliveries or changes to previous results.")}</small>
    </details>
  </div>;
}
