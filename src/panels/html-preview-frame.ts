import { captureToolViewContext, cleanToolViewContext, type ToolViewContext } from "../shared/tool-view-context.ts";
import { agentExternalUrl } from "./agent-links.ts";

export type HtmlPreviewMode = "interactive" | "static";

export const HTML_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export function htmlPreviewUrl(
  token: string,
  platform = typeof navigator !== "undefined" ? navigator.platform : "",
): string {
  const isWin = platform.startsWith("Win");
  const origin = isWin ? "http://keyline-preview.localhost" : "keyline-preview://localhost";
  return `${origin}/${encodeURIComponent(token)}/index.html`;
}

export function htmlPreviewSandbox(mode: HtmlPreviewMode): string {
  return mode === "interactive" ? "allow-scripts allow-forms" : "";
}

// Stop before its first element, preserving any document type declaration.
const documentPrefix = /^\s*(?:<!--[^<>]*-->\s*)*(?:<!doctype\s+html\b[^<>]*>\s*)?/i;

// Run before the file's own scripts and meta CSP. Keep the document's doctype
// and remove the script (including its per-preview secret) before file code runs.
export function htmlPreviewWithLinks(html: string) {
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join("-");
  const script = String.raw`<script>(() => {
    "use strict";
    document.currentScript.remove();
    const send = parent.postMessage.bind(parent);
    window.addEventListener("click", event => {
      if (event.defaultPrevented || event.button !== 0) return;
      const link = event.target.closest?.("a[href], area[href]");
      if (!link || link.hasAttribute("download")) return;
      const href = link.getAttribute("href").trim();
      if (href.startsWith("#") && location.href.startsWith("about:srcdoc")) {
        event.preventDefault();
        location.hash = href;
        return;
      }
      if (!/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      if (event.isTrusted && href.length <= 8192) send({ type: "keyline-preview-link", nonce: "${nonce}", href }, "*");
    });
  })();</script>`;
  return { nonce, html: html.replace(documentPrefix, (start) => start + script) };
}

export function htmlPreviewLink(
  event: MessageEvent,
  frame: Window | null | undefined,
  nonce: string,
): string | undefined {
  if (!frame || event.source !== frame || event.origin !== "null") return;
  const message = event.data;
  if (message?.type !== "keyline-preview-link" || message.nonce !== nonce) return;
  const href = message.href;
  if (typeof href !== "string" || href.length > 8192 || /[\u0000-\u001f\u007f]/u.test(href)) return;
  const url = agentExternalUrl(href);
  if (url && url.href.length <= 8192) return url.href;
}

/** Only tool frames request a snapshot, in response to an explicit user action. */
export function htmlPreviewWithToolContext(html: string) {
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join("-");
  const script = `<script>(() => {
    "use strict";
    document.currentScript.remove();
    const capture = (${captureToolViewContext.toString()});
    const send = parent.postMessage.bind(parent);
    window.addEventListener("message", event => {
      const request = event.data;
      if (event.source !== parent || request?.type !== "keyline-preview-tool-context-request"
        || request.nonce !== "${nonce}" || typeof request.id !== "string") return;
      event.stopImmediatePropagation();
      send({ type: "keyline-preview-tool-context", nonce: "${nonce}", id: request.id, context: capture(document.body) }, "*");
    }, true);
  })();</script>`;
  return { nonce, html: html.replace(documentPrefix, (start) => start + script) };
}

export function requestHtmlPreviewToolContext(frame: Window, nonce: string): Promise<ToolViewContext> {
  return new Promise(resolve => {
    const id = crypto.randomUUID();
    const finish = (context: ToolViewContext) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(context);
    };
    const receive = (event: MessageEvent) => {
      if (event.origin !== "null" || event.source !== frame) return;
      const message = event.data;
      if (message?.type !== "keyline-preview-tool-context" || message.nonce !== nonce || message.id !== id) return;
      finish(cleanToolViewContext(message.context));
    };
    const timer = setTimeout(() => finish({}), 900);
    window.addEventListener("message", receive);
    try {
      frame.postMessage({ type: "keyline-preview-tool-context-request", nonce, id }, "*");
    } catch {
      finish({});
    }
  });
}

export function exceedsHtmlPreviewLimit(html: string, maxBytes = HTML_PREVIEW_MAX_BYTES): boolean {
  if (html.length > maxBytes) return true;
  if (html.length * 3 <= maxBytes) return false;
  return new TextEncoder().encode(html).byteLength > maxBytes;
}
