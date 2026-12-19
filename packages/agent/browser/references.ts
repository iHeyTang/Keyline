// Desktop references are short, typed handles. Only the browser manager keeps
// the live URL (including query parameters), element locator or selected text.
export interface BrowserReference {
  kind: "browser";
  source: "page" | "element" | "selection";
  id: string;
  label: string;
  host: string;
}

export const MAX_BROWSER_SELECTION = 2400;
const names = { page: "网页", element: "元素", selection: "选文" } as const;

export function isBrowserReference(value: unknown): value is BrowserReference {
  const ref = value as Partial<BrowserReference> | null;
  return ref?.kind === "browser" && typeof ref.id === "string" && /^bref_[a-f0-9-]{36}$/.test(ref.id)
    && typeof ref.label === "string" && ref.label.length > 0 && ref.label.length <= 128
    && typeof ref.host === "string" && /^[a-zA-Z0-9.:[\]_-]{1,255}$/.test(ref.host)
    && (ref.source === "page" || ref.source === "element" || ref.source === "selection");
}

export function referenceLabel(text: string) {
  // A webpage title must not create a new directive or route a message to a partner.
  return Array.from(text.slice(0, 1024).replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").replace(/@/g, "＠").trim()).slice(0, 60).join("");
}

export function formatBrowserReference(ref: BrowserReference) {
  return '[内置浏览器引用·' + names[ref.source] + ' browser_snapshot(tabId="' + ref.id + '") '
    + ref.host + ' ' + JSON.stringify(referenceLabel(ref.label)) + ']';
}

export function parseBrowserReference(line: string): BrowserReference | undefined {
  const match = line.match(/^\[内置浏览器引用·(网页|元素|选文) browser_snapshot\(tabId="(bref_[a-f0-9-]{36})"\) (\S+) (".*")\]$/u);
  if (!match) return;
  try {
    const ref = {
      kind: "browser", id: match[2], host: match[3], label: JSON.parse(match[4]),
      source: match[1] === "网页" ? "page" : match[1] === "元素" ? "element" : "selection",
    };
    if (isBrowserReference(ref) && formatBrowserReference(ref) === line) return ref;
  } catch { /* Ordinary text that happens to resemble a reference. */ }
}
