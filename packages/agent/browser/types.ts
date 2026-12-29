export interface BrowserPageElement {
  ref: string;
  tag: string;
  role?: string;
  label: string;
  type?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
}

export const SNAPSHOT_MODES = ["overview", "text", "controls", "links", "table"] as const;

export interface BrowserSnapshotOptions {
  mode?: typeof SNAPSHOT_MODES[number];
  selector?: string;
  offset?: number;
  maxTextChars?: number;
  maxElements?: number;
}

export interface BrowserPageSnapshot {
  url: string;
  title: string;
  textExcerpt: string;
  elements: BrowserPageElement[];
  rows?: string[][];
  truncatedCells?: boolean;
  nextOffset?: number;
  nextElementOffset?: number;
  error?: string;
  target?: {
    tagName: string;
    cssSelector: string;
    label: string;
    rect: BrowserPickedElement["rect"];
    resourceUrl?: string;
  };
}

export interface BrowserClickTarget {
  verifyText?: string;
  ref?: string;
  selector?: string;
}

export interface BrowserReadNavigationTarget extends BrowserClickTarget {
  query?: { text: string; append: boolean };
}

export interface BrowserReadNavigation {
  kind?: "link" | "query";
  sourceUrl: string;
  url: string;
  label: string;
}

export interface BrowserFormTargetProbe extends BrowserClickTarget {
  kind: "field" | "submit" | "implicit_submit";
}

export interface BrowserFormTarget {
  kind: "field" | "submit";
  documentId: string;
  sourceUrl: string;
  sourceTitle: string;
  formId: string;
  formVersion: string;
  formEditVersion: number;
  controlId: string;
  controlVersion: string;
  editVersion: number;
  actionUrl: string;
  method: "get" | "post";
  label: string;
}

export interface BrowserFormDraftInput {
  submit: BrowserFormTarget;
  fields: Array<{ target: BrowserFormTarget; text: string; clear?: boolean }>;
}

export interface BrowserClickResult {
  ok: boolean;
  url: string;
  title: string;
  clickedLabel?: string;
  verification?: { textFound: boolean | null };
  error?: string;
}

export interface BrowserTypeTarget extends BrowserClickTarget {
  text: string;
  clear?: boolean;
  submit?: boolean;
}

export interface BrowserTypeResult {
  valueMatched?: boolean;
  verification?: { textFound: boolean | null };
  ok: boolean;
  url: string;
  title: string;
  error?: string;
}

export interface BrowserUploadFilePayload {
  name: string;
  mimeType: string;
  base64: string;
  lastModified: number;
}

export interface BrowserUploadTargetProbe {
  url: string;
  title: string;
  targetLabel?: string;
  formActionUrl?: string;
  formActionOrigin?: string;
  invalidFormAction?: boolean;
  formActionError?: string;
  multiple?: boolean;
}

export interface BrowserUploadFilesTarget extends BrowserClickTarget {
  files: BrowserUploadFilePayload[];
  expectedUrl: string;
  expectedOrigin: string;
  expectedFormActionOrigin?: string;
}

export interface BrowserUploadFilesResult {
  ok: boolean;
  url: string;
  title: string;
  targetLabel?: string;
  fileCount?: number;
  fileNames?: string[];
  destinationMismatch?: boolean;
  verification?: { textFound: boolean | null };
  error?: string;
}

export type BrowserScrollDirection = "down" | "up" | "top" | "bottom";

export interface BrowserScrollResult {
  scrollY: number;
  scrollHeight: number;
}

export interface BrowserScreenshotResult {
  base64: string;
  mimeType: "image/png";
  width?: number;
  height?: number;
}

export type BrowserNavigateAction = "url" | "back" | "forward" | "reload" | "stop";

export interface BrowserPageLocation {
  url: string;
  title: string;
}

export interface BrowserTabRevealPayload {
  tabId: string;
  scopeKey?: string;
  taskId?: string;
  rootTaskId?: string;
  agentId?: string;
  channelId?: string;
  reason?: string;
}

export type BrowserNativeEvent =
  | {
      type: "meta";
      documentLost?: boolean;
      documentGeneration?: number;
      tabId: string;
      url?: string;
      title?: string;
      isLoading?: boolean;
      progress?: number;
      canGoBack?: boolean;
      canGoForward?: boolean;
    }
  | {
      type: "new_tab";
      parentTabId: string;
      url: string;
      tabId?: string;
      nativeCreated?: boolean;
    }
  | {
      type: "tab_closed";
      tabId: string;
      parentTabId?: string;
    }
  | {
      type: "user_interact" | "user_edit";
      tabId: string;
    };

export interface BrowserDiagnosticEntry {
  kind: "console_error" | "console_warn" | "page_error" | "network_error";
  message: string;
  at: number;
  url?: string;
  status?: number;
  method?: string;
}

export interface BrowserDiagnosticsResult {
  url: string;
  title: string;
  hookInstalled: boolean;
  entries: BrowserDiagnosticEntry[];
  errorCount: number;
  warnCount: number;
}

export interface BrowserPageContextResult {
  url: string;
  title: string;
  selection: string;
  headings: string[];
  mainText: string;
  errorCount: number;
}

export interface BrowserPickedElement {
  url: string;
  pageTitle: string;
  cssSelector: string;
  tagName: string;
  id?: string;
  className?: string;
  textPreview: string;
  outerHtmlSnippet: string;
  computedStyles: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
}

export interface BrowserElementPickerPollResult {
  active: boolean;
  cancelled?: boolean;
  picked?: BrowserPickedElement;
}

export interface BrowserHostTab extends BrowserPageLocation {
  tabId: string;
  profileId?: string;
  isLoading?: boolean;
  progress?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
}

export interface EmbeddedBrowserDriver {
  createTab(tabId: string, url: string, opts?: { waitForSettle?: boolean; profileId?: string; preview?: boolean }): Promise<BrowserPageLocation>;
  navigate(
    tabId: string,
    action: BrowserNavigateAction,
    url?: string,
    opts?: { waitForSettle?: boolean },
  ): Promise<BrowserPageLocation>;
  snapshot(tabId: string, opts?: BrowserSnapshotOptions): Promise<BrowserPageSnapshot>;
  readNavigation?(tabId: string, target: BrowserReadNavigationTarget): Promise<BrowserReadNavigation | null>;
  probeFormTarget?(tabId: string, target: BrowserFormTargetProbe): Promise<BrowserFormTarget | null>;
  applyFormDraft?(tabId: string, draft: BrowserFormDraftInput): Promise<BrowserClickResult>;
  click(tabId: string, target: BrowserClickTarget): Promise<BrowserClickResult>;
  type(tabId: string, target: BrowserTypeTarget): Promise<BrowserTypeResult>;
  probeUploadTarget?(tabId: string, target: BrowserClickTarget): Promise<BrowserUploadTargetProbe | null>;
  uploadFiles?(tabId: string, target: BrowserUploadFilesTarget): Promise<BrowserUploadFilesResult>;
  scroll(tabId: string, direction: BrowserScrollDirection, amountPx?: number): Promise<BrowserScrollResult>;
  screenshot(tabId: string): Promise<BrowserScreenshotResult>;
  verifyText?(tabId: string, text: string): Promise<boolean | null>;
  readLocation?(tabId: string): Promise<BrowserPageLocation>;
  /** Only an explicit empty selection permits a page reference. Null means blocked. */
  readSelection?(tabId: string): Promise<{ url: string; selection: string | null }>;
  readReference?(tabId: string, selector?: string, maxElements?: number, opts?: BrowserSnapshotOptions): Promise<BrowserPageSnapshot>;
  hasPreviewInteraction?(tabId: string): Promise<boolean>;
  installDiagnosticsHook?(tabId: string): Promise<void>;
  readDiagnostics?(tabId: string, opts?: { includeWarnings?: boolean; limit?: number }): Promise<BrowserDiagnosticsResult>;
  extractPageContext?(tabId: string, opts?: { maxTextChars?: number }): Promise<BrowserPageContextResult>;
  startElementPicker?(tabId: string): Promise<{ ok: boolean }>;
  pollElementPicker?(tabId: string): Promise<BrowserElementPickerPollResult>;
  stopElementPicker?(tabId: string): Promise<{ ok: boolean }>;
  closeTab(tabId: string): Promise<void>;
  closeAllTabs(): Promise<void>;
  listHostTabs?(): Promise<BrowserHostTab[]>;
  revealTab(payload: BrowserTabRevealPayload): Promise<void>;
}

const LOCAL_HOST_PORT_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;

export function assertSafeHttpUrl(rawUrl: string, allowAboutBlank = false): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    if (allowAboutBlank) return "about:blank";
    throw new Error("请输入有效的网页地址（以 http:// 或 https:// 开头）。");
  }
  if (allowAboutBlank && trimmed === "about:blank") {
    return trimmed;
  }
  const normalized = LOCAL_HOST_PORT_RE.test(trimmed)
    ? `http://${trimmed}`
    : /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`无效的网页地址：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`出于安全限制，Keyline 内置浏览器仅支持 http:// 与 https:// 协议（收到 ${parsed.protocol}）。`);
  }
  return parsed.toString();
}

export function normalizeUserAddressInput(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed === "about:blank") return "about:blank";
  if (LOCAL_HOST_PORT_RE.test(trimmed)) {
    return assertSafeHttpUrl(`http://${trimmed}`, false);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return assertSafeHttpUrl(trimmed, true);
  }
  // Treat obvious hostnames / IP addresses as URLs, otherwise Bing search.
  const looksLikeHost = !/\s/.test(trimmed)
    && (
      /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/.test(trimmed)
      || /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?(?:\/|$)/.test(trimmed)
    );
  if (looksLikeHost) {
    const scheme = /^\d{1,3}(?:\.\d{1,3}){3}/.test(trimmed) ? "http" : "https";
    return assertSafeHttpUrl(`${scheme}://${trimmed}`, false);
  }
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}
