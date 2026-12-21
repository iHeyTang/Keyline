import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { applyPlaybookVariables, extractPlaybookVariables } from "../../packages/agent/composer-commands.ts";
import type { ProactiveRevisionDetail as Detail, ProactiveRevisionTrial as Trial } from "../../packages/agent/proactive-revisions.ts";
import { addInstructions, changedLines } from "../shared/proactive-revision";
import { useI18n } from "../shared/i18n";
import "./proactive-draft.css";
import "./proactive-revision.css";

type Target = { id: string; kind: Detail["kind"]; orgId: string; projectId?: string };
type Props = Target & {
  ticket?: string;
  additions?: string;
  original?: string;
  onClose: () => void;
  onChanged: (data: Detail, action: "apply" | "restore") => void;
  onBusy?: (busy: boolean) => void;
};

const call = <T,>(args: object) => invoke<T>("agent_workspace_rpc", { method: "proactive_revision", args });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function Difference({ before, after }: { before: string; after: string }) {
  const { tr } = useI18n();
  const { removed, added, unchanged } = changedLines(before, after);
  return <div className="pr-compare">
    {removed && <div className="pr-change" data-change="remove"><b>{tr("移除", "Remove")}</b><div>{removed}</div></div>}
    {added && <div className="pr-change" data-change="add"><b>{tr("新增", "Add")}</b><div>{added}</div></div>}
    {unchanged > 0 && <details>
      <summary>{tr("查看完整新旧内容", "See both versions in full")}</summary>
      <Pair before={before} after={after} />
    </details>}
  </div>;
}

function Pair({ before, after }: Trial) {
  const { tr } = useI18n();
  return <div className="pr-pair">
    <div><b>{tr("当前版本", "Current")}</b><div>{before || tr("空白", "Empty")}</div></div>
    <div><b>{tr("候选版本", "Proposed")}</b><div>{after || tr("空白", "Empty")}</div></div>
  </div>;
}

export function ProactiveRevision(props: Props) {
  const { tr } = useI18n();
  const { orgId, kind, projectId, id } = props;
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<Detail>();
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<"apply" | "restore">();
  const [showHistory, setShowHistory] = useState(!props.additions);
  useEffect(() => {
    let active = true;
    setError("");
    void call<Detail>({ action: "get", id, kind, orgId, projectId }).then(result => {
      if (active) setData(result);
    }).catch(e => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [orgId, kind, projectId, id, reload]);
  const close = <button type="button" onClick={props.onClose}>{tr("收起", "Close")}</button>;
  if (error || !data) return <div className="pd-draft">{error
    ? <><div role="alert">{error}</div><div className="pd-line">{close}
        <button type="button" onClick={() => setReload(v => v + 1)}>{tr("重新读取", "Reload")}</button></div></>
    : <span role="status">{tr("正在读取原配置…", "Loading current version…")}</span>}</div>;
  if (receipt && !showHistory) return <div className="pd-draft pr-receipt">
    <span role="status">{receipt === "restore" ? tr("已恢复，其他配置保持不变", "Restored. Other settings are unchanged.")
      : tr("已更新原有内容，其他配置保持不变", "Updated. Other settings are unchanged.")}</span>
    {data.history.length > 0 && <button type="button" onClick={() => setShowHistory(true)}>
      {tr("查看或恢复旧版", "Review or restore")}
    </button>}
    {!props.additions && close}
  </div>;
  if (!receipt && props.original !== undefined && data.body !== props.original) {
    return <div role="alert">{tr("内容已变化，请重新打开编辑页。", "This content changed. Reopen the editor.")}</div>;
  }
  if (showHistory && !data.history.length) return <div className="pd-draft pr-receipt">
    <span>{tr("还没有旧版。修改并保存后，本机会保留最近 10 版。", "No previous versions. The last 10 edits are kept locally.")}</span>
    {props.additions && close}
  </div>;
  return <Editor key={data.revision} {...props} data={data} historyMode={showHistory}
    onRefresh={() => { setData(undefined); setReload(r => r + 1); }}
    onClose={receipt ? () => setShowHistory(false) : props.onClose}
    onChanged={(next, action) => {
      setReceipt(action);
      setShowHistory(false);
      setData(next);
      props.onChanged(next, action);
    }}/>;
}

function Editor({ data, historyMode, ticket, additions, orgId, projectId, kind, id, onChanged, onClose, onRefresh, onBusy }:
    Props & { data: Detail; historyMode: boolean; onRefresh: () => void }) {
  const { tr, locale } = useI18n();
  const [rules, setRules] = useState(() => (additions || "").split("\n").map(s => s.trim()).filter(Boolean)
    .map(value => ({ value, enabled: true })));
  const [version, setVersion] = useState(data.history[0]?.id);
  const [original, setOriginal] = useState(data.body);
  const [confirm, setConfirm] = useState(false);
  const [testing, setTesting] = useState(false);
  const [values, setValues] = useState<Record<string,string>>({});
  const [provider, setProvider] = useState(() =>
    data.providers.find(item => item.id === data.runtimeProviderId)?.id ?? data.providers[0]?.id ?? "");
  const [trial, setTrial] = useState<Trial>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"trial" | "save">();
  const pending = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const body = historyMode ? data.history.find(v => v.id === version)?.body ?? ""
    : addInstructions(original, rules.filter(r => r.enabled).map(r => r.value)).trim();
  const partner = kind === "partner";
  const vars = partner ? [] : [...new Set([...extractPlaybookVariables(data.body), ...extractPlaybookVariables(body)])];
  const fields = vars.length > 1 ? vars : ["input"];
  const valueFor = (name: string) => Object.hasOwn(values, name) ? values[name] : "";
  const sample = fields.map(valueFor).join("\n");
  const canSave = data.body !== body && (body.length > 0 || (partner && historyMode));
  const tooLong = testing && [data.body, body].some(text => {
    const trailing = vars.length > 1 && extractPlaybookVariables(text).length ? "" : sample;
    const rendered = partner ? sample : applyPlaybookVariables(text, vars.length > 1 ? values : {}, trailing);
    return new TextEncoder().encode(rendered).length > 8000;
  });
  const canTest = canSave && provider && fields.every(name => valueFor(name).trim()) && !tooLong;
  const scope = partner ? tr("工作区「{name}」内这位伙伴的所有任务", "All tasks for this partner in {name}", { name: data.orgName })
    : data.projectName ? tr("仅项目「{name}」", "Only in project {name}", { name: data.projectName })
    : tr("本机所有使用这条快捷指令的项目", "Every project using this local shortcut");
  const base = { id, orgId, projectId, kind, revision: data.revision, ticket };
  const invalidate = () => { setTrial(undefined); setError(""); setConfirm(false); };
  async function run(action: "trial" | "save") {
    if (pending.current || !canSave) return;
    pending.current = true;
    setBusy(action);
    onBusy?.(true);
    setError("");
    try {
      if (action === "trial") {
        setTrial(undefined);
        const result = await call<Trial>({ ...base, action, body, sample, runtimeProviderId: provider,
          ...(vars.length > 1 ? { values: Object.fromEntries(vars.map(name => [name, valueFor(name)])) } : {}) });
        if (active.current) setTrial(result);
      } else if (confirm) {
        const change = historyMode ? "restore" : "apply";
        const result = await call<Detail>({ ...base, action: change, confirmed: true,
          ...(historyMode ? { versionId: version } : { body }) });
        if (active.current) onChanged(result, change);
      }
    } catch (e) {
      if (active.current) { setError(message(e)); setConfirm(false); }
    } finally {
      pending.current = false;
      onBusy?.(false);
      if (active.current) setBusy(undefined);
    }
  }
  return <div className="pd-draft pr-editor" onKeyDown={event => {
    if (event.key !== "Tab") event.stopPropagation();
    if (event.key === "Escape" && !busy && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (confirm) setConfirm(false);
      else if (testing) setTesting(false);
      else onClose();
    }
  }}>
    <fieldset disabled={!!busy} aria-busy={!!busy}>
      <div className="pr-scope">{data.slashSlug ? "/" + data.slashSlug + " · " : ""}{scope}{!partner && data.agentName && tr(" · {name}", " · {name}", { name: data.agentName })}</div>
      {historyMode ? <label className="pd-field">{tr("本机保留的旧版", "Local history")}
        <select className="keyline-select" value={version} onChange={e => { setVersion(e.target.value); invalidate(); }}>
          {data.history.map((v,index) => <option value={v.id} key={v.id}>
            {index === 0 ? tr("上一版", "Previous") : tr("前 {n} 版", "{n} edits back", { n: index+1 })} · {new Date(v.at).toLocaleString(locale)}
          </option>)}
        </select>
      </label> : <>
        <details className="pr-original">
          <summary>{partner ? tr("查看或编辑原职责", "View or edit current instructions") : tr("查看或编辑原指令", "View or edit current prompt")}</summary>
          <textarea rows={4} value={original} aria-label={tr("原有内容", "Original instructions")}
            onChange={e => { setOriginal(e.target.value); invalidate(); }}/>
        </details>
        <b>{tr("选择要保留的要求", "Choose what to keep")}</b>
        {rules.map((rule, i) => <div className="pr-rule" key={i}>
          <input type="checkbox" checked={rule.enabled} aria-label={tr("保留第 {n} 条", "Keep rule {n}", {n:i+1})}
            onChange={e => { setRules(rules.map((r,j) => i === j ? {...r,enabled:e.target.checked} : r)); invalidate(); }} />
          <textarea rows={Math.min(4, Math.max(1,Math.ceil(rule.value.length / 30)))} value={rule.value} disabled={!rule.enabled}
            aria-label={tr("要求 {n}", "Rule {n}", {n:i+1})}
            onChange={e => { setRules(rules.map((r,j) => i === j ? {...r,value:e.target.value} : r)); invalidate(); }} />
        </div>)}
      </>}
      {(historyMode || original !== data.body || confirm) && <Difference before={data.body} after={body} />}
      {testing && !confirm && <div className="pr-test">
        {fields.map(name => <label key={name} className="pd-field">
          {vars.length > 1 ? name : tr("试用材料", "Sample input")}
          <textarea rows={2} maxLength={8000} value={valueFor(name)}
            onChange={e => { setValues({...values,[name]:e.target.value}); invalidate(); }}/>
        </label>)}
        <label className="pd-field">{tr("试用引擎", "Trial engine")}
          <select className="keyline-select" value={provider} onChange={e => { setProvider(e.target.value); invalidate(); }}>
            {data.providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <div className="pr-scope">{provider ? tr("将两版指令和相同材料交给所选引擎，各试一次，可能消耗额度。试用时关闭 Keyline 工具和记忆。", "Two model runs use the same sample. Usage may apply. Keyline tools and memory are disabled.")
          : tr("没有可用引擎。仍可核对文字变化并保存。", "No engine available. You can still review the text and save.")}</div>
        {!!provider && <button type="button" disabled={!canTest} onClick={() => void run("trial")}>
          {busy === "trial" ? tr("正在对比…", "Comparing…") : tr("运行两版", "Run both")}
        </button>}
        {tooLong && <span role="alert">{tr("试用内容超出 8,000 字节，请缩短材料或指令。", "Trial input exceeds 8,000 bytes. Shorten the sample or prompt.")}</span>}
      </div>}
      {trial && <div role="status"><Pair {...trial}/></div>}
      {confirm && <div className="pr-scope">{tr("将更改「{name}」的指令内容。可从版本记录恢复。", "This changes instructions for {name}. Version history lets you restore them.", {name:data.title})}</div>}
      {error && <div className="pd-error" role="alert">{error}
        {error.includes("刷新") && <button type="button" onClick={onRefresh}>{tr("载入最新版", "Reload latest")}</button>}
      </div>}
      <div className="pd-line pd-actions">
        <button type="button" className="pd-quiet" onClick={confirm ? () => setConfirm(false) : onClose}>
          {confirm ? tr("返回修改", "Back") : historyMode ? tr("关闭对比", "Close comparison") : tr("取消", "Cancel")}
        </button>
        {!confirm && !testing && data.providers.length > 0 && body && <button type="button" disabled={!canSave}
          onClick={() => setTesting(true)}>{tr("对比试用", "Compare results")}</button>}
        <button type="button" className="pd-primary" disabled={!canSave}
          onClick={() => confirm ? void run("save") : setConfirm(true)}>
          {busy === "save" ? tr("保存中…", "Saving…") : historyMode
            ? confirm ? tr("确认恢复", "Confirm restore") : tr("恢复此版本", "Restore version")
            : confirm ? tr("确认更新", "Confirm update") : tr("核对更新", "Review update")}
        </button>
      </div>
    </fieldset>
  </div>;
}

export function RevisionHistory({ disabled, onRestored, onBusy, original, ...target }: Target & {
  disabled: boolean; original: string; onBusy?: (busy: boolean) => void; onRestored: (next: Detail) => void;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (!restored) return;
    const timer = window.setTimeout(() => setRestored(false), 5000);
    return () => window.clearTimeout(timer);
  }, [restored]);
  useEffect(() => { if (disabled && !busy) setOpen(false); }, [disabled, busy]);
  return <div className="pr-history">
    <button type="button" className="pr-link" disabled={disabled || busy} aria-expanded={open}
      title={disabled ? tr("请先保存或撤销正在编辑的内容", "Save or discard your edits first") : undefined}
      onClick={() => { setRestored(false); setOpen(!open); }}>{open ? tr("收起版本记录", "Hide history") : tr("版本记录", "Version history")}</button>
    {restored && <span role="status">{tr("已恢复，其他配置保持不变", "Restored. Other settings are unchanged.")}</span>}
    {open && (!disabled || busy) && <ProactiveRevision {...target} original={original} onBusy={value => { setBusy(value); onBusy?.(value); }}
      onClose={() => setOpen(false)} onChanged={detail => {
        setOpen(false);
        setRestored(true);
        onRestored(detail);
      }}/>}
  </div>;
}
