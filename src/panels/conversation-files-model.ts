import type { MatterDocument } from "../../packages/agent/protocol.ts";
import { canSniffAsPlainText, detectArtifactPreviewKind, fileExtension } from "./artifact-preview-model.ts";

export type SharedFileOrigin = "user" | "agent";
export type FileFilterTab = "all" | "agent" | "user" | "local";

export const FILES_SPLIT_MIN_WIDTH = 640;
export const FILES_EXPLORER_DEFAULT_WIDTH = 268;
export const FILES_EXPLORER_MIN_WIDTH = 184;
export const FILES_EXPLORER_MAX_WIDTH = 440;
export const FILES_EDITOR_MIN_PANE_WIDTH = 280;
export const MAX_INLINE_EDIT_BYTES = 2 * 1024 * 1024;

export function resolveDocumentOrigin(doc: Pick<MatterDocument, "authorType">): SharedFileOrigin {
  return doc.authorType === "user" ? "user" : "agent";
}

export function filterSharedEntriesByOrigin<T extends { origin: SharedFileOrigin }>(
  entries: readonly T[],
  filter: FileFilterTab,
): T[] {
  if (filter === "all" || filter === "local") return [...entries];
  return entries.filter((entry) => entry.origin === filter);
}

/**
 * When opening a specific document or artifact from the chat stream, preserve the current
 * filter if it already includes the item's origin; otherwise fall back to "all" so the
 * revealed item is visible in the list.
 */
export function resolveFilterForRevealedOrigin(
  current: FileFilterTab,
  revealedOrigin: SharedFileOrigin,
): FileFilterTab {
  return current === "all" || current === revealedOrigin ? current : "all";
}

/**
 * When creating a new user-authored document, keep "user" if active, otherwise switch to "all".
 */
export function resolveFilterForDocCreate(current: FileFilterTab): FileFilterTab {
  return current === "user" ? "user" : "all";
}

/**
 * Extracts the currently open shared document or artifact ID from a persisted
 * files sidebar tab state so inline cards stay highlighted after session switches.
 */
export function resolveActiveSidebarSharedSelection(
  filesState: {
    fileFilter: FileFilterTab;
    inlineSharedOpen: boolean;
    selectedSharedKey: string | null;
  } | null | undefined,
  isSplitView: boolean,
): { docId: string | null; artifactId: string | null } {
  if (!filesState || filesState.fileFilter === "local") {
    return { docId: null, artifactId: null };
  }
  if (!isSplitView && !filesState.inlineSharedOpen) {
    return { docId: null, artifactId: null };
  }
  const key = filesState.selectedSharedKey;
  if (key?.startsWith("doc:")) return { docId: key.slice(4), artifactId: null };
  if (key?.startsWith("art:")) return { docId: null, artifactId: key.slice(4) };
  return { docId: null, artifactId: null };
}

/**
 * Determines whether the Files sidebar should render its master-detail split view.
 * Splits automatically whenever fullscreen OR when the measured pane width is wide enough
 * for both a directory tree and an editor/preview canvas.
 */
export function shouldUseFilesSplitView(fullscreen: boolean, containerWidth: number): boolean {
  if (fullscreen) return true;
  return Number.isFinite(containerWidth) && containerWidth >= FILES_SPLIT_MIN_WIDTH;
}

export function clampExplorerTreeWidth(desired: number, containerWidth: number): number {
  const safeDesired = Number.isFinite(desired) ? desired : FILES_EXPLORER_DEFAULT_WIDTH;
  const maxForContainer = Number.isFinite(containerWidth) && containerWidth > 0
    ? Math.max(FILES_EXPLORER_MIN_WIDTH, containerWidth - FILES_EDITOR_MIN_PANE_WIDTH)
    : FILES_EXPLORER_MAX_WIDTH;
  const ceiling = Math.min(FILES_EXPLORER_MAX_WIDTH, maxForContainer);
  return Math.round(Math.max(FILES_EXPLORER_MIN_WIDTH, Math.min(ceiling, safeDesired)));
}

export interface LocalPathBreadcrumbSegment {
  name: string;
  path: string;
  isHome?: boolean;
  isFsRoot?: boolean;
}

function normalizePathSlashes(raw: string): string {
  const replaced = raw.replaceAll("\\", "/");
  if (!replaced) return "";
  const stripped = replaced.replace(/\/+$/, "");
  return stripped || "/";
}

/**
 * Builds clickable filesystem breadcrumb segments from an arbitrary absolute path
 * (POSIX `/Users/...` or Windows `C:\Users\...`), collapsing the home directory prefix into `~`
 * while preserving real absolute paths on every segment for free parent navigation.
 */
export function buildPathBreadcrumbs(
  rawFullPath: string,
  rawHomeDir?: string,
): LocalPathBreadcrumbSegment[] {
  const fullPath = rawFullPath.trim();
  if (!fullPath) return [];

  const isWin = /^[a-zA-Z]:[\\/]/.test(fullPath);
  const sep = isWin ? "\\" : "/";
  const normFull = isWin ? normalizePathSlashes(fullPath) : (fullPath === "/" ? "/" : normalizePathSlashes(fullPath));
  const normHome = rawHomeDir?.trim() ? normalizePathSlashes(rawHomeDir.trim()) : "";

  const matchesHome = Boolean(
    normHome
    && (isWin
      ? (normFull.toLowerCase() === normHome.toLowerCase()
        || normFull.toLowerCase().startsWith(`${normHome.toLowerCase()}/`))
      : (normFull === normHome || normFull.startsWith(`${normHome}/`))),
  );

  if (matchesHome) {
    const homeActual = rawHomeDir!.trim().replace(/[\\/]+$/, "");
    const tail = normFull.slice(normHome.length).replace(/^\/+/, "");
    const segments: LocalPathBreadcrumbSegment[] = [
      { name: "~", path: homeActual, isHome: true },
    ];
    if (!tail) return segments;
    let acc = homeActual;
    for (const part of tail.split("/").filter(Boolean)) {
      acc = `${acc}${sep}${part}`;
      segments.push({ name: part, path: acc });
    }
    return segments;
  }

  if (isWin) {
    const drive = `${normFull.slice(0, 2)}\\`;
    const rest = normFull.slice(2).replace(/^\/+/, "");
    const segments: LocalPathBreadcrumbSegment[] = [
      { name: drive, path: drive, isFsRoot: true },
    ];
    if (!rest) return segments;
    let acc = normFull.slice(0, 2);
    for (const part of rest.split("/").filter(Boolean)) {
      acc = `${acc}\\${part}`;
      segments.push({ name: part, path: acc });
    }
    return segments;
  }

  if (normFull === "/") {
    return [{ name: "/", path: "/", isFsRoot: true }];
  }

  const parts = normFull.replace(/^\/+/, "").split("/").filter(Boolean);
  const segments: LocalPathBreadcrumbSegment[] = [
    { name: "/", path: "/", isFsRoot: true },
  ];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    segments.push({ name: part, path: acc });
  }
  return segments;
}

export function isSameOrDescendantPath(candidatePath: string, rootPath: string): boolean {
  const a = normalizePathSlashes(candidatePath.trim());
  const b = normalizePathSlashes(rootPath.trim());
  if (!a || !b) return false;
  const isWin = /^[a-zA-Z]:/.test(a) || /^[a-zA-Z]:/.test(b);
  const lhs = isWin ? a.toLowerCase() : a;
  const rhs = isWin ? b.toLowerCase() : b;
  if (lhs === rhs) return true;
  if (rhs === "/") return lhs.startsWith("/");
  return lhs.startsWith(`${rhs}/`);
}

export function isSamePath(aRaw: string | null | undefined, bRaw: string | null | undefined): boolean {
  const a = normalizePathSlashes((aRaw ?? "").trim());
  const b = normalizePathSlashes((bRaw ?? "").trim());
  if (!a || !b) return false;
  const isWin = /^[a-zA-Z]:/.test(a) || /^[a-zA-Z]:/.test(b);
  return isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function joinLocalPath(dirPath: string, relativePath: string): string {
  const trimmedDir = dirPath.trim();
  const trimmedRel = relativePath.trim().replace(/^[/\\]+/, "");
  if (!trimmedRel) return trimmedDir;
  const isWin = /^[a-zA-Z]:/.test(trimmedDir);
  const sep = isWin ? "\\" : "/";
  const cleanDir = trimmedDir === "/" || /^[a-zA-Z]:\\$/.test(trimmedDir)
    ? trimmedDir
    : trimmedDir.replace(/[/\\]+$/, "");
  const cleanRel = isWin ? trimmedRel.replaceAll("/", "\\") : trimmedRel.replaceAll("\\", "/");
  return cleanDir.endsWith(sep) ? `${cleanDir}${cleanRel}` : `${cleanDir}${sep}${cleanRel}`;
}

export function updateRecentFolders(
  recent: readonly string[],
  nextPath: string,
  max = 8,
): string[] {
  const trimmed = nextPath.trim();
  if (!trimmed) return [...recent];
  const filtered = recent.filter((item) => !isSamePath(item, trimmed));
  return [trimmed, ...filtered].slice(0, max);
}

export interface EditorLanguageMeta {
  id: string;
  label: string;
  isJson?: boolean;
  isMarkdown?: boolean;
  isHtml?: boolean;
  isCsv?: boolean;
  isSvg?: boolean;
  isVisual?: "mermaid" | "vega-lite";
}

const LANGUAGE_BY_EXT: Record<string, { id: string; label: string; isJson?: boolean }> = {
  ts: { id: "typescript", label: "TypeScript" },
  mts: { id: "typescript", label: "TypeScript" },
  cts: { id: "typescript", label: "TypeScript" },
  tsx: { id: "tsx", label: "TSX" },
  js: { id: "javascript", label: "JavaScript" },
  mjs: { id: "javascript", label: "JavaScript" },
  cjs: { id: "javascript", label: "JavaScript" },
  jsx: { id: "jsx", label: "JSX" },
  json: { id: "json", label: "JSON", isJson: true },
  jsonc: { id: "json", label: "JSONC" },
  json5: { id: "json", label: "JSON5" },
  jsonl: { id: "json", label: "JSONL" },
  ndjson: { id: "json", label: "NDJSON" },
  geojson: { id: "json", label: "GeoJSON", isJson: true },
  webmanifest: { id: "json", label: "Manifest", isJson: true },
  "code-workspace": { id: "json", label: "Workspace JSON", isJson: true },
  py: { id: "python", label: "Python" },
  pyi: { id: "python", label: "Python" },
  rs: { id: "rust", label: "Rust" },
  go: { id: "go", label: "Go" },
  java: { id: "java", label: "Java" },
  kt: { id: "kotlin", label: "Kotlin" },
  kts: { id: "kotlin", label: "Kotlin" },
  swift: { id: "swift", label: "Swift" },
  c: { id: "cpp", label: "C" },
  h: { id: "cpp", label: "C/C++ Header" },
  cc: { id: "cpp", label: "C++" },
  cpp: { id: "cpp", label: "C++" },
  cxx: { id: "cpp", label: "C++" },
  hpp: { id: "cpp", label: "C++ Header" },
  m: { id: "cpp", label: "Objective-C" },
  mm: { id: "cpp", label: "Objective-C++" },
  cs: { id: "csharp", label: "C#" },
  rb: { id: "ruby", label: "Ruby" },
  php: { id: "php", label: "PHP" },
  sh: { id: "bash", label: "Shell" },
  bash: { id: "bash", label: "Bash" },
  zsh: { id: "bash", label: "Zsh" },
  fish: { id: "bash", label: "Fish" },
  ps1: { id: "bash", label: "PowerShell" },
  sql: { id: "sql", label: "SQL" },
  css: { id: "css", label: "CSS" },
  scss: { id: "css", label: "SCSS" },
  sass: { id: "css", label: "Sass" },
  less: { id: "css", label: "Less" },
  html: { id: "xml", label: "HTML" },
  htm: { id: "xml", label: "HTML" },
  xml: { id: "xml", label: "XML" },
  svg: { id: "xml", label: "SVG" },
  plist: { id: "xml", label: "Plist" },
  vue: { id: "xml", label: "Vue" },
  svelte: { id: "xml", label: "Svelte" },
  astro: { id: "xml", label: "Astro" },
  yaml: { id: "yaml", label: "YAML" },
  yml: { id: "yaml", label: "YAML" },
  toml: { id: "toml", label: "TOML" },
  ini: { id: "toml", label: "INI" },
  cfg: { id: "toml", label: "Config" },
  conf: { id: "toml", label: "Config" },
  env: { id: "toml", label: "Env" },
  properties: { id: "toml", label: "Properties" },
  diff: { id: "diff", label: "Diff" },
  patch: { id: "diff", label: "Patch" },
  graphql: { id: "graphql", label: "GraphQL" },
  gql: { id: "graphql", label: "GraphQL" },
  md: { id: "markdown", label: "Markdown" },
  markdown: { id: "markdown", label: "Markdown" },
  mdx: { id: "markdown", label: "MDX" },
  csv: { id: "text", label: "CSV" },
  tsv: { id: "text", label: "TSV" },
  txt: { id: "text", label: "Plain Text" },
  log: { id: "text", label: "Log" },
};

export function detectEditorLanguage(fileName: string): EditorLanguageMeta {
  const lower = fileName.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (/(?:\.vl|\.vega-lite|\.vegalite)\.json$/i.test(base)) {
    return { id: "json", label: "Vega-Lite JSON", isJson: true, isVisual: "vega-lite" };
  }
  if (/\.(?:mmd|mermaid)$/i.test(base)) {
    return { id: "text", label: "Mermaid", isVisual: "mermaid" };
  }
  if (base.endsWith(".code-workspace")) {
    return { id: "json", label: "Workspace JSON", isJson: true };
  }
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return { id: "bash", label: "Dockerfile" };
  }
  if (base === "makefile" || base === "gnumakefile") {
    return { id: "bash", label: "Makefile" };
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return { id: "toml", label: "Env" };
  }
  const ext = fileExtension(base);
  const mapped = LANGUAGE_BY_EXT[ext];
  if (mapped) {
    return {
      ...mapped,
      isMarkdown: ext === "md" || ext === "markdown" || ext === "mdx",
      isHtml: ext === "html" || ext === "htm",
      isCsv: ext === "csv" || ext === "tsv",
      isSvg: ext === "svg",
    };
  }
  return { id: "text", label: ext ? ext.toUpperCase() : "Plain Text" };
}

export function canEditFileInWorkspaceEditor(file: {
  name: string;
  mimeType: string;
  size: number;
}): boolean {
  if (file.size > MAX_INLINE_EDIT_BYTES) return false;
  const ext = fileExtension(file.name);
  if (ext === "svg") return true;
  const kind = detectArtifactPreviewKind(file);
  if (
    kind === "code"
    || kind === "text"
    || kind === "markdown"
    || kind === "html"
    || kind === "csv"
    || kind === "mermaid"
    || kind === "vega-lite"
  ) {
    return true;
  }
  if (kind === "unsupported") {
    return canSniffAsPlainText(file.name);
  }
  return false;
}

export function computeLineAndCol(text: string, rawOffset: number): { line: number; col: number } {
  const offset = Math.max(0, Math.min(text.length, rawOffset));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, col: offset - lastNewline };
}

export interface TextSearchMatch {
  start: number;
  end: number;
}

export function findTextMatches(
  text: string,
  query: string,
  caseSensitive = false,
  maxMatches = 2000,
): TextSearchMatch[] {
  if (!query) return [];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: TextSearchMatch[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length && matches.length < maxMatches) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    matches.push({ start: idx, end: idx + needle.length });
    from = idx + Math.max(1, needle.length);
  }
  return matches;
}

export function indentLinesInText(
  text: string,
  selStart: number,
  selEnd: number,
  outdent: boolean,
  tabWidth = 2,
): { text: string; selectionStart: number; selectionEnd: number } {
  const indent = " ".repeat(tabWidth);
  if (!outdent && selStart === selEnd) {
    return {
      text: `${text.slice(0, selStart)}${indent}${text.slice(selEnd)}`,
      selectionStart: selStart + indent.length,
      selectionEnd: selStart + indent.length,
    };
  }
  const lineStart = text.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
  const endAnchor = selEnd > selStart && text.charCodeAt(selEnd - 1) === 10 ? selEnd - 1 : selEnd;
  const nextNewline = text.indexOf("\n", endAnchor);
  const blockEnd = nextNewline === -1 ? text.length : nextNewline;
  const block = text.slice(lineStart, blockEnd);
  const lines = block.split("\n");

  let firstLineDelta = 0;
  let totalDelta = 0;
  const updatedLines = lines.map((line, idx) => {
    if (!outdent) {
      if (idx === 0) firstLineDelta = indent.length;
      totalDelta += indent.length;
      return `${indent}${line}`;
    }
    let removed = 0;
    if (line.startsWith("\t")) {
      removed = 1;
    } else {
      while (removed < tabWidth && line.charCodeAt(removed) === 32) {
        removed += 1;
      }
    }
    if (idx === 0) firstLineDelta = -removed;
    totalDelta -= removed;
    return line.slice(removed);
  });

  const nextText = `${text.slice(0, lineStart)}${updatedLines.join("\n")}${text.slice(blockEnd)}`;
  const nextStart = Math.max(lineStart, selStart + firstLineDelta);
  const nextEnd = Math.max(nextStart, selEnd + totalDelta);
  return { text: nextText, selectionStart: nextStart, selectionEnd: nextEnd };
}

export function computeEnterAutoIndent(
  text: string,
  selStart: number,
  selEnd: number,
  tabWidth = 2,
): { text: string; selectionStart: number; selectionEnd: number } {
  const lineStart = text.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
  const lineBeforeCaret = text.slice(lineStart, selStart);
  const leadingMatch = lineBeforeCaret.match(/^[ \t]*/);
  const baseIndent = leadingMatch ? leadingMatch[0] : "";
  const trimmedBefore = lineBeforeCaret.trimEnd();
  const opensBlock = trimmedBefore.endsWith("{") || trimmedBefore.endsWith("[") || trimmedBefore.endsWith(":");
  const extra = opensBlock ? " ".repeat(tabWidth) : "";
  const inserted = `\n${baseIndent}${extra}`;
  const nextText = `${text.slice(0, selStart)}${inserted}${text.slice(selEnd)}`;
  const caret = selStart + inserted.length;
  return { text: nextText, selectionStart: caret, selectionEnd: caret };
}
