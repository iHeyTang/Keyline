import { invoke, isTauri } from "@tauri-apps/api/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../shared/i18n";
import { openSystemPermissionSettings } from "../shared/system-permissions";
import { fallbackPlatformCapabilities } from "../shared/platform-capabilities";
import {
  initialReferencePaths, quoteReference, referenceChoices, referenceStillCurrent,
  type DesktopFile, type DesktopSnapshot, type ReferenceChoice, type ReferenceSource,
} from "../shared/desktop-references";
import "./desktop-references.css";

interface NativeFile {
  contextId: string;
  id: string;
  name: string;
  mime: string;
  size: number;
  isImage: boolean;
  base64?: string;
  textExcerpt?: string;
  truncated?: boolean;
}

interface Props {
  launcher?: boolean;
  context?: ReferenceSource | null;
  existing?: readonly { selectedText?: string }[];
  remaining: number;
  disabled?: boolean;
  onResize?: (height: number) => void;
  onDismiss?: () => void;
  onAttach: (files: DesktopFile[], native: NativeFile[]) => void | Promise<void>;
}

const readSnapshot = () => invoke<DesktopSnapshot | null>("desktop_references");

export function DesktopReferences({ launcher, context, existing = [], remaining, disabled, onResize, onDismiss, onAttach }: Props) {
  const { tr } = useI18n();
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState("");
  const [needsScreenPermission, setNeedsScreenPermission] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const row = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const current = useRef({ remaining, disabled, onAttach });
  const visible = isTauri() && !hidden && remaining > 0 && (!launcher || Boolean(context));
  const canCapture = fallbackPlatformCapabilities().platform === "macos";

  useLayoutEffect(() => {
    current.current = { remaining, disabled, onAttach };
  });
  useLayoutEffect(() => {
    active.current = visible;
    return () => { active.current = false; };
  }, [visible]);
  useLayoutEffect(() => {
    if (!onResize || !row.current) return;
    const el = row.current;
    const measure = () => onResize(el.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => { observer.disconnect(); onResize(0); };
  }, [visible, onResize]);

  if (!visible) return null;
  const choices = snapshot ? referenceChoices(snapshot) : [];
  const files = choices.filter(choice => choice.kind === "file");
  const multiple = files.length > 1;
  const alreadyQuoted = (item: ReferenceChoice) => item.kind !== "file" && existing.some(a => a.selectedText === item.value);
  const shortcut = launcher && context && !snapshot ? referenceChoices({ source: context }).find(item => !alreadyQuoted(item)) : undefined;
  const permission = needsScreenPermission ? "screen_recording" : snapshot?.needsAccessibility ? "accessibility" : null;
  const blocked = busy || disabled;
  const source = snapshot?.source ?? context;
  const discover = source?.appId === "com.apple.finder" || source?.appId === "explorer.exe"
    ? tr("查看选中的文件", "Selected files")
    : source?.pageUrl ? tr("查看 {name} 选区", "Check {name} selection", { name: source.appName })
    : source?.appName ? tr("引用 {name} 内容", "Reference {name}", { name: source.appName })
    : tr("引用桌面内容", "Reference desktop");
  const selectionLabel = tr("选中文字", "Selected text");
  const linkLabel = tr("网页链接", "Web link");

  function show(next: DesktopSnapshot | null) {
    setSnapshot(next);
    const options = next ? referenceChoices(next) : [];
    setSelected(initialReferencePaths(options, current.current.remaining, snapshot ? selected : undefined));
    if (next?.needsAccessibility) {
      setNotice(tr("请在系统设置中允许辅助功能，或直接粘贴内容。", "Allow Accessibility in System Settings, or paste the content."));
    } else if (!options.length) {
      setNotice(tr("未检测到选区、网页链接或文件，可直接拖入或粘贴。", "No selection, web link or file found. Drop or paste content instead."));
    }
  }

  async function run(operation: () => Promise<void>) {
    if (blocked) return;
    setBusy(true);
    setNeedsScreenPermission(false);
    setNotice("");
    try {
      await operation();
    } catch (error) {
      if (!active.current) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message === "screen_recording_required") {
        setNeedsScreenPermission(true);
        setNotice(tr("截取窗口或区域需要屏幕录制权限。", "Allow Screen Recording to capture a window or area."));
      } else setNotice(message);
    } finally {
      setBusy(false);
    }
  }

  async function attach(files: DesktopFile[], native: NativeFile[]) {
    if (!active.current || current.current.disabled) return;
    const count = files.length + native.length;
    if (count < 1 || count > current.current.remaining) {
      setNotice(tr("可用附件数量已变化，请重新选择。", "The attachment limit changed. Select again."));
      return;
    }
    await current.current.onAttach(files, native);
    if (active.current) {
      setSnapshot(null);
      setSelected(new Set());
    }
  }

  function choose(chosen: ReferenceChoice[], direct?: ReferenceSource) {
    const previous = direct ? { source: direct } : snapshot;
    if (!previous || !chosen.length || chosen.some(alreadyQuoted)) return;
    void run(async () => {
      // A known URL or document can be added in one click, without reading
      // any other selected content from the app.
      const metadata = direct && await invoke<ReferenceSource | null>("launcher_frontmost_context");
      const fresh = direct ? (metadata && { source: metadata }) ?? null : await readSnapshot();
      if (!active.current) return;
      if (!referenceStillCurrent(previous, fresh, chosen)) {
        show(fresh);
        setNotice(tr("来源已变化，请重新选择。", "Source changed. Choose again."));
        return;
      }
      const paths = chosen.filter(c => c.kind === "file").map(c => c.value);
      const native = paths.length ? await invoke<NativeFile[]>("read_dropped_files", { paths }) : [];
      if (native.length !== paths.length) {
        setNotice(tr("未能完整读取，请重新选择文件。", "Some files could not be read. Select again."));
        return;
      }
      const quoted = chosen.filter(c => c.kind !== "file").map(c =>
        quoteReference(c, c.kind === "selection" ? selectionLabel : linkLabel, previous.source));
      await attach(quoted, native);
    });
  }

  function capture(windowMode: boolean) {
    void run(async () => {
      const shot = await invoke<{ base64: string; mimeType: string; name: string } | null>(
        "capture_reference_screenshot", { windowMode },
      );
      if (!shot || !active.current) return;
      const bytes = Uint8Array.from(atob(shot.base64), char => char.charCodeAt(0));
      await attach([new File([bytes], shot.name, { type: shot.mimeType })], []);
    });
  }

  function close() {
    if (snapshot || notice) {
      setNeedsScreenPermission(false);
      setSnapshot(null);
      setSelected(new Set());
      setNotice("");
    } else if (onDismiss) {
      onDismiss();
    } else {
      setHidden(true);
    }
  }

  return (
    <div
      ref={row}
      className="desktop-references"
      data-launcher={launcher || undefined}
      aria-busy={busy}
      onMouseDown={event => {
        // Keep typing in the original field after dismissing a suggestion.
        if ((event.target as Element).closest("button")) event.preventDefault();
      }}
      onKeyDown={event => {
        if (event.key === "Escape") close();
        event.stopPropagation();
      }}
    >
      <div className="desktop-references-row">
        <button
          type="button"
          disabled={blocked}
          className="desktop-references-source"
          aria-expanded={!!snapshot}
          title={tr("查看选中文字、网页链接或文件", "Check selected text, web links or files")}
          onClick={() => void run(async () => {
            const latest = await readSnapshot();
            if (active.current) show(latest);
          })}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
            <rect x="1.5" y="2" width="13" height="9" rx="2" />
            <path d="M8 11v3M5 14h6M4.5 7V5h2M11.5 6v2h-2" />
          </svg>
          <span>{busy ? tr("读取中…", "Reading…")
            : snapshot ? tr("刷新 · {name}", "Refresh · {name}", { name: source?.appName || tr("桌面", "Desktop") })
            : discover}</span>
        </button>
        {shortcut && context && (
          <button type="button" disabled={blocked} title={shortcut.value} onClick={() => choose([shortcut], context)}>
            {shortcut.kind === "link" ? tr("引用网页链接", "Add web link") : tr("引用当前文件", "Add document")}
          </button>
        )}
        {canCapture && (
          <>
            <button type="button" disabled={blocked} onClick={() => capture(true)}>{tr("截取窗口", "Capture window")}</button>
            <button type="button" disabled={blocked} onClick={() => capture(false)}>{tr("截取区域", "Capture area")}</button>
          </>
        )}
        {(launcher || snapshot || notice) && (
          <button
            type="button" className="desktop-references-close" disabled={busy}
            aria-label={tr("收起桌面引用", "Dismiss desktop references")} onClick={close}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M4 12l8-8" /></svg>
          </button>
        )}
      </div>
      {notice && (
        <div role="status" className="desktop-references-notice">
          {notice}
          {permission && (
            <button type="button" disabled={blocked} onClick={() => void run(() => openSystemPermissionSettings(permission))}>
              {tr("打开系统设置", "Open settings")}
            </button>
          )}
        </div>
      )}
      {choices.length > 0 && (
        <div className="desktop-references-choices" role="group" aria-label={tr("可引用的内容", "Available references")}>
          {choices.map(choice => {
            const file = choice.kind === "file";
            const name = file ? choice.value.split(/[\\/]/).pop() : choice.value;
            if (file && multiple) {
              const checked = selected.has(choice.value);
              return (
                <label key={choice.value} title={choice.value} data-checked={checked || undefined}>
                  <input type="checkbox" checked={checked}
                    disabled={blocked || (!checked && selected.size >= remaining)}
                    onChange={() => {
                      const next = new Set(selected);
                      if (checked) next.delete(choice.value);
                      else next.add(choice.value);
                      setSelected(next);
                    }}
                  />
                  <span>{name}</span>
                </label>
              );
            }
            const label = file ? tr("文件", "File") : choice.kind === "link" ? linkLabel
              : Array.from(choice.value).length >= 4000 ? tr("选区前 4,000 字", "First 4,000 characters") : selectionLabel;
            const used = alreadyQuoted(choice);
            return (
              <button type="button" key={choice.kind} title={choice.value} disabled={blocked || used} onClick={() => choose([choice])}>
                <b>{label}</b><span>{name}</span>
                {used && <b>{tr("已引用", "Attached")}</b>}
              </button>
            );
          })}
        </div>
      )}
      {multiple && (
        <div className="desktop-references-row desktop-references-confirm">
          <span>{tr("共 {n} 份，最多选 {limit} 份", "{n} files · Choose up to {limit}", {
            n: files.length, limit: Math.min(files.length, remaining),
          })}</span>
          <button type="button" disabled={blocked || !selected.size || selected.size > remaining}
            onClick={() => choose(files.filter(f => selected.has(f.value)))}>
            {selected.size ? tr("引用选中的 {n} 份文件", "Attach {n} selected files", { n: selected.size })
              : tr("请选择文件", "Choose files")}
          </button>
        </div>
      )}
    </div>
  );
}
