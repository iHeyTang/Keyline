import { CapsuleSelect } from "../../packages/ui/index.js";
import type { RecommendationListing } from "../../packages/agent/recommendation-catalog.ts";
import type { InlineToolSidebarRequest } from "./AgentSnippetCard";
import { candidateInput, installationHandoff } from "../shared/recommended-handoff";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { tr, useI18n } from "../shared/i18n";
import { bytesToBase64, openPinnedToolWindow } from "../shared/tool-launcher";
import {
  acceptsMaterial, initialMaterialTarget, materialSelection, materialDisplayNames, materialLimitError, prepareToolMaterials, type MaterialItem,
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

export interface PickerSelection {
  picked: ReadonlySet<string>;
  includeQuestion: boolean;
}

interface MaterialPickerProps {
  initialSelection?: PickerSelection;
  remember?: (selection: PickerSelection) => void;
  items: readonly MaterialItem[];
  tools: readonly ToolRegistryRecord[];
  toolId?: string;
  returnScope?: string;
  contextId?: string;
  origin?: "launcher" | "context";
  projectId?: string;
  returnOrgId?: string;
  onCancel: () => void;
  onDone: () => void;
  /** When a drop would overflow the dispatcher's limits, offer explicit selection first. */
  attach?: { max: number; submit: (items: MaterialItem[], signal: AbortSignal) => Promise<void> };
  onResize?: (height: number) => void;
  note?: string;
  question?: string;
  shareQuestion?: boolean;
  listing?: RecommendationListing;
  onTool?: (request: InlineToolSidebarRequest) => void;
}

export function ToolMaterialPicker({ items, tools, toolId, returnScope, returnOrgId, onCancel, onDone, attach, onResize, note, question = "", shareQuestion, listing, onTool, origin, projectId, contextId, initialSelection, remember }: MaterialPickerProps) {
  const { tr } = useI18n();
  const [target, setTarget] = useState(() =>
    initialMaterialTarget(tools.map(tool => tool.id), !!attach, toolId));
  const tool = tools.find(t => t.id === target);
  const [includeQuestion, setIncludeQuestion] = useState(initialSelection?.includeQuestion ?? Boolean(shareQuestion));
  const prompt = includeQuestion ? question.trim() : "";
  const input = listing ? candidateInput(listing, items) : tool?.materialInput;
  const textOnly = !items.length && Boolean(prompt) && Boolean(listing || tool);
  const attaching = target === "" ? attach : undefined;
  const choosing = !input && !attaching && !(tool && !items.length);
  const compatible = (item: MaterialItem) => input ? acceptsMaterial(input, item)
    : !!attach || tools.some(t => t.materialInput && acceptsMaterial(t.materialInput, item));
  const [picked, setPicked] = useState(() => materialSelection(items.filter(compatible), undefined, initialSelection?.picked));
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
  const selectionKey = JSON.stringify([returnOrgId, returnScope, question, includeQuestion, listing?.id, tool?.id, input, !!attaching, items.map(i => i.id)]);
  useLayoutEffect(() => {
    setBusy(false);
    setError("");
    return () => { active.current?.abort(); active.current = null; };
  }, [selectionKey]);
  useLayoutEffect(() => {
    panel.current?.querySelector<HTMLElement>("select, input:enabled, button[data-primary]")?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const node = panel.current;
    if (!node || !onResize) return;
    const observer = new ResizeObserver(() => onResize(node.offsetHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, [onResize]);

  const choiceLabel = target ? tr("工具已失效，请重新选择", "Tool unavailable. Choose another")
    : attach ? tr("选择处理方式…", "Open with…") : tr("选择工具…", "Choose a tool…");
  const attachLabel = tr("作为闪派附件", "Attach to dispatch");
  const cancel = () => {
    active.current?.abort();
    remember?.({ picked, includeQuestion });
    onCancel();
  };

  async function submit() {
    if (choosing || reason || (!selected.length && !textOnly) || busy || active.current) return;
    remember?.({ picked, includeQuestion });
    setError("");
    setBusy(true);
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    try {
      if (attaching) {
        await attaching.submit(selected, signal);
      } else if (tool || listing) {
        if (!isTauri()) throw new Error(tr("请在桌面端打开工具。", "Open the tool in the desktop app."));
        const paths = selected.flatMap(i => i.path ? [i.path] : []);
        const staged = paths.length ? await invoke<MaterialItem[]>("read_dropped_files", { paths, materialOnly: true }) : [];
        if (staged.length !== paths.length) throw new Error(tr("未能读取所有文件。", "Unable to read all files."));
        let index = 0;
        const originals = selected.map(i => i.path ? staged[index++]! : i);
        const keylineMaterials = originals.length && input
          ? await prepareToolMaterials(input, originals, item => readMaterial(item, signal), bytesToBase64) : [];
        signal.throwIfAborted();
        if (listing) {
          if (!returnOrgId) throw new Error(tr("请选择工作区。", "Select a workspace."));
          const prepared = keylineMaterials.map((item, i) => originals[i]?.selectedText !== undefined
            ? { ...item, selectedText: true } : item);
          const installContinuation = installationHandoff(listing, prompt, prepared, returnOrgId, returnScope);
          const target = { toolHandoffId: crypto.randomUUID(), installContinuation: { ...installContinuation, origin, projectId } };
          if (origin === "context") await invoke("open_context_installation", { target, contextId });
          else await invoke("agent_workspace_open", { target });
        } else if (tool) {
          const initialInput = {
            ...(keylineMaterials.length ? { keylineMaterials } : {}),
            ...(input?.extractTables && keylineMaterials.length ? { keylineExtractTables: true } : {}),
            ...(prompt ? { keylineQuestion: prompt } : {}),
          };
          const handoff = { toolId: tool.id, initialInput, returnScope, returnOrgId,
            ...(projectId ? { workBinding: { projectId } } : {}) };
          if (onTool) onTool(handoff);
          else await openPinnedToolWindow({ ...handoff, title: tool.title });
        }
      }
      if (!signal.aborted) onDone();
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (active.current === controller) active.current = null;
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
          <CapsuleSelect variant="compact" selectedLabel={choosing ? choiceLabel : tool?.title ?? attachLabel}
            aria-label={tr("处理方式", "Open with")} value={choosing ? "__choose__" : target} disabled={busy || (!tools.length && !attach)}
            onChange={e => {
              const next = e.target.value;
              const nextInput = tools.find(t => t.id === next)?.materialInput;
              setPicked(materialSelection(available, nextInput, picked));
              setTarget(next);
              setError("");
            }}>
            {choosing && <option value="__choose__" disabled>{choiceLabel}</option>}
            {tools.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            {attach && <option value="">{attachLabel}</option>}
          </CapsuleSelect>
        ) : <strong>{listing?.title || tool?.title || attachLabel}</strong>}
        {items.length > 0 && <span aria-live="polite">{tr("已选 {n} / {total}", "{n} / {total} selected", { n: selected.length, total: items.length })}</span>}
        {items.length > 1 && <button type="button" disabled={busy || !available.length || max === 0}
          onClick={() => {
            setPicked(selected.length ? new Set() : materialSelection(available.slice(0, max)));
            setError("");
          }}>{selected.length ? tr("清空", "Clear")
            : max != null && available.length > max ? tr("选前 {n} 项", "First {n}", { n: max }) : tr("全选", "Select all")}</button>}
      </div>
      {note && <small>{note}</small>}
      {question.trim() && !attaching && (
        <label className="tool-material-question">
          <input className="keyline-checkbox" type="checkbox" checked={includeQuestion} disabled={busy || !items.length}
            onChange={e => setIncludeQuestion(e.target.checked)} />
          <span title={question}>{returnScope && items.length ? tr("同时提供当前问题", "Include current question") : tr("带上问题「{question}」", "Include “{question}”", { question: question.trim() })}</span>
        </label>
      )}
      {items.length > 0 && <div className="tool-material-list">
        {items.map((item, index) => (
          <label key={item.id} data-unsupported={!compatible(item) || undefined}>
            <input className="keyline-checkbox" type="checkbox" disabled={busy || !compatible(item)}
              checked={compatible(item) && picked.has(item.id)} onChange={e => {
                const next = new Set(picked);
                if (e.target.checked) next.add(item.id);
                else next.delete(item.id);
                setPicked(next);
                setError("");
              }} />
            <span title={item.selectedText ?? labels[index]}>{item.selectedText ?? labels[index]}</span>
            {!compatible(item) && <small>{tr("格式不支持", "Unsupported")}</small>}
          </label>
        ))}
      </div>}
      {(reason || error) && <div role="alert">{reason || error}</div>}
      <div className="tool-material-row">
        <small>{choosing ? tr("选择处理方式后再确认", "Choose how to open these items")
          : listing ? tr("下一步查看安装项目和权限", "Next, review resources and permissions")
          : textOnly ? tr("仅带入本次问题", "Only this question is shared")
          : !selected.length ? tr("请勾选要处理的材料", "Check the items to use")
          : attaching ? tr("仅添加勾选的文件", "Only checked files are attached")
          : tr("仅将勾选的内容交给工具", "Only checked content is shared")}</small>
        <button type="button" onClick={cancel}>{tr("取消", "Cancel")}</button>
        <button type="button" data-primary disabled={choosing || !!reason || busy || (!selected.length && !textOnly)} onClick={() => void submit()}>
          {busy ? tr("读取中…", "Reading…") : error ? tr("重试", "Retry") : listing ? tr("查看安装详情", "Review installation") : choosing ? tr("确认", "Confirm") : attaching ? tr("添加", "Attach") : tr("打开工具", "Open tool")}
        </button>
      </div>
    </div>
  );
}
