import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type Ref, type RefObject } from "react";
import type { ToolContextCapture } from "../shared/tool-view-context";
import { useI18n } from "../shared/i18n";
import {
  exceedsHtmlPreviewLimit,
  HTML_PREVIEW_MAX_BYTES,
  htmlPreviewLink,
  htmlPreviewSandbox,
  htmlPreviewUrl,
  htmlPreviewWithLinks,
  htmlPreviewWithToolContext,
  requestHtmlPreviewToolContext,
  type HtmlPreviewMode,
} from "./html-preview-frame";

export interface SandboxedHtmlFrameProps {
  html: string;
  title: string;
  mode: HtmlPreviewMode;
  className?: string;
  style?: CSSProperties;
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  captureContextRef?: Ref<ToolContextCapture>;
  onOpenLink?: (href: string) => void;
}

type FrameState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "error"; kind: "limit_exceeded" }
  | { status: "error"; kind: "init_failed" }
  | { status: "error"; kind: "custom"; message: string };

export function SandboxedHtmlFrame({
  html,
  title,
  mode,
  className,
  style,
  iframeRef,
  captureContextRef,
  onOpenLink,
}: SandboxedHtmlFrameProps) {
  const { tr } = useI18n();
  const inTauri = isTauri();
  const [frameState, setFrameState] = useState<FrameState>(() => ({ status: "loading" }));
  const localRef = useRef<HTMLIFrameElement>(null);
  const frameRef = iframeRef ?? localRef;
  const enableLinks = mode === "interactive" && !!onOpenLink;
  const preview = useMemo(() => enableLinks ? htmlPreviewWithLinks(html) : null, [enableLinks, html]);
  const enableCapture = mode === "interactive" && !!captureContextRef;
  const previewWithLinks = preview?.html ?? html;
  const toolContext = useMemo(() => {
    if (!enableCapture) return null;
    const withContext = htmlPreviewWithToolContext(previewWithLinks);
    return exceedsHtmlPreviewLimit(withContext.html, HTML_PREVIEW_MAX_BYTES + 1024) ? null : withContext;
  }, [enableCapture, previewWithLinks]);
  const frameHtml = toolContext?.html ?? previewWithLinks;
  useImperativeHandle(captureContextRef, () => async () => {
    const frame = frameRef.current?.contentWindow;
    return frame && toolContext ? requestHtmlPreviewToolContext(frame, toolContext.nonce) : {};
  }, [frameRef, toolContext]);

  useEffect(() => {
    if (!preview || !onOpenLink) return;
    const receive = (event: MessageEvent) => {
      const href = htmlPreviewLink(event, frameRef.current?.contentWindow, preview.nonce);
      if (href) onOpenLink(href);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [frameRef, onOpenLink, preview]);

  useEffect(() => {
    if (!inTauri) return;
    if (exceedsHtmlPreviewLimit(html)) {
      setFrameState({ status: "error", kind: "limit_exceeded" });
      return;
    }

    let cancelled = false;
    let activeToken: string | null = null;
    setFrameState({ status: "loading" });

    void invoke<string>("agent_html_preview_register", { html: frameHtml, mode })
      .then((token) => {
        if (cancelled) {
          void invoke("agent_html_preview_release", { token }).catch(() => {});
          return;
        }
        activeToken = token;
        setFrameState({ status: "ready", url: htmlPreviewUrl(token) });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof Error) {
          setFrameState({ status: "error", kind: "custom", message: error.message });
        } else if (typeof error === "string" && error.trim()) {
          setFrameState({ status: "error", kind: "custom", message: error });
        } else {
          setFrameState({ status: "error", kind: "init_failed" });
        }
      });

    return () => {
      cancelled = true;
      if (activeToken) {
        const token = activeToken;
        activeToken = null;
        void invoke("agent_html_preview_release", { token }).catch(() => {});
      }
    };
  }, [html, frameHtml, inTauri, mode]);

  const sandbox = htmlPreviewSandbox(mode);

  if (!inTauri) {
    return (
      <iframe
        ref={frameRef}
        className={className}
        style={style}
        sandbox={sandbox}
        referrerPolicy="no-referrer"
        srcDoc={frameHtml}
        title={title}
      />
    );
  }

  if (frameState.status === "error") {
    const errorText = frameState.kind === "limit_exceeded"
      ? tr(
        "HTML 预览内容超过 16 MiB 上限，请保存后使用外部浏览器查看。",
        "HTML preview exceeds the 16 MiB limit. Save the file and open it in an external browser.",
      )
      : frameState.kind === "init_failed"
        ? tr("HTML 预览初始化失败。", "Failed to initialize HTML preview.")
        : frameState.message;
    return (
      <div className="agent-file-notice" role="alert" style={style}>
        <span>{errorText}</span>
      </div>
    );
  }

  if (frameState.status === "loading") {
    return <div className={className} style={style} aria-busy="true" />;
  }

  return (
    <iframe
      key={frameState.url}
      ref={frameRef}
      className={className}
      style={style}
      sandbox={sandbox}
      referrerPolicy="no-referrer"
      src={frameState.url}
      title={title}
    />
  );
}
