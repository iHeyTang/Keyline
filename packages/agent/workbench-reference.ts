// Only this compact reference crosses the prompt boundary. The bounded view is
// held by the workspace that issued it. Never forward a tool's input or URL.
const handle = /^wref_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const browserHandle = /^bref_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function workbenchLabel(label: string) {
  return Array.from(label.slice(0, 512).replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .replaceAll("@", "＠").replaceAll("[", "［").replaceAll("]", "］").trim()).slice(0, 80).join("");
}

export function formatWorkbenchReference(id: string, label: string): string {
  if (!handle.test(id) && !browserHandle.test(id)) throw new Error("Invalid workbench reference");
  const call = browserHandle.test(id) ? 'browser_snapshot(tabId="' + id + '")'
    : 'workbench_context_read(id="' + id + '")';
  return '[工作台引用 · ' + JSON.stringify(workbenchLabel(label)) + ' ' + call + ']';
}

function parseReference(line: string) {
  const match = /^\[工作台引用 · (".{0,160}") (?:workbench_context_read\(id|browser_snapshot\(tabId)="([wb]ref_[a-f0-9-]{36})"\)\]$/u.exec(line.trim());
  if (!match) return;
  try {
    if (formatWorkbenchReference(match[2], JSON.parse(match[1])) === line.trim()) return match[2];
  } catch { /* A look-alike is ordinary user text. */ }
}

export function workbenchReferenceIds(text: string): string[] {
  if (!text.includes("wref_")) return [];
  const ids = new Set<string>();
  for (const line of text.split("\n")) {
    const id = parseReference(line);
    if (id?.startsWith("wref_")) ids.add(id);
  }
  return [...ids];
}

// Keep explicit, user-authored quotes and ordinary browser mentions intact.
export function withoutWorkbenchReference(text: string): string {
  if (!text.includes("[工作台引用 · ")) return text;
  return text.split("\n").filter(line => !parseReference(line)).join("\n").trimEnd();
}
