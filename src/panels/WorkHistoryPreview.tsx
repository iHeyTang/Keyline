import { WorkHistoryIcon } from "./WorkHistoryIcon";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { MatterDocument } from "../../packages/agent/protocol.ts";
import type { WorkDetail, WorkMaterial } from "../../packages/agent/work-history-types.ts";
import { tr, useI18n } from "../shared/i18n";
import type { MaterialItem } from "../shared/tool-materials";
import { readWorkMaterial } from "../shared/work-handoff";
import { previewChanges } from "../shared/work-history-selection";
import { base64ToBytes, bytesToBase64, readAgentArtifactBytes, readDraftAttachmentBytes } from "./agent-image";
import type { RichDocBlock, RichInlineNode } from "./rich-document-parsers";

type Source =
  | { name: string; history: WorkMaterial }
  | { name: string; incoming: MaterialItem }
  | { name: string; text: string }
  | { name: string; docId: string };

type Preview = { name: string; text?: string; image?: string; limited?: boolean };
const maxBytes = 12 * 1024 * 1024;

async function readAttached(item: MaterialItem, signal: AbortSignal) {
  const { name, id, contextId, nativeId, artifactId, file, size, selectedText, base64 } = item;
  if (selectedText !== undefined) return new TextEncoder().encode(selectedText);
  if (file) return new Uint8Array(await file.arrayBuffer());
  if (base64) return base64ToBytes(base64);
  if (contextId) return readDraftAttachmentBytes({id: nativeId || id, name, contextId, size}, signal);
  if (artifactId && size) return readAgentArtifactBytes({id: artifactId, name, size, mimeType: item.mime || item.type || ""}, signal);
  throw new Error(tr("请重新选择这份文件。", "Choose this file again."));
}

// Hash only files already attached to the draft, never paths, prior artifacts,
// unconfirmed desktop references or links. The host receives no file contents.
export async function draftHashes(items: readonly MaterialItem[], signal: AbortSignal) {
  const hashes = new Map<string,string>();
  if (!globalThis.crypto?.subtle) return hashes;
  for (const item of items) {
    const size = item.size ?? item.file?.size;
    if (item.path || item.artifactId || !size || size > maxBytes || signal.aborted) continue;
    try {
      const bytes = await readAttached(item, signal);
      if (bytes.length !== size) continue;
      const hash = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
      hashes.set(item.id, Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join(""));
    } catch { /* File may be unavailable. Never infer an exact match from size. */ }
  }
  return hashes;
}

export async function historyDocument(task: WorkDetail, id: string) {
  const doc = await invoke<MatterDocument>("agent_workspace_rpc", {
    method: "work_history_document", args: { orgId: task.orgId, taskId: task.id, id },
  });
  if (doc?.id !== id || (doc.orgId && doc.orgId !== task.orgId) || doc.rootTaskId !== task.id) {
    throw new Error(tr("文档已不可用。", "Document unavailable."));
  }
  return doc;
}

function plainText(blocks: RichDocBlock[]): string {
  const line = (inlines: RichInlineNode[]) => inlines.map(n => n.type === "run" ? n.run.text
    : n.type === "tab" ? "\t" : n.type === "break" ? "\n" : "").join("");
  return blocks.map(b => {
    if (b.type === "table") return b.rows.map(r => r.cells.map(c => plainText(c.blocks)).join("\t")).join("\n");
    if (b.type === "list") return b.items.map(i => line(i.inlines)).join("\n");
    return b.type === "divider" ? "" : line(b.inlines);
  }).join("\n");
}

function textPreview(name: string, raw: string): Preview {
  const text = raw.slice(0, 36_000).split("\n", 400).join("\n");
  return {name, text, limited: text.length < raw.length};
}

async function loadPreview(source: Source, task: WorkDetail, signal: AbortSignal): Promise<Preview> {
  const name = source.name;
  if ("docId" in source) return textPreview(name, (await historyDocument(task, source.docId)).content);
  if ("text" in source) return textPreview(name, source.text);
  const size = "history" in source ? source.history.size : source.incoming.size ?? source.incoming.file?.size;
  if (size && size > maxBytes) throw new Error(tr("大文件请前往原任务查看。", "Open large files in the original task."));
  const bytes = "history" in source
    ? await readWorkMaterial(task.orgId, task.id, source.history, signal)
    : await readAttached(source.incoming, signal);
  signal.throwIfAborted();
  if (/\.(?:png|gif|jpe?g|webp|bmp)$/i.test(name)) {
    const ext = name.slice(name.lastIndexOf(".")+1).toLowerCase();
    return {name, image:"data:image/" + (ext === "jpg" ? "jpeg" : ext) + ";base64," + bytesToBase64(bytes)};
  }
  if (/\.(docx|odt)$/i.test(name)) {
    const {parseDocxBytes, parseOdtBytes} = await import("./rich-document-parsers");
    const doc = await (/\.odt$/i.test(name) ? parseOdtBytes : parseDocxBytes)(bytes);
    return textPreview(name, plainText(doc.blocks));
  }
  if (/\.(pdf|xlsx)$/i.test(name)) {
    const sheets = await invoke<{name:string; text:string}[]>("agent_workspace_rpc", {
      method: "tool_extract_table", args: {format: name.split(".").pop()?.toLowerCase(), base64:bytesToBase64(bytes)},
    });
    if (!sheets.some(sheet => sheet.text.trim())) throw new Error(tr("未提取到文字，请查看原件。", "No text extracted. View the original file."));
    return textPreview(name, sheets.map(s => s.name + "\n" + s.text).join("\n\n"));
  }
  try {
    const text = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    if (!text.includes("\0")) return textPreview(name, text);
  } catch { /* Unsupported binary. */ }
  throw new Error(tr("暂不支持预览此格式，请查看原件。", "Open the original to view this format."));
}

export function WorkPreview({task, sources, onBack}: {task: WorkDetail; sources: Source[]; onBack: () => void}) {
  const {tr} = useI18n();
  const [views, setViews] = useState<Preview[]>([]);
  const [error, setError] = useState("");
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus({preventScroll:true});
    const abort = new AbortController();
    Promise.all(sources.map(src => loadPreview(src, task, abort.signal))).then(
      values => { if (!abort.signal.aborted) setViews(values); },
      e => { if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e)); },
    );
    return () => abort.abort();
  }, [task, sources]);
  const diff = views.length === 2 && views[0].text != null && views[1].text != null
    ? previewChanges(views[0].text, views[1].text) : undefined;
  return <>
    <div className="wh-row">
      <button type="button" ref={back} onClick={onBack}><WorkHistoryIcon kind="back" />{tr("返回","Back")}</button>
      <strong title={sources.map(s => s.name).join(" → ")}>{sources.map(s => s.name).join(" → ")}</strong>
    </div>
    <div className="wh-scroll wh-preview" tabIndex={0}>
      {error ? <div role="alert">{error}</div> : !views.length ? tr("读取中…", "Loading…") : <>
        {views.some(v => v.limited) && <small>{tr("仅预览开头部分", "Showing the beginning only")}</small>}
        {diff ? <>
          {diff.some(r => r.side !== " ") ? <div className="wh-legend">
            <span>{tr("− 上次", "− Previous")}</span><span>{tr("+ 本次", "+ Current")}</span>
          </div> : <small>{tr("预览文字一致，版式或图片可能不同。", "The preview text matches. Formatting or images may differ.")}</small>}
          <pre>{diff.map((r,i) => <span key={i} data-side={r.side}><span aria-hidden="true">{r.side}</span>{r.text || "\u00a0"}</span>)}</pre>
        </> : <div className="wh-columns">{views.map((v,i) => <div key={i}>
          {views.length > 1 && <small>{i ? tr("本次","Current") : tr("上次","Previous")}</small>}
          {v.image ? <img src={v.image} alt={v.name}/> : <pre>{v.text}</pre>}
        </div>)}</div>}
      </>}
    </div>
  </>;
}
export type WorkPreviewSources = Source[];
