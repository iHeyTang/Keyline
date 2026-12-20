import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { tr, useI18n } from "../shared/i18n";
import { bytesToBase64, openPinnedToolWindow } from "../shared/tool-launcher";
import {
  acceptsMaterial, initialMaterialTarget, materialSelection, materialDisplayNames, matchesMaterials, materialLimitError, prepareToolMaterials, type MaterialItem,
} from "../shared/tool-materials";
import { readAgentArtifactBytes, readDraftAttachmentBytes } from "./agent-image";
import "./tool-material-picker.css";

async function readMaterial(item: MaterialItem, signal: AbortSignal) {
  signal.throwIfAborted();
  const { file, name, contextId, artifactId, nativeId, id, size, base64 } = item;
  const mimeType = item.mime || item.type || "";
  if (file) return new Uint8Array(await file.arrayBuffer());
  if (contextId) return readDraftAttachmentBytes({ id: nativeId || id, contextId, name, size, mimeType }, signal);
  if (artifactId && size) return readAgentArtifactBytes({ id: artifactId, name, size, mimeType }, signal);
  if (base64) return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  throw new Error(tr("无法读取原件，请重新选择。", "Cannot read original. Select the file again."));
}

interface MaterialPickerProps {
  items: readonly MaterialItem[];
  tools: readonly ToolRegistryRecord[];
  toolId?: string;
  returnScope?: string;
  returnOrgId?: string;
  onCancel: () => void;
  onDone: () => void;
  /** When a drop would overflow the dispatcher's limits, offer explicit selection first. */
  attach?: { max: number; submit: (items: MaterialItem[], signal: AbortSignal) => Promise<void> };
  onResize?: (height: number) => void;
  note?: string;
}

export function ToolMaterialPicker({ items, tools, toolId, returnScope, returnOrgId, onCancel, onDone, attach, onResize, note }: MaterialPickerProps) {
  const { tr } = useI18n();
  const [target, setTarget] = useState(() =>
    initialMaterialTarget(tools.map(tool => tool.id), !!attach, toolId));
  const tool = tools.find(t => t.id === target);
  const input = tool?.materialInput;
  const attaching = target === "" ? attach : undefined;
  const choosing = !input && !attaching;
  const compatible = (item: MaterialItem) => input ? acceptsMaterial(input, item)
    : !!attach || tools.some(t => t.materialInput && acceptsMaterial(t.materialInput, item));
  const [picked, setPicked] = useState(() => materialSelection(items.filter(compatible)));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const available = items.filter(compatible);
  const selected = available.filter(item => picked.has(item.id));
  const labels = materialDisplayNames(items);
  const max = input?.maxFiles ?? attaching?.max;
  const reason = choosing ? ""
    : attaching?.max === 0 ? tr("附件已满，请取消并先移除已有附件。", "Attachment limit reached. Cancel and remove an attachment first.")
    : !selected.length ? ""
    : input ? materialLimitError(input, selected)
    : max != null && selected.length > max ? tr("最多添加 {n} 项，请取消部分勾选。", "Choose up to {n} items.", { n: max }) : "";
  const selectionKey = JSON.stringify([returnOrgId, returnScope, tool?.id, input, !!attaching, items.map(i => i.id)]);
  useLayoutEffect(() => {
    setBusy(false);
    setError("");
    return () => active.current?.abort();
  }, [selectionKey]);
  useLayoutEffect(() => {
    panel.current?.querySelector<HTMLElement>("select, input:enabled")?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const node = panel.current;
    if (!node || !onResize) return;
    const observer = new ResizeObserver(() => onResize(node.offsetHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, [onResize]);

  const cancel = () => {
    active.current?.abort();
    onCancel();
  };

  async function submit() {
    if (choosing || reason || !selected.length || busy) return;
    setError("");
    setBusy(true);
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    try {
      if (attaching) {
        await attaching.submit(selected, signal);
      } else if (tool && input) {
        if (!isTauri()) throw new Error(tr("请在桌面端打开工具。", "Open the tool in the desktop app."));
        const paths = selected.flatMap(i => i.path ? [i.path] : []);
        const staged = paths.length ? await invoke<MaterialItem[]>("read_dropped_files", { paths, materialOnly: true }) : [];
        if (staged.length !== paths.length) throw new Error(tr("未能读取所有文件。", "Unable to read all files."));
        let index = 0;
        const originals = selected.map(i => i.path ? staged[index++]! : i);
        const keylineMaterials = await prepareToolMaterials(input, originals, item => readMaterial(item, signal), bytesToBase64);
        signal.throwIfAborted();
        await openPinnedToolWindow({
          toolId: tool.id, title: tool.title, initialInput: { keylineMaterials, ...(input.extractTables ? { keylineExtractTables: true } : {}) },
          returnScope, returnOrgId,
        });
      }
      if (!signal.aborted) onDone();
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="tool-material-picker" ref={panel} role="group" aria-label={tr("选择材料", "Choose materials")}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); cancel(); }
      }}>
      <div className="tool-material-row">
        {tools.length + Number(!!attach) > 1 || choosing ? (
          <select aria-label={tr("处理方式", "Open with")} value={choosing ? "__choose__" : target} disabled={busy || (!tools.length && !attach)}
            onChange={e => {
              const next = e.target.value;
              const nextInput = tools.find(t => t.id === next)?.materialInput;
              setPicked(materialSelection(available, nextInput, picked));
              setTarget(next);
              setError("");
            }}>
            {choosing && <option value="__choose__" disabled>
              {target ? tr("工具已失效，请重新选择", "Tool unavailable. Choose another")
                : attach ? tr("选择处理方式…", "Open with…") : tr("选择工具…", "Choose a tool…")}
            </option>}
            {tools.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            {attach && <option value="">{tr("作为闪派附件", "Attach to dispatch")}</option>}
          </select>
        ) : <strong>{tool?.title || tr("作为闪派附件", "Attach to dispatch")}</strong>}
        <span aria-live="polite">{tr("已选 {n} / {total}", "{n} / {total} selected", { n: selected.length, total: items.length })}</span>
        {items.length > 1 && <button type="button" disabled={busy || !available.length || max === 0}
          onClick={() => {
            setPicked(selected.length ? new Set() : materialSelection(available.slice(0, max)));
            setError("");
          }}>{selected.length ? tr("清空", "Clear")
            : max != null && available.length > max ? tr("选前 {n} 项", "First {n}", { n: max }) : tr("全选", "Select all")}</button>}
      </div>
      {note && <small>{note}</small>}
      <div className="tool-material-list">
        {items.map((item, index) => (
          <label key={item.id} data-unsupported={!compatible(item) || undefined}>
            <input type="checkbox" disabled={busy || !compatible(item)}
              checked={compatible(item) && picked.has(item.id)} onChange={e => {
                const next = new Set(picked);
                if (e.target.checked) next.add(item.id);
                else next.delete(item.id);
                setPicked(next);
                setError("");
              }} />
            <span title={labels[index]}>{item.selectedText ?? labels[index]}</span>
            {!compatible(item) && <small>{tr("格式不支持", "Unsupported")}</small>}
          </label>
        ))}
      </div>
      {(reason || error) && <div role="alert">{reason || error}</div>}
      <div className="tool-material-row">
        <small>{choosing ? tr("选择处理方式后再确认", "Choose how to open these items")
          : !selected.length ? tr("请勾选要处理的材料", "Check the items to use")
          : attaching ? tr("仅添加勾选的文件", "Only checked files are attached")
          : tr("仅将勾选的内容交给工具", "Only checked content is shared")}</small>
        <button type="button" onClick={cancel}>{tr("取消", "Cancel")}</button>
        <button type="button" data-primary disabled={choosing || !!reason || busy || !selected.length} onClick={() => void submit()}>
          {busy ? tr("读取中…", "Reading…") : error ? tr("重试", "Retry") : choosing ? tr("确认", "Confirm") : attaching ? tr("添加", "Attach") : tr("打开工具", "Open tool")}
        </button>
      </div>
    </div>
  );
}

export function ComposerMaterialTools({ items, returnScope, returnOrgId }: Pick<MaterialPickerProps, "items" | "returnScope" | "returnOrgId">) {
  const [registry, setRegistry] = useState<ToolRegistryRecord[]>([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const { tr } = useI18n();
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void invoke<ToolRegistryRecord[]>("agent_workspace_rpc", { method: "tools_list", args: { enabledOnly: true } })
      .then(list => { if (active) setRegistry(list); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);
  if (failed) return <button className="tool-material-open" type="button"
    onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>
    {tr("工具加载失败，点击重试", "Unable to load tools. Try again")}
  </button>;
  const tools = registry.filter(t => matchesMaterials(t, items));
  if (!tools.length) return null;
  if (!open) return <button className="tool-material-open" type="button" onClick={() => setOpen(true)}>
    {tools.length === 1 ? tr("用「{name}」处理附件…", "Open attachments with {name}…", { name: tools[0]!.title })
      : tr("用工具处理附件…", "Open attachments with…")}
  </button>;
  return <ToolMaterialPicker items={items} tools={tools} returnScope={returnScope} returnOrgId={returnOrgId}
    onCancel={() => setOpen(false)} onDone={() => setOpen(false)} />;
}
