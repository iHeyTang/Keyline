export interface ReferenceSource {
  appId: string;
  appName: string;
  windowTitle?: string | null;
  pageUrl?: string | null;
  documentPath?: string | null;
}

export interface DesktopSnapshot {
  source: ReferenceSource;
  selectedText?: string | null;
  selectedPaths?: string[];
  needsAccessibility?: boolean;
}

export type ReferenceChoice =
  | { kind: "selection" | "link"; value: string }
  | { kind: "file"; value: string };

export type DesktopFile = File & { selectedText?: string };

export function referenceChoices(snapshot: DesktopSnapshot): ReferenceChoice[] {
  const choices: ReferenceChoice[] = [];
  if (snapshot.selectedText?.trim()) choices.push({ kind: "selection", value: snapshot.selectedText });
  const { pageUrl, documentPath } = snapshot.source;
  if (pageUrl) {
    try {
      const url = new URL(pageUrl);
      if (/^https?:$/.test(url.protocol) && url.host && !url.username && !url.password) {
        choices.push({ kind: "link", value: pageUrl });
      }
    } catch { /* A title or incomplete URL is never treated as page content. */ }
  }
  const paths = new Set(snapshot.selectedPaths);
  if (documentPath && snapshot.source.appId !== "com.apple.finder") paths.add(documentPath);
  for (const value of paths) {
    if (value && !/[\\/]$/.test(value)) choices.push({ kind: "file", value });
  }
  return choices;
}

export function initialReferencePaths(
  choices: readonly ReferenceChoice[], remaining: number, previous?: ReadonlySet<string>,
) {
  const files = choices.filter(item => item.kind === "file" && (!previous || previous.has(item.value)));
  // Revalidation never checks a newly discovered or previously excluded file.
  return new Set(files.length <= remaining ? files.map(item => item.value) : []);
}

export function quoteReference(
  choice: ReferenceChoice,
  label: string,
  source: ReferenceSource,
): DesktopFile {
  if (choice.kind === "file") throw new TypeError("Files require a native grant");
  const app = source.appName.replace(/[\\/:*?"<>|\p{Cc}]/gu, "").trim().slice(0, 48);
  const name = (app ? label + " · " + app : label) + ".txt";
  // Preserve the selected content exactly; an app name, path, document title
  // or URL is not part of the quoted text.
  return Object.assign(new File([choice.value], name, { type: "text/plain" }), { selectedText: choice.value });
}

export function referenceStillCurrent(
  previous: DesktopSnapshot, fresh: DesktopSnapshot | null, chosen: readonly ReferenceChoice[],
): boolean {
  if (!fresh || fresh.source.appId !== previous.source.appId || !chosen.length) return false;
  const valid = referenceChoices(fresh);
  return chosen.every(item => valid.some(next => item.kind === next.kind && item.value === next.value));
}
