import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState, type CSSProperties } from "react";
import {
  exceedsHtmlPreviewLimit,
  htmlPreviewSandbox,
  htmlPreviewUrl,
  type HtmlPreviewMode,
} from "./html-preview-frame";

export interface SandboxedHtmlFrameProps {
  html: string;
  title: string;
  mode: HtmlPreviewMode;
  className?: string;
  style?: CSSProperties;
}

type FrameState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "error"; message: string };

export function SandboxedHtmlFrame({
  html,
  title,
  mode,
  className,
  style,
}: SandboxedHtmlFrameProps) {
  const inTauri = isTauri();
  const [frameState, setFrameState] = useState<FrameState>(() => ({ status: "loading" }));

  useEffect(() => {
    if (!inTauri) return;
    if (exceedsHtmlPreviewLimit(html)) {
      setFrameState({
        status: "error",
        message: "HTML 预览内容超过 16 MiB 上限，请保存后使用外部浏览器查看。",
      });
      return;
    }

    let cancelled = false;
    let activeToken: string | null = null;
    setFrameState({ status: "loading" });

    void invoke<string>("agent_html_preview_register", { html, mode })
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
        const message = error instanceof Error
          ? error.message
          : typeof error === "string" && error.trim()
            ? error
            : "HTML 预览初始化失败。";
        setFrameState({ status: "error", message });
      });

    return () => {
      cancelled = true;
      if (activeToken) {
        const token = activeToken;
        activeToken = null;
        void invoke("agent_html_preview_release", { token }).catch(() => {});
      }
    };
  }, [html, inTauri, mode]);

  const sandbox = htmlPreviewSandbox(mode);

  if (!inTauri) {
    return (
      <iframe
        className={className}
        style={style}
        sandbox={sandbox}
        referrerPolicy="no-referrer"
        srcDoc={html}
        title={title}
      />
    );
  }

  if (frameState.status === "error") {
    return (
      <div className="agent-file-notice" role="alert" style={style}>
        <span>{frameState.message}</span>
      </div>
    );
  }

  if (frameState.status === "loading") {
    return <div className={className} style={style} aria-busy="true" />;
  }

  return (
    <iframe
      key={frameState.url}
      className={className}
      style={style}
      sandbox={sandbox}
      referrerPolicy="no-referrer"
      src={frameState.url}
      title={title}
    />
  );
}
