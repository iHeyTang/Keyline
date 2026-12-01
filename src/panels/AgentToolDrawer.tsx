import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../packages/ui/index.js";
import type { ExtensionHandoff, QuickAction } from "../../packages/agent/protocol.ts";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { loadRegisteredExtensions, openExtensionWithInput, type RegisteredExtension } from "../extensions/registry";
import {
  CURATED_DEFAULT_TOOL_IDS, clipboardPreviewImageFile, inspectClipboardPreview,
  renderQuickActionPrompt, runQuickTransform, type ClipboardPreview,
} from "../shared/quick-tools";
import type { AgentDraftAttachment } from "./agent-draft";

export interface AgentToolDrawerProps {
  open: boolean;
  quickActions: QuickAction[];
  currentDraftText: string;
  onClose: () => void;
  onInsertText: (text: string, replace?: boolean) => void;
  onInsertAttachment: (attachment: AgentDraftAttachment) => void;
  onOpenExtension?: (handoff: ExtensionHandoff, recordId?: string) => Promise<void> | void;
  onNotice?: (text: string) => void;
}

function PopoutGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none">
      <path d="M7.75 3.25h-4.5A1.25 1.25 0 0 0 2 4.5V12c0 .69.56 1.25 1.25 1.25h9c.69 0 1.25-.56 1.25-1.25V8.75M9.5 2.5H14v4.5M14 2.5 8.5 8"
        stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function AgentToolDrawer({
  open,
  quickActions,
  currentDraftText,
  onClose,
  onInsertText,
  onInsertAttachment,
  onOpenExtension,
  onNotice,
}: AgentToolDrawerProps) {
  const [extensions, setExtensions] = useState<RegisteredExtension[]>([]);
  const [clipboard, setClipboard] = useState<ClipboardPreview | null>(null);
  const [loadingClip, setLoadingClip] = useState(false);

  const refreshClipboard = async () => {
    setLoadingClip(true);
    try {
      const next = await invoke<ClipboardPreview>("launcher_clipboard_preview");
      setClipboard(next);
    } catch {
      setClipboard(null);
    } finally {
      setLoadingClip(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    let active = true;
    void refreshClipboard();
    void loadRegisteredExtensions().then((list) => {
      if (active) setExtensions(list.filter((ext) => Boolean(ext.manifest.search)));
    }).catch(() => {});
    return () => { active = false; };
  }, [open]);

  const sortedExtensions = useMemo(() => {
    return [...extensions].sort((a, b) => {
      const ai = CURATED_DEFAULT_TOOL_IDS.indexOf(a.manifest.id);
      const bi = CURATED_DEFAULT_TOOL_IDS.indexOf(b.manifest.id);
      if (ai !== bi) return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
      return a.manifest.title.localeCompare(b.manifest.title, "zh-CN");
    });
  }, [extensions]);

  const promptTemplates = useMemo(
    () => quickActions.filter((qa) => qa.kind === "agent_prompt").slice(0, 6),
    [quickActions],
  );

  const clipSuggestion = useMemo(() => inspectClipboardPreview(clipboard), [clipboard]);

  if (!open) return null;

  const openPinnedWindow = async (ext: RegisteredExtension) => {
    try {
      const inputText = currentDraftText.trim()
        || (clipboard?.kind === "text" ? (clipboard.text ?? "") : "");
      const inputImage = clipboardPreviewImageFile(clipboard);
      const viewAction = openExtensionWithInput(ext, { query: inputText, image: inputImage });
      const launch = await viewAction.pinnedLaunch();
      await invoke("open_pinned_extension", { launch });
      onClose();
    } catch (failure) {
      onNotice?.(typeof failure === "string" ? failure : "无法打开独立小窗。");
    }
  };

  const openTool = (ext: RegisteredExtension) => {
    if (onOpenExtension) {
      const inputText = currentDraftText.trim()
        || (clipboard?.kind === "text" ? (clipboard.text ?? "") : "");
      void Promise.resolve(onOpenExtension({
        extensionId: ext.manifest.id,
        title: ext.manifest.title,
        input: inputText,
      })).catch((failure) => {
        onNotice?.(typeof failure === "string" ? failure : "无法打开小工具。");
      });
      onClose();
      return;
    }
    void openPinnedWindow(ext);
  };

  const insertClipboard = (formattedJson = false) => {
    if (!clipboard || clipboard.kind === "empty") return;
    if (clipboard.kind === "image") {
      const file = clipboardPreviewImageFile(clipboard);
      if (file) {
        onInsertAttachment({ id: crypto.randomUUID(), name: file.name, type: file.type, file });
        onClose();
      }
      return;
    }
    const raw = clipboard.text ?? "";
    if (!raw.trim()) return;
    if (formattedJson) {
      try {
        const { output } = runQuickTransform("json_format", raw);
        onInsertText(`\`\`\`json\n${output}\n\`\`\``);
        onClose();
        return;
      } catch { /* fall back to raw */ }
    }
    onInsertText(raw);
    onClose();
  };

  const applyTemplate = (qa: QuickAction) => {
    const source = currentDraftText.trim()
      || (clipboard?.kind === "text" ? (clipboard.text ?? "").trim() : "");
    const rendered = renderQuickActionPrompt(qa.promptTemplate ?? "{{input}}", source);
    onInsertText(rendered, Boolean(currentDraftText.trim()));
    onClose();
  };

  return (
    <section className="agent-tool-drawer" aria-label="顺手小工具抽屉">
      <div className="agent-tool-drawer-head">
        <span>顺手小工具</span>
        <div className="agent-tool-drawer-head-actions">
          <Button variant="text" size="small" disabled={loadingClip} onClick={() => { void refreshClipboard(); }}>
            {loadingClip ? "读取中…" : "刷新剪贴板"}
          </Button>
          <Button variant="text" size="small" iconOnly aria-label="关闭小工具抽屉" onClick={onClose}>
            ×
          </Button>
        </div>
      </div>

      {/* 1. Clipboard quick insert */}
      <div className="agent-tool-drawer-section">
        <div className="agent-tool-drawer-label">当前剪贴板</div>
        {!clipboard || clipboard.kind === "empty" ? (
          <div className="agent-tool-drawer-empty">剪贴板为空，复制任意文本、JSON 或截图后可一键插入对话。</div>
        ) : (
          <div className="agent-tool-drawer-clip">
            <div className="agent-tool-drawer-clip-info">
              {clipSuggestion?.swatch && (
                <span className="agent-tool-drawer-swatch" style={{ backgroundColor: clipSuggestion.swatch }} />
              )}
              <span className="agent-tool-drawer-clip-title">
                {clipSuggestion ? `${clipSuggestion.badge} · ${clipSuggestion.title}`
                  : clipboard.kind === "image" ? `图片 (${clipboard.imageWidth}×${clipboard.imageHeight})`
                    : (clipboard.text ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}
              </span>
            </div>
            <div className="agent-tool-drawer-clip-btns">
              {clipboard.kind === "image" ? (
                <Button variant="capsule" size="small" onClick={() => insertClipboard(false)}>插入图片附件</Button>
              ) : (
                <>
                  <Button variant="capsule" size="small" onClick={() => insertClipboard(false)}>插入对话</Button>
                  {clipSuggestion?.kind === "json" && (
                    <Button variant="text" size="small" onClick={() => insertClipboard(true)}>格式化插入</Button>
                  )}
                  {clipSuggestion?.copyText && (clipSuggestion.kind === "math" || clipSuggestion.kind === "timestamp" || clipSuggestion.kind === "color") && (
                    <Button variant="text" size="small" onClick={() => { onInsertText(clipSuggestion.copyText!); onClose(); }}>
                      插入「{clipSuggestion.copyText.slice(0, 20)}」
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 2. Quick action prompt templates */}
      {promptTemplates.length > 0 && (
        <div className="agent-tool-drawer-section">
          <div className="agent-tool-drawer-label">一键套用快捷指令</div>
          <div className="agent-tool-drawer-chips">
            {promptTemplates.map((qa) => (
              <button key={qa.id} type="button" className="agent-tool-drawer-chip"
                title={qa.description || qa.title}
                onClick={() => applyTemplate(qa)}>
                {qa.title}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 3. Installed Keyline tools */}
      {sortedExtensions.length > 0 && (
        <div className="agent-tool-drawer-section">
          <div className="agent-tool-drawer-label">
            打开小工具（支持从工具页一键回传对话）
          </div>
          <div className="agent-tool-drawer-grid">
            {sortedExtensions.map((ext) => (
              <div key={ext.manifest.id} className="agent-tool-drawer-item">
                <button type="button" className="agent-tool-drawer-item-main"
                  onClick={() => openTool(ext)}>
                  <span className="agent-tool-drawer-item-icon" aria-hidden="true">
                    <ExtensionIcon dataUrl={ext.manifest.iconDataUrl} />
                  </span>
                  <span className="agent-tool-drawer-item-name">{ext.manifest.title}</span>
                </button>
                <button type="button" className="agent-tool-drawer-item-popout"
                  title={`在独立小窗打开「${ext.manifest.title}」`}
                  aria-label={`在独立小窗打开 ${ext.manifest.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void openPinnedWindow(ext);
                  }}>
                  <PopoutGlyph />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
