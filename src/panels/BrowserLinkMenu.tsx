import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { preferredLinkBrowser, setSiteLinkBrowser, type LinkBrowser } from "../shared/browser-link-preferences";
import { linkMenuPosition, opensSeparateTab, type LinkOpenAction, type ConversationPage } from "./browser-links";
import { useI18n } from "../shared/i18n";

interface LinkTarget { href: string; url: URL; x: number; y: number }

export function BrowserLinkMenu({ onOpenLink, onError, resolvePage }: {
  onOpenLink: (href: string, once: LinkOpenAction) => void;
  onError: (message: string) => void;
  resolvePage: (href: string) => ConversationPage | undefined;
}) {
  const { tr } = useI18n();
  const [target, setTarget] = useState<LinkTarget | null>(null);
  const popover = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handleLink = (e: MouseEvent) => {
      const menu = e.type === "contextmenu";
      if (!menu && !opensSeparateTab(e)) return;
      const link = e.target instanceof Element && e.target.closest("a.agent-markdown-link, a.pp-user-md-link, a[href^='keyline://browser/']");
      if (!link) return;
      const href = link.getAttribute("href") ?? "";
      const page = resolvePage(href);
      if (!page) return;
      e.preventDefault();
      if (menu) {
        setTarget({ href, url: page.url, x: e.clientX, y: e.clientY });
      } else {
        // Intercept before either the partner or user Markdown renderer opens the link.
        e.stopPropagation();
        setTarget(null);
        onOpenLink(href, "new-tab");
      }
    };
    document.addEventListener("contextmenu", handleLink);
    document.addEventListener("click", handleLink, true);
    document.addEventListener("auxclick", handleLink, true);
    return () => {
      document.removeEventListener("contextmenu", handleLink);
      document.removeEventListener("click", handleLink, true);
      document.removeEventListener("auxclick", handleLink, true);
    };
  }, [resolvePage, onOpenLink]);

  useLayoutEffect(() => {
    const el = popover.current;
    if (!target || !el) return;
    const close = () => setTarget(null);
    const outside = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); close(); return; }
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      e.stopPropagation();
      const items = Array.from(el.querySelectorAll("button"));
      const index = items.findIndex(item => item === document.activeElement);
      items[(index + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length]?.focus();
    };
    const viewport = document.querySelector('.pp-ws-drawer[data-open="true"] .eb-viewport');
    const bounds = viewport?.getBoundingClientRect();
    const { left, top } = linkMenuPosition(target,
      { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }, bounds);
    el.style.left = left + "px";
    el.style.top = top + "px";
    el.querySelector("button")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", keydown, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", keydown, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [target]);
  if (!target) return null;
  const preferred = preferredLinkBrowser(target.url);
  const open = (where: LinkBrowser, remember = false) => {
    setTarget(null);
    if (remember && !setSiteLinkBrowser(target.url.hostname, where)) {
      onError(tr("未能保存网站偏好，仅本次生效。", "Could not save this preference. It applies only this time."));
    }
    onOpenLink(target.href, where);
  };
  const copy = async () => {
    setTarget(null);
    try {
      await invoke("copy_text", { text: target.url.href });
    } catch {
      try { await navigator.clipboard.writeText(target.url.href); }
      catch { onError(tr("复制链接失败。", "Could not copy the link.")); }
    }
  };
  return (
    <div className="eb-link-menu" ref={popover} role="menu" aria-label={tr("网页链接", "Page link")}>
      <button type="button" role="menuitemradio" aria-checked={preferred === "builtin"} onClick={() => open("builtin")}>
        {tr("在内置浏览器中打开", "Open in built-in browser")}
      </button>
      <button type="button" role="menuitemradio" aria-checked={preferred === "system"} onClick={() => open("system")}>
        {tr("在系统浏览器中打开", "Open in system browser")}
      </button>
      <button type="button" role="menuitem" onClick={() => {
        setTarget(null);
        onOpenLink(target.href, "new-tab");
      }}>
        {tr("在新页签中打开", "Open in new tab")}
        <span className="eb-link-shortcut">{/Mac/i.test(navigator.platform) ? "⌘" : "Ctrl"} + {tr("单击", "Click")}</span>
      </button>
      <div role="separator" />
      <button type="button" role="menuitem" title={target.url.hostname} onClick={() => open("builtin", true)}>
        {tr("始终在内置浏览器中打开此网站", "Always open this site in the built-in browser")}
      </button>
      <button type="button" role="menuitem" title={target.url.hostname} onClick={() => open("system", true)}>
        {tr("始终在系统浏览器中打开此网站", "Always open this site in the system browser")}
      </button>
      <div role="separator" />
      <button type="button" role="menuitem" onClick={copy}>{tr("复制链接", "Copy link")}</button>
    </div>
  );
}
