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

export function exceedsHtmlPreviewLimit(html: string, maxBytes = HTML_PREVIEW_MAX_BYTES): boolean {
  if (html.length > maxBytes) return true;
  if (html.length * 3 <= maxBytes) return false;
  return new TextEncoder().encode(html).byteLength > maxBytes;
}
