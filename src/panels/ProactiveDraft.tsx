import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import type { ProactiveKind, ProactiveSuggestion } from "../../packages/agent/proactive-types.ts";
import { useI18n } from "../shared/i18n";
import { applyPlaybookVariables } from "../../packages/agent/composer-commands.ts";
import { PartnerAvatar } from "./PartnerAvatar";
import "./proactive-draft.css";

interface Props {
  suggestion: ProactiveSuggestion;
  orgId: string;
  projectId?: string;
  agentId?: string;
  channelId?: string;
  onSaved: (id?: string, savedKind?: ProactiveKind) => void;
  onClose: () => void;
  onOpen?: (id: string) => void;
}

interface Context {
  agents: { id: string; name: string; runtimeProviderId?: string }[];
  providers: { id: string; name: string }[];
  orgName: string;
  projectName?: string;
  avatar?: AgentMofliConfig;
  sources?: { name: string; revision: string; rule?: { watch: string; days: number; recovery: boolean; sales: boolean } }[];
  toolName?: string;
}

interface Preview {
  startsAt?: number;
  timeZone?: string;
  matched?: number;
  limited?: boolean;
  examples?: string[];
  output?: string;
  receipt?: string;
}

const rpc = <T,>(args: object, save = false) => invoke<T>("agent_workspace_rpc", {
  method: save ? "proactive_draft_save" : "proactive_draft_preview", args,
});
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function ProactiveDraft(props: Props) {
  const { orgId, projectId, channelId, suggestion } = props;
  return <Editor key={JSON.stringify([orgId, projectId, channelId, suggestion.key, suggestion.evidence])} {...props} />;
}

function Editor({ suggestion, orgId, agentId, projectId, channelId, onSaved, onClose, onOpen }: Props) {
  const { tr, locale, isEn } = useI18n();
  const { kind, toolId } = suggestion;
  const partner = kind === "partner";
  const skill = kind === "skill";
  const schedule = kind === "schedule";
  const watcher = kind === "watcher";
  const automated = schedule || watcher;
  const [context, setContext] = useState<Context>();
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [sample, setSample] = useState("");
  const [editing, setEditing] = useState(false);
  const [change, setChange] = useState("");
  const [trying, setTrying] = useState(false);
  const sampleBox = useRef<HTMLTextAreaElement>(null);
  const [shareConfirmed, setShareConfirmed] = useState(false);
  const [scope, setScope] = useState(projectId ? "project" : "library");
  const [form, setForm] = useState({
    title: suggestion.title, body: suggestion.brief, agentId: suggestion.agentId || agentId || "",
    slug: (suggestion.slug || suggestion.title).toLowerCase().replace(/[^\w\u4e00-\u9fff-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48),
    runtimeProviderId: "", cadence: suggestion.cadence || "daily", weekday: suggestion.weekday ?? 1,
    time: suggestion.time || "09:00", folderPath: "", extensions: "", source: suggestion.source ?? "",
  });
  const [rules, setRules] = useState(() => suggestion.brief.split("\n").filter(line => line.trim()).map(text => ({ text, checked: true })));
  const saving = useRef(false);
  const active = useRef(true);
  const library = skill && scope === "library";
  const shortcut = kind === "shortcut" || (skill && !library);
  const body = skill ? rules.filter(r => r.checked).map(r => r.text.trim()).filter(Boolean).join("\n") : form.body.trim();
  const source = context?.sources?.find(item => item.name === form.source);
  const currentAgent = context?.agents.find(a => a.id === form.agentId);
  const provider = context?.providers.find(p => p.id === form.runtimeProviderId);
  const base = { orgId, projectId, channelId, kind, toolId, roleTitle: partner ? suggestion.title : undefined };
  const conditions: Record<string, string> = {
    new: tr("仅新增缺货", "New shortages only"), gap: tr("新增或缺口变化", "New or changed shortages"),
    increase: tr("新增或缺口扩大", "New or growing shortages"), total: tr("到货成本变化", "Landed cost changed"),
    all: tr("单价、运费或成本变化", "Price, shipping or cost changed"),
  };
  const rule = source?.rule;
  const trigger = rule && [conditions[rule.watch], rule.days > 1 && (tr("连续 ", "") + rule.days + tr(" 天", " consecutive days")),
    rule.recovery && tr("恢复正常", "Recoveries"), rule.sales && tr("销售变化", "Sales changes")].filter(Boolean).join(" · ");
  const payload = { ...base, ...form, body, scope, revision: source?.revision };
  const agentRequired = shortcut || automated;

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    setError("");
    setContext(undefined);
    setPreview(undefined);
    rpc<Context>({ ...base, action: "context", title: form.title }).then(data => {
      if (cancelled) return;
      setContext(data);
      setForm(old => {
        const selected = data.agents.find(a => a.id === old.agentId) ?? (data.agents.length === 1 ? data.agents[0] : undefined);
        const runtime = data.providers.find(p => p.id === (old.runtimeProviderId || selected?.runtimeProviderId)) ?? data.providers[0];
        return { ...old, agentId: selected?.id ?? "", runtimeProviderId: runtime?.id ?? "",
          source: data.sources?.some(s => s.name === old.source) ? old.source : "" };
      });
    }).catch(e => { if (!cancelled) setError(message(e)); });
    return () => { cancelled = true; active.current = false; };
  }, [reload]);

  useEffect(() => { if (trying) sampleBox.current?.focus(); }, [trying]);

  function reset() {
    setError("");
    setPreview(undefined);
    setShareConfirmed(false);
  }
  function update(patch: Partial<typeof form>) {
    reset();
    setForm(prev => ({ ...prev, ...patch }));
  }
  async function run(action: "edit" | "trial" | "pick" | "save") {
    if (busy || saving.current) return;
    setBusy(action);
    setError("");
    try {
      if (action === "save") {
        saving.current = true;
        const result = await rpc<{ id: string; kind: ProactiveKind }>({
          ...payload, confirmed: partner, shareConfirmed, receipt: preview?.receipt,
        }, true);
        if (active.current) onSaved(result.id, result.kind);
      } else if (action === "edit") {
        const patch = await rpc<Partial<typeof form>>({ ...payload, action, change });
        if (!active.current) return;
        if (skill && patch.body) {
          const chosen = patch.body.split("\n").map(text => ({ text, checked: true }));
          setRules([...chosen, ...rules.filter(r => !r.checked)]);
        }
        update(patch);
        setChange("");
        setEditing(false);
      } else if (action === "pick") {
        const folderPath = await invoke<string | null>("agent_pick_directory", { title: tr("选择要监听的文件夹", "Choose a folder to watch") });
        if (active.current && folderPath) update({ folderPath });
      } else {
        setPreview(undefined);
        const result = await rpc<Preview>({ ...payload, action, sample });
        if (active.current) setPreview(result);
      }
    } catch (e) {
      saving.current = false;
      if (active.current) setError(message(e));
    } finally {
      if (active.current) setBusy("");
    }
  }

  const weekdays = isEn ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] : Array.from("日一二三四五六", d => "周" + d);
  const ready = !!(body && form.title.trim() && (!agentRequired || currentAgent) && (!shortcut || form.slug.trim())
    && (!schedule || (form.time && (!toolId || source))) && (!watcher || form.folderPath));
  const saveLabel = partner ? tr("确认创建", "Confirm creation") : library ? tr("保存技能", "Save skill")
    : automated ? tr("保存并暂停", "Save paused") : tr("保存快捷指令", "Save shortcut");
  const scopeName = context?.projectName || context?.orgName;
  const hint = schedule ? tr("改到每周五下午三点", "Every Friday at 3 pm")
    : watcher ? tr("只处理 PDF 和 DOCX", "Only PDF and DOCX")
    : partner ? tr("改名为采购顾问", "Rename to Procurement advisor")
    : tr("补充一条，标出变化", "Add a rule to flag changes");
  const displayError = error && <div className="pd-error" role="alert">{error}</div>;
  const openTool = toolId && onOpen && <button type="button" onClick={() => onOpen(toolId)}>{tr("打开工具配置", "Set up source")}</button>;

  if (!context) return <div className="pd-draft">{error
    ? <>{displayError}<div className="pd-line">{openTool}<button type="button" onClick={() => setReload(n => n + 1)}>{tr("重试", "Retry")}</button></div></>
    : <span role="status">{tr("正在准备草稿…", "Preparing draft…")}</span>}</div>;

  return <div className="pd-draft" onKeyDown={e => { if (e.key !== "Escape") e.stopPropagation(); }}>
    <fieldset disabled={!!busy} aria-label={tr("编辑草稿", "Edit draft")}>
      <div className="pd-line pd-identity">
        {partner && <PartnerAvatar agent={{ name: form.title }} mofliConfig={context.avatar} size="md" />}
        <label className="pd-field">{partner ? tr("伙伴名称", "Partner name") : tr("名称", "Name")}
          <input value={form.title} maxLength={80} onChange={e => update({ title: e.target.value })} />
        </label>
        {shortcut && <label className="pd-field">{tr("斜杠指令", "Slash command")}
          <span className="pd-slug">/<input value={form.slug} maxLength={48} onChange={e => update({ slug: e.target.value.replace(/^\/+/, "") })} /></span>
        </label>}
        {partner && <label className="pd-field">{tr("执行引擎", "Engine")}
          <select className="keyline-select" value={form.runtimeProviderId} onChange={e => update({ runtimeProviderId: e.target.value })}>
            <option value="">{tr("稍后配置", "Configure later")}</option>
            {context.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>}
        {agentRequired && context.agents.length > 1 && <label className="pd-field">{tr("交给", "Assign to")}
          <select className="keyline-select" value={form.agentId} onChange={e => {
            const next = context.agents.find(a => a.id === e.target.value);
            update({ agentId: e.target.value, runtimeProviderId: next?.runtimeProviderId || "" });
          }}>
            {!currentAgent && <option value="">{tr("选择伙伴", "Choose partner")}</option>}
            {context.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>}
      </div>
      {schedule && <>
        <div className="pd-line">
          <label className="pd-field">{tr("频率", "Repeat")}
            <select className="keyline-select" value={form.cadence} onChange={e => update({ cadence: e.target.value as typeof form.cadence })}>
              <option value="daily">{tr("每天", "Daily")}</option>
              <option value="weekdays">{tr("工作日（周一至五）", "Weekdays")}</option>
              <option value="weekly">{tr("每周", "Weekly")}</option>
            </select>
          </label>
          {form.cadence === "weekly" && <label className="pd-field">{tr("星期", "Day")}
            <select className="keyline-select" value={form.weekday} onChange={e => update({ weekday: Number(e.target.value) })}>
              {weekdays.map((day, i) => <option key={day} value={i}>{day}</option>)}
            </select>
          </label>}
          <label className="pd-field">{tr("本地时间", "Local time")}
            <input type="time" value={form.time} onChange={e => update({ time: e.target.value })} />
          </label>
        </div>
        {toolId && <div className="pd-line pd-bottom">
          <label className="pd-field">{context.toolName} · {tr("持续取数", "Live source")}
            <select className="keyline-select" value={form.source} onChange={e => update({ source: e.target.value })}>
              <option value="">{context.sources?.length ? tr("选择来源", "Choose a source") : tr("请先在工具里配置来源", "Set up a source first")}</option>
              {context.sources?.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
            </select>
          </label>
          {openTool}
          <button type="button" onClick={() => setReload(n => n + 1)}>{tr("刷新", "Refresh")}</button>
        </div>}
        {trigger && <div className="pd-note">{tr("按来源设置触发", "Source conditions")} · {trigger}
          <br />{tr("修改工作内容不会改变提醒条件，需在工具里调整。", "Change alert conditions in the tool, separately from the prompt.")}</div>}
      </>}
      {watcher && <div className="pd-line pd-bottom">
        <label className="pd-field">{tr("本地文件夹", "Local folder")}
          <input readOnly placeholder={tr("请选择文件夹", "Choose a folder")} value={form.folderPath} title={form.folderPath} style={{ textAlign: "end" }} />
        </label>
        <button type="button" onClick={() => void run("pick")}>{tr("选择文件夹", "Browse")}</button>
        <label className="pd-field">{tr("后缀", "Extensions")}
          <input value={form.extensions} placeholder={tr("留空匹配全部", "Blank for all files")} onChange={e => update({ extensions: e.target.value })} />
        </label>
      </div>}
      {skill ? <>
        <div className="pd-rules" role="group" aria-label={tr("保留的标准", "Rules to keep")}>
          {rules.map((r, i) => <div key={i} className="pd-line">
            <input type="checkbox" aria-label={tr("保留第", "Keep rule ") + (i + 1) + tr("条", "")} checked={r.checked}
              onChange={() => { reset(); setRules(rules.map((row, j) => i === j ? { ...row, checked: !row.checked } : row)); }} />
            <input value={r.text} maxLength={400} disabled={!r.checked} aria-label={tr("标准", "Rule ") + (i + 1)}
              onChange={e => { reset(); setRules(rules.map((row, j) => i === j ? { ...row, text: e.target.value } : row)); }} />
          </div>)}
        </div>
        {projectId && <label className="pd-field">{tr("保存为", "Save as")}
          <select className="keyline-select" value={scope} onChange={e => { reset(); setScope(e.target.value); }}>
            <option value="project">{tr("项目快捷指令 · ", "Project shortcut · ") + context.projectName}</option>
            <option value="library">{tr("本机共享技能 · 跨项目可用", "Local skill library · All projects")}</option>
          </select>
        </label>}
        {library && <label className="pd-check">
          <input type="checkbox" checked={shareConfirmed} onChange={e => setShareConfirmed(e.target.checked)} />
          {tr("允许将勾选的标准加入本机共享技能库，供所有项目使用。不会自动绑定伙伴。", "Allow selected rules in the shared local library for all projects. No partner will be linked automatically.")}
        </label>}
      </> : <label className="pd-field">{partner ? tr("职责和工作方式", "Responsibilities and approach") : tr("工作内容", "Instructions")}
        <textarea rows={3} value={form.body} maxLength={4000} onChange={e => update({ body: e.target.value })} />
      </label>}
      {editing && <div className="pd-line pd-adjust">
        <input autoFocus aria-label={tr("用一句话调整", "Adjust draft")} placeholder={tr("例如，", "Try saying ") + hint} value={change} maxLength={400}
          onChange={e => setChange(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && change.trim()) { e.preventDefault(); void run("edit"); }
          }} />
        <button type="button" disabled={!change.trim()} onClick={() => void run("edit")}>{tr("调整", "Apply")}</button>
      </div>}
      <div className="pd-note">
        {partner && <>{form.title !== suggestion.title && suggestion.title + " · "}{context.orgName} · {tr("独立工作目录和私有记忆，暂不绑定工具或技能。", "Private workspace and memory. No tools or skills linked.")}</>}
        {shortcut && <>{context.projectName || tr("所有项目", "All projects")} · {tr("单独输入指令可填写新材料，保存时不会派发任务。", "Use the command alone to enter new material. Saving creates no task.")}</>}
        {automated && <>{scopeName} · {tr("保存后保持暂停，需在自动化中开启。", "Enable manually in Automations after saving.")}</>}
        {schedule && (toolId ? tr("试跑只读取所选来源，不更新提醒记录。", "Trial reads only the selected source and keeps the alert history intact.")
          : tr("尚未连接数据来源，预演仅核对时间和执行人。", "No data source attached. Preview checks the time and assignee."))}
        {watcher && tr("只检查当前层文件名，不读内容。", "Preview checks file names in this folder only.")}
      </div>
      {trying && !automated && <div className="pd-preview">
        <label className="pd-field">{partner ? tr("试问一句", "Test request") : tr("试用材料", "Sample input")}
          <textarea ref={sampleBox} rows={2} maxLength={3000} value={sample} onChange={e => { setSample(e.target.value); setPreview(undefined); }} />
        </label>
        {shortcut && sample.trim() && <div>{applyPlaybookVariables(body, {}, sample)}</div>}
        {!partner && context.providers.length > 0 && <label className="pd-field">{tr("试用引擎", "Trial engine")}
          <select className="keyline-select" value={provider?.id ?? ""} onChange={e => update({ runtimeProviderId: e.target.value })}>
            {!provider && <option value="">{tr("选择已就绪的引擎", "Choose an available engine")}</option>}
            {context.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>}
        <div className="pd-note">{provider
          ? tr("试跑会把草稿和样例交给所选引擎，可能消耗模型用量。不会新建任务。", "Trial sends the draft and sample to this engine and may incur usage. No task is created.")
          : tr("可配置执行引擎后试跑，也可以先保存。", "Configure an engine to run a trial, or save directly.")}</div>
      </div>}
      {preview && (automated || trying) && <div role="status" className="pd-preview">
        {preview.startsAt && <span>{tr("如现在开启，下次运行", "Next run if enabled now")} · {new Date(preview.startsAt).toLocaleString(locale, {
          month: "short", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit",
        })} · {preview.timeZone} · {currentAgent?.name}</span>}
        {preview.matched != null && <span>{preview.limited && tr("前 2000 项中，", "First 2,000 entries · ")}
          {tr("匹配 ", "Matched ")}{preview.matched}{tr(" 个文件", " files")} {preview.examples?.join("、")}</span>}
        {preview.output && <div>{preview.output}</div>}
      </div>}
      {displayError}
      <div className="pd-line pd-actions">
        <button type="button" className="pd-quiet" aria-expanded={editing} disabled={!!change.trim()}
          onClick={() => setEditing(!editing)}>
          {editing ? tr("收起调整", "Hide input") : tr("用一句话调整", "Adjust draft")}
        </button>
        <button type="button" className="pd-cancel" onClick={onClose}>{tr("取消", "Cancel")}</button>
        {!automated && <button type="button" onClick={() => setTrying(v => !v)}>{trying ? tr("收起试用", "Hide trial") : tr("先试用", "Try first")}</button>}
        {(automated || (trying && provider)) && <button type="button" disabled={!ready || !!change.trim() || (!automated && (!sample.trim() || !provider))}
            onClick={() => void run("trial")}>{busy === "trial" ? tr("检查中…", "Checking…")
              : watcher ? tr("检查匹配", "Check matches") : schedule && !toolId ? tr("预演", "Preview") : tr("试跑一次", "Run trial")}</button>}
        <button type="button" className="pd-primary" disabled={!ready || !!change.trim() || (library && !shareConfirmed)
          || (schedule && !!toolId && !preview?.receipt)} onClick={() => void run("save")}>
          {busy === "save" ? tr("保存中…", "Saving…") : saveLabel}
        </button>
      </div>
    </fieldset>
  </div>;
}
