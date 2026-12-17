export const KEYLINE_CHANNEL: "keyline-extension-v1";

export type ExtensionSurface = "body";
export type Appearance = "light" | "dark";
export type Locale = "zh-CN" | "en-US";
export type JsonValue = null | boolean | number | string
  | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type CommandArguments = Readonly<Record<string, string | number | boolean | Blob>>;

export interface CommandResult<Output extends JsonValue = JsonValue> {
  readonly output: Output;
  readonly artifacts?: readonly ({ name: string; mimeType: string } & ({ text: string } | { data: Blob }))[];
}

export type CommandHandler<Args extends CommandArguments = CommandArguments> = (args: Args) => CommandResult;

export interface ContextElement {
  readonly kind: string;
  readonly role: string;
  readonly name: string | null;
  readonly url: string | null;
}

export type ContextField = "application" | "location" | "window" | "windowElements" | "target" | "page"
  | "selectedText" | "selectedImage" | "selectedFiles" | "pointerColor";

export interface DesktopContext {
  /** sRGB #RRGGBB at the original gesture point; absent when sampling is unavailable. */
  readonly pointerColor?: string;
  readonly missingPermissions?: readonly ContextField[];
  readonly selectedFiles?: readonly { readonly id: string; readonly name: string; readonly type?: string }[];
  readonly appName: string;
  readonly appId: string;
  readonly region: string;
  readonly role: string;
  readonly selectedText?: string | null;
  readonly selectedImage?: File;
  readonly window?: {
    readonly id: string | null;
    readonly title: string | null;
    readonly elements: readonly ContextElement[];
  } | null;
  readonly target?: ContextElement | null;
  readonly page?: { readonly title: string | null; readonly url: string | null } | null;
}

export interface SearchContext {
  readonly query: string;
  readonly image?: File;
}

export interface LocalPath {
  path: string;
  name: string;
  isDirectory: boolean;
  openedAt?: number | null;
}

export type PathMode = "open" | "reveal" | "terminal" | "editor";

export type ToolLayout = "comparison" | "result";

export type MatchRequest =
  | { readonly kind: "search"; readonly input: SearchContext }
  | { readonly kind: "context"; readonly input: DesktopContext };

export interface MatchCommand {
  /** Optional #RRGGBB swatch in the context menu. */
  swatch?: string;
  id: string;
  title: string;
  detail?: string;
  enterLabel?: string;
  action: { kind: "copy"; text: string; record?: JsonValue }
    | { kind: "requestContextAccess"; input: "pointerColor" }
    | { kind: "path"; path: string; mode?: PathMode }
    | { kind: "open"; layout?: ToolLayout; state?: JsonValue };
}

export interface MatcherHost {
  readonly primaryLanguage: string;
  readonly records: { list(): Promise<readonly StoredRecord[]> };
  readonly localFiles: {
    search(query: string): Promise<readonly LocalPath[]>;
    listFolders(): Promise<readonly LocalPath[]>;
  };
}

export type ExtensionMatcher = (request: MatchRequest, host: MatcherHost) =>
  readonly MatchCommand[] | Promise<readonly MatchCommand[]>;

export interface LaunchData {
  readonly input?: string;
  readonly layout: "comparison" | "result";
  readonly context?: DesktopContext;
  readonly searchContext?: SearchContext;
  readonly primaryLanguage?: string;
  readonly locale?: Locale | string;
  readonly state?: JsonValue;
  readonly appearance: Appearance;
}

export interface Launch extends LaunchData {
  /** The extension body as identified by Keyline. */
  readonly surface: ExtensionSurface;
}

export interface StoredRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly metadata: unknown;
}

export interface ClipboardWriteOptions {
  capture?: boolean;
}

export interface HostsStatus {
  readonly authorization: "unregistered" | "requiresApproval" | "enabled" | "unavailable";
  readonly content: string;
  readonly canRestore: boolean;
  readonly writerError?: string;
}

export interface MoleStatus {
  readonly installed: boolean;
  readonly path?: string;
  readonly version?: string;
  readonly canSlim?: boolean;
}

export type MoleInspection = { view: "analyze"; path?: string } | { view: "monitor" | "history"; path?: never };
export type MoleTool = MoleInspection["view"] | "uninstall" | "purge" | "installer" | "optimize" | "slim"
  | "cleanWhitelist" | "optimizeWhitelist" | "purgePaths" | "touchId" | "completion" | "update" | "remove";

export type MoleProgress = (line: string) => void;

export type MoleTaskPreview =
  | { task: "uninstall" | "installer"; target: string }
  | { task: "purge" | "optimize"; target?: never };

export interface MoleTaskRow {
  readonly name: string;
  readonly path: string;
  readonly iconDataUrl?: string | null;
  readonly size?: string;
  readonly bytes?: number;
  readonly source?: string;
}

export interface MolePreview {
  readonly token: string;
  readonly output: string;
  readonly details?: string;
  readonly uninstall?: {
    readonly entries: readonly { readonly path: string; readonly kind: "app" | "related" | "reviewOnly" }[];
    readonly totalBytes?: number | null;
    readonly homebrew: boolean;
  };
}

export type MoleMonitorUpdate =
  | { readonly kind: "sample"; readonly data: Record<string, unknown> }
  | { readonly kind: "failed"; readonly error: string };

export type MoleCleanupState =
  | { readonly state: "idle" }
  | { readonly state: "scanning" | "cleaning"; readonly elapsedSeconds: number }
  | { readonly state: "preview"; readonly preview: Omit<MolePreview, "token"> & { readonly token?: string } }
  | { readonly state: "result"; readonly result: { readonly code: number; readonly output: string } }
  | { readonly state: "failed"; readonly error: string };

export type UtilityInstallResult = { readonly started: true } | { readonly cancelled: true };

export type UtilityCommandResult = { readonly code: number; readonly output: string } | { readonly cancelled: true };

export type HomebrewInstallationId = "apple-silicon" | "intel";

export interface HomebrewInstallation {
  readonly id: HomebrewInstallationId;
  readonly path: string;
  readonly version: string;
}

export interface HomebrewStatus {
  readonly installed: boolean;
  readonly path?: string;
  readonly version?: string;
  readonly installations: readonly HomebrewInstallation[];
  readonly preferredId?: HomebrewInstallationId;
}

export interface HomebrewInventory {
  readonly installed: string;
  readonly outdated: string;
  readonly outdatedError?: string;
}

export interface HomebrewPackageChange {
  readonly installationId: HomebrewInstallationId;
  readonly operation: "install" | "upgrade" | "uninstall";
  readonly kind: "formula" | "cask";
  readonly name: string;
}

export interface KeylineClient {
  ready(): Promise<Launch>;
  getLocale(): Locale;
  onLocaleChange(listener: (locale: Locale) => void): () => void;
  readonly commands: {
    run<Output extends JsonValue = JsonValue>(commandId: string, args?: CommandArguments): Promise<CommandResult<Output>>;
  };
  readonly clipboard: {
    writeText(text: string, options?: ClipboardWriteOptions): Promise<void>;
    writeImage(image: Blob, options?: ClipboardWriteOptions): Promise<void>;
    captureStatus(): Promise<boolean>;
    setCaptureEnabled(enabled: boolean): Promise<void>;
  };
  readonly ai: {
    generateText(input: { system: string; prompt: string; configurationKey?: string }): Promise<string>;
    getConfigurationKey(): Promise<string>;
  };
  readonly localFiles: {
    chooseFolder(): Promise<LocalPath | null>;
    listFolders(): Promise<LocalPath[]>;
    removeFolder(path: string): Promise<void>;
    search(query: string): Promise<LocalPath[]>;
    open(path: string, mode?: PathMode): Promise<void>;
  };
  readonly screen: { pickColor(): Promise<string | null> };
  readonly files: { save(name: string, data: Blob): Promise<boolean> };
  readonly hosts: {
    status(): Promise<HostsStatus>;
    requestAuthorization(): Promise<HostsStatus>;
    openSettings(): Promise<void>;
    apply(input: { expected: string; content: string }): Promise<HostsStatus>;
    restore(input: { expected: string }): Promise<HostsStatus>;
  };
  readonly mole: {
    status(): Promise<MoleStatus>;
    cleanupState(): Promise<MoleCleanupState>;
    taskInventory(input: { task: "uninstall"; refresh?: boolean } | { task: "installer" }, onProgress?: MoleProgress): Promise<MoleTaskRow[]>;
    taskPreview(input: MoleTaskPreview, onProgress?: MoleProgress): Promise<MolePreview>;
    taskApply(input: { token: string }): Promise<UtilityCommandResult>;
    install(): Promise<UtilityInstallResult>;
    preview(onProgress?: MoleProgress): Promise<MolePreview>;
    clean(input: { token: string }): Promise<UtilityCommandResult>;
    inspect(input: MoleInspection, onProgress?: MoleProgress): Promise<Record<string, unknown>>;
    optimize(onProgress?: MoleProgress): Promise<UtilityCommandResult>;
    slimScan(onProgress?: MoleProgress): Promise<{ token: string; rows: MoleTaskRow[]; issues: { path: string; reason: string }[] }>;
    slimApply(input: { token: string; paths: readonly string[] }, onProgress?: MoleProgress): Promise<
      { cancelled: true } | { code: number; output: string; rows: { path: string; bytes: number; reason: string }[] }
    >;
    watchStatus(listener: (update: MoleMonitorUpdate) => void): () => void;
    chooseFolder(): Promise<string | null>;
    previewOptimization(): Promise<{ readonly code: number; readonly output: string }>;
    open(input: { tool: MoleTool; mode: "preview" | "run" }): Promise<UtilityInstallResult>;
  };
  readonly homebrew: {
    status(): Promise<HomebrewStatus>;
    install(): Promise<UtilityInstallResult>;
    inventory(input: { installationId: HomebrewInstallationId }): Promise<HomebrewInventory>;
    change(input: HomebrewPackageChange): Promise<UtilityCommandResult | { readonly started: true }>;
  };
  readonly records: {
    create(metadata: unknown, files: readonly { key: string; data: Blob }[]): Promise<string>;
    list(): Promise<StoredRecord[]>;
    read(id: string, key: string): Promise<ArrayBuffer>;
    delete(id: string): Promise<void>;
    subscribe(listener: () => void): () => void;
  };
  readonly agent: {
    open(request: { prompt: string; label: string; context: JsonValue }): Promise<void>;
  };
  readonly navigation: {
    back(): void;
    onCapture(handler: () => JsonValue | undefined | Promise<JsonValue | undefined>): () => void;
  };
}

export const keyline: KeylineClient;
