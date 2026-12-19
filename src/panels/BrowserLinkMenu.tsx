import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { agentExternalUrl, agentInternalLink } from "./agent-links";
import { useI18n } from "../shared/i18n";

interface LinkTarget { href: string; url: string; x: number; y: number }

export function BrowserLinkMenu({ onOpenLink, onOpenChange, resolveTabUrl }: {
  onOpenLink: (href: string) => void;
  onOpenChange: (open: boolean) => void;
  resolveTabUrl: (id: string) => string | undefined;
}) {
  const { tr } = useI18n();
  const [target, setTarget] = useState<LinkTarget | null>(null);
  const popover = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const show = (e: MouseEvent) => {
      const link = e.target instanceof Element && e.target.closest("a.agent-markdown-link, a.pp-user-md-link, a[href^='keyline://browser/']");
      if (!link) return;
      const href = link.getAttribute("href") ?? "";
      const internal = agentInternalLink(href);
      const raw = internal?.kind === "browser"
        ? internal.url ?? resolveTabUrl(internal.tabId!) : href;
      if (!raw || !agentExternalUrl(raw) || raw.length > 2048) return;
      e.preventDefault();
      setTarget({ href, url: raw, x: e.clientX, y: e.clientY });
    };
    document.addEventListener("contextmenu", show);
    return () => document.removeEventListener("contextmenu", show);
  }, [resolveTabUrl]);

  useLayoutEffect(() => {
    const el = popover.current;
    if (!target || !el) return;
    const close = () => setTarget(null);
    const outside = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); close(); }
    };
    el.style.left = Math.max(4, Math.min(target.x, innerWidth - el.offsetWidth - 6)) + "px";
    el.style.top = Math.max(4, Math.min(target.y, innerHeight - el.offsetHeight - 6)) + "px";
    el.querySelector("button")?.focus({ preventScroll: true });
    onOpenChange(true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("blur", close);
    return () => {
      onOpenChange(false);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", close);
    };
  }, [target, onOpenChange]);
  if (!target) return null;
  const open = (href: string) => { setTarget(null); onOpenLink(href); };
  return (
    <div className="eb-link-menu" ref={popover} role="group" aria-label={tr("网页链接", "Page link")}>
      <button type="button" onClick={() => open(target.href.startsWith("keyline://browser/")
        ? target.href : "keyline://browser/open?url=" + encodeURIComponent(target.url))}>
        {tr("在侧栏浏览器中打开", "Open in sidebar browser")}
      </button>
      <button type="button" onClick={() => open(target.url)}>
        {tr("在系统浏览器中打开", "Open in system browser")}
      </button>
      <button type="button" onClick={() => {
        setTarget(null);
        void invoke("copy_text", { text: target.url }).catch(() => navigator.clipboard.writeText(target.url));
      }}>{tr("复制链接", "Copy link")}</button>
    </div>
  );
}
