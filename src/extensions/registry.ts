import { invoke } from "@tauri-apps/api/core";
import { createElement } from "react";
import type { DesktopContext, MatchCommand, MatchRequest, PathMode, SearchContext } from "../../packages/sdk/index.js";
import type { PackageCommand, PackageViewCommand, PackageViewTarget } from "./commands";
import type { InstalledManifest } from "./installed-types";
import { CustomExtensionView } from "./custom/CustomExtensionView";
import { extensionContext } from "./context-inputs";
import { runExtensionMatcher } from "./matchers/runner";
import { decodePinnedInput, encodePinnedLaunch, type PinnedRegisteredLaunch } from "./pinned-extension";

const pathActionLabels: Record<PathMode, string> = {
  open: "打开",
  reveal: "显示位置",
  terminal: "在终端打开",
  editor: "在编辑器打开",
};

export interface RegisteredExtension {
  manifest: InstalledManifest;
  matcherSource?: string | null;
  primaryLanguage: string;
}

export type MatcherResult = MatchCommand[];

export async function loadRegisteredExtensions(filterId?: string): Promise<RegisteredExtension[]> {
  const [manifests, primaryLanguage] = await Promise.all([
    invoke<InstalledManifest[]>("installed_keyline_extensions"),
    invoke<string>("ai_primary_language").catch(() => "zh-CN"),
  ]);
  return Promise.all(manifests.filter(({ id }) => !filterId || id === filterId).map(async (manifest) => ({
    manifest, primaryLanguage: primaryLanguage || "zh-CN",
    matcherSource: manifest.matcher ? await invoke<string | null>("extension_matcher_source", {
      extensionId: manifest.id,
    }).catch(() => null) : undefined,
  })));
}

function normalizeKeyword(keyword: string) {
  return keyword.normalize("NFKC").trim().toLowerCase();
}

function keywordScore({ manifest }: RegisteredExtension, keyword: string) {
  if (!keyword) return 0;
  const terms = [manifest.title, ...manifest.keywords].map(normalizeKeyword);
  if (terms.includes(keyword)) return 0;
  return terms.some((term) => term.startsWith(keyword)) ? 1 : Infinity;
}

function extensionEntry({ id, title, iconDataUrl, keywords }: InstalledManifest, commandId: string, name: string) {
  return { kind: "registered" as const, id: `${id}:${commandId}`, name, location: title, iconDataUrl, alias: keywords.join(" ") };
}

function openPackage(
  { manifest, primaryLanguage }: RegisteredExtension,
  target: PackageViewTarget, enterLabel: string, request?: MatchRequest,
): PackageViewCommand {
  const { id, title, tool, search, capabilities } = manifest;
  const context = request?.kind === "context" ? extensionContext(request.input, manifest.contextInputs) : undefined;
  const searchContext = request?.kind === "search" ? request.input : undefined;
  return {
    ...extensionEntry(manifest, request ? `match:${target.id}` : "main", target.title), enterLabel, open: target,
    pinnedLaunch: (state = target.state) => encodePinnedLaunch({
      ...target, title, layout: context ? search?.layout ?? target.layout : target.layout, state,
    }, context, searchContext),
    render: ({ onBack, onReady, onUse, onSaveViewState, surface, state }) => createElement(CustomExtensionView, {
      key: id, extensionId: id, title: surface === "context" ? target.title : title,
      tool, input: searchContext?.query ?? context?.selectedText ?? undefined,
      layout: context && surface === "launcher" ? search?.layout ?? target.layout : target.layout,
      context, searchContext, onBack, onReady, onUse, primaryLanguage, state: state === undefined ? target.state : state,
      standalone: surface === "pinned", embedded: surface === "workspace", onSaveViewState,
      canOpenAgent: capabilities.includes("agent.open"),
      canCopy: capabilities.includes("clipboard.writeText"),
      canWriteImage: capabilities.includes("clipboard.writeImage"),
      canCaptureClipboard: capabilities.includes("clipboard.capture"),
      canGenerateText: capabilities.includes("ai.generateText"),
      canPickColor: capabilities.includes("screen.pickColor"),
      canSaveFiles: capabilities.includes("files.save"),
      canSearchFiles: capabilities.includes("files.search"),
      canUseRecords: capabilities.includes("records"),
      canManageHosts: id === "keyline.hosts" && capabilities.includes("hosts.manage"),
      canManageMole: surface !== "context" && id === "keyline.mole" && capabilities.includes("mole.manage"),
      canManageHomebrew: surface !== "context" && id === "keyline.homebrew" && capabilities.includes("homebrew.manage"),
    }),
  };
}

export function restorePinnedPackageView(extensions: RegisteredExtension[], launch: PinnedRegisteredLaunch) {
  const extension = extensions.find(({ manifest }) => manifest.id === launch.command.extensionId);
  if (extension) return openPackage(extension, launch.command, "打开", decodePinnedInput(launch));
}

export function restorePackageView(extensions: RegisteredExtension[], target: PackageViewTarget, context: DesktopContext) {
  const extension = extensions.find(({ manifest }) => manifest.id === target.extensionId);
  if (extension) return openPackage(extension, target, "打开", { kind: "context", input: context });
}

export function openExtensionWithInput(extension: RegisteredExtension, input: SearchContext) {
  const { id, title, search } = extension.manifest;
  return openPackage(extension, { extensionId: id, id: "main", title, layout: search?.layout ?? "result" },
    search?.enterLabel ?? "打开", { kind: "search", input });
}

export async function matchExtensionInput(extensionId: string, input: string, signal: AbortSignal) {
  const [extension] = await loadRegisteredExtensions(extensionId);
  if (!extension?.matcherSource || signal.aborted) throw new Error("扩展匹配器不可用。");
  const commands = await match(extension, { kind: "search", input: { query: input } }, signal);
  const capabilities = extension.manifest.capabilities;
  return commands.flatMap<{ id: string; title: string; detail?: string; value?: string; path?: string; requiresView?: boolean }>(
    ({ id, title, detail, action }) => {
      const item = { id, title, detail };
      if (action.kind === "copy" && capabilities.includes("clipboard.writeText")) {
        return [{ ...item, value: action.text }];
      }
      if (action.kind === "path" && capabilities.includes("files.search")) {
        return [{ ...item, path: action.path }];
      }
      if (action.kind === "open") return [{ ...item, requiresView: true }];
      return [];
    },
  );
}

function menuCommands(extension: RegisteredExtension, commands: MatchCommand[], request: MatchRequest): PackageCommand[] {
  const { manifest } = extension;
  const { id: extensionId, capabilities, search } = manifest;
  return commands.flatMap<PackageCommand>(({ id, title, detail, enterLabel, action, swatch }) => {
    if (action.kind === "open") {
      const layout = action.layout ?? (request.kind === "search" ? search?.layout : undefined) ?? "result";
      return [{
        ...openPackage(extension, { extensionId, id, title, layout, state: action.state }, enterLabel ?? "打开", request),
        detail, swatch,
      }];
    }
    const row = {
      ...extensionEntry(manifest, `match:${id}`, title), detail, swatch,
      mainView: { extensionId, id: "main", title: manifest.title, layout: search?.layout ?? "result" } satisfies PackageViewTarget,
    };
    if (action.kind === "requestContextAccess" && request.kind === "context"
      && manifest.contextInputs?.includes(action.input) && request.input.missingPermissions?.includes(action.input)) {
      return [{ ...row, enterLabel: enterLabel ?? "设置", run: async () => {
        await invoke("open_context_permissions", { input: action.input });
        return undefined;
      } }];
    }
    if (action.kind === "copy" && capabilities.includes("clipboard.writeText")) {
      return [{
        ...row, enterLabel: enterLabel ?? "复制",
        run: async () => {
          const record = capabilities.includes("records") ? action.record : undefined;
          const copied = await invoke<{ recordError?: string }>("extension_view_copy_text", { extensionId, text: action.text, record });
          return copied?.recordError ? "已复制，历史未保存" : "已复制";
        },
      }];
    }
    if (action.kind === "path" && capabilities.includes("files.search")) {
      const mode = action.mode ?? "open";
      return [{
        ...row, subtitle: detail, enterLabel: enterLabel ?? pathActionLabels[mode],
        run: async () => {
          await invoke("extension_local_files", { extensionId, operation: "open", path: action.path, mode });
          return undefined;
        },
      }];
    }
    return [];
  });
}

function match(extension: RegisteredExtension, request: MatchRequest, signal: AbortSignal) {
  const { manifest: { id: extensionId, capabilities }, matcherSource, primaryLanguage } = extension;
  if (!matcherSource) return Promise.resolve([]);
  const input = request.kind === "context" ? { ...request, input: extensionContext(request.input, extension.manifest.contextInputs) } : request;
  return runExtensionMatcher(extensionId, matcherSource, input, {
    primaryLanguage,
    async call(method, query) {
      if (signal.aborted) throw new Error("Match cancelled");
      if (method === "records.list" && capabilities.includes("records")) {
        return invoke("extension_view_record_list", { extensionId });
      }
      if (capabilities.includes("files.search")) {
        if (method === "localFiles.listFolders") return invoke("extension_local_files", { extensionId, operation: "listFolders" });
        if (method === "localFiles.search" && typeof query === "string" && query.length <= 160) {
          return invoke("extension_local_files", { extensionId, operation: "search", query });
        }
      }
      throw new Error("Matcher capability unavailable");
    },
  }, signal);
}

export function searchMatcherCandidates(extensions: RegisteredExtension[], input: SearchContext) {
  if (!input.image && !input.query.trim()) return [];
  return extensions.filter(({ matcherSource }) => !!matcherSource);
}

export async function matchCommands(candidates: RegisteredExtension[], request: MatchRequest,
  onMatches: (matches: ReadonlyMap<string, MatcherResult>) => void, signal: AbortSignal) {
  const matches = new Map<string, MatcherResult>();
  await Promise.all(candidates.map(async (extension) => {
    const commands = await Promise.resolve().then(() => match(extension, request, signal)).catch(() => []);
    if (signal.aborted || !commands.length) return;
    matches.set(extension.manifest.id, commands);
    onMatches(new Map(matches));
  }));
  return matches;
}

export function searchRegisteredActions(extensions: RegisteredExtension[], input: SearchContext, matches?: ReadonlyMap<string, MatcherResult>) {
  const commands: { entry: PackageCommand; score: number }[] = [];
  const suggestions: PackageCommand[] = [];
  const attachmentMatches: PackageCommand[] = [];
  const keyword = normalizeKeyword(input.query);
  for (const extension of extensions) {
    const { manifest: { id, title, search } } = extension;
    const found = menuCommands(extension, matches?.get(id) ?? [], { kind: "search", input });
    if (input.image) attachmentMatches.push(...found);
    else suggestions.push(...found);
    const score = keywordScore(extension, keyword);
    if (search && (!input.image || keyword) && Number.isFinite(score)) {
      commands.push({
        entry: openPackage(extension, { extensionId: id, id: "main", title, layout: search.layout }, search.enterLabel),
        score,
      });
    }
  }
  return { attachmentMatches, commands, suggestions };
}

export function contextRegisteredActions(extensions: RegisteredExtension[], context: DesktopContext,
  matches: ReadonlyMap<string, MatcherResult>) {
  const request = { kind: "context", input: context } as const;
  return extensions.flatMap((extension) => menuCommands(extension, matches.get(extension.manifest.id) ?? [], request));
}
