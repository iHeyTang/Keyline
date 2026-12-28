import { createHash } from "node:crypto";

export type WebWatcherExtractMode = "text" | "html" | "links" | "json";

function stripTagsToReadableText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<(?:br|p|div|li|tr|h[1-6]|section|article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function selectHtmlRegion(html: string, selector?: string): string {
  const sel = (selector || "").trim();
  if (!sel) return html;
  // Support simple #id, .class, or tag selectors purely locally (0-Token, no DOM parser dependency)
  if (sel.startsWith("#")) {
    const id = sel.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<([a-z0-9-]+)[^>]*\\bid\\s*=\\s*["']${id}["'][^>]*>([\\s\\S]*?)<\\/\\1>`, "i");
    const m = re.exec(html);
    if (m) return m[0];
  } else if (sel.startsWith(".")) {
    const cls = sel.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<([a-z0-9-]+)[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/\\1>`, "gi");
    const matches: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && matches.length < 40) {
      matches.push(m[0]);
    }
    if (matches.length > 0) return matches.join("\n");
  } else if (/^[a-z][a-z0-9-]*$/i.test(sel)) {
    const tag = sel.toLowerCase();
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
    const matches: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && matches.length < 40) {
      matches.push(m[0]);
    }
    if (matches.length > 0) return matches.join("\n");
  }
  return html;
}

/**
 * Pure 0-Token content extractor and SHA-1 fingerprint generator shared by
 * WebWatcherService, SignalFlowEngine (`web_url`), and AsyncWakeupManager (`http_poll`).
 */
export function extractWebWatcherContent(
  rawBody: string,
  options: { selector?: string; extractMode?: WebWatcherExtractMode } = {},
): { extracted: string; hash: string } {
  const mode = options.extractMode ?? "text";
  let extracted = "";
  if (mode === "json") {
    try {
      const parsed = JSON.parse(rawBody);
      if (options.selector?.trim()) {
        let cursor: unknown = parsed;
        for (const seg of options.selector.trim().replace(/^\$\.?/, "").split(".").filter(Boolean)) {
          if (cursor && typeof cursor === "object" && !Array.isArray(cursor)) {
            cursor = (cursor as Record<string, unknown>)[seg];
          } else {
            cursor = undefined;
            break;
          }
        }
        extracted = JSON.stringify(cursor ?? null, null, 2);
      } else {
        extracted = JSON.stringify(parsed, null, 2);
      }
    } catch {
      extracted = rawBody.trim();
    }
  } else if (mode === "links") {
    const region = selectHtmlRegion(rawBody, options.selector);
    const links: string[] = [];
    const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(region)) !== null && links.length < 80) {
      const href = m[1]!.trim();
      const label = stripTagsToReadableText(m[2]!).replace(/\s+/g, " ").slice(0, 120);
      links.push(label ? `${label} -> ${href}` : href);
    }
    extracted = links.join("\n");
  } else if (mode === "html") {
    extracted = selectHtmlRegion(rawBody, options.selector).trim();
  } else {
    extracted = stripTagsToReadableText(selectHtmlRegion(rawBody, options.selector));
  }

  const normalized = extracted.replace(/\r\n/g, "\n").trim();
  const hash = createHash("sha1").update(normalized).digest("hex");
  return { extracted: normalized.slice(0, 12_000), hash };
}

export function computeWebDiffSummary(previousExcerpt: string | undefined, nextExcerpt: string): string {
  if (!previousExcerpt) return "首次捕获基线内容。";
  const prevLines = new Set(previousExcerpt.split("\n").map((l) => l.trim()).filter(Boolean));
  const nextLines = nextExcerpt.split("\n").map((l) => l.trim()).filter(Boolean);
  const added = nextLines.filter((l) => !prevLines.has(l)).slice(0, 8);
  const nextSet = new Set(nextLines);
  const removed = [...prevLines].filter((l) => !nextSet.has(l)).slice(0, 5);
  const parts: string[] = [];
  if (added.length > 0) parts.push(`新增内容：\n+ ${added.join("\n+ ")}`);
  if (removed.length > 0) parts.push(`移除内容：\n- ${removed.join("\n- ")}`);
  return parts.join("\n\n") || "页面内容指纹已发生变化。";
}
