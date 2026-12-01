import { lazy, memo, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ActionCapsule, Button, Menu, TextField } from "../../packages/ui/index.js";
import type { ExtensionHandoff } from "../../packages/agent/protocol.ts";
import { getClipboardImage } from "../shared/clipboard-image";
import { createCommandUse, keepCommandOrder, launcherPreferenceScopes, rankCommands, useCommandPreferences,
  type CommandUse } from "../shared/command-preferences";
import { searchEntries } from "../shared/search";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import type { JsonValue, SearchContext } from "../../packages/sdk/index.js";
import { applicationCommand, executeRaycastCommand, menuCommandId as rowId, raycastMenuCommand, requiresArguments,
  type Application, type MenuCommand as Result, type PackageViewCommand } from "../extensions/commands";
import { ExtensionActionMenu } from "../extensions/ExtensionActionMenu";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { PinExtensionNavigation } from "../extensions/ExtensionViewHeader";
import { loadRegisteredExtensions, matchCommands, matchExtensionInput, openExtensionWithInput, restorePackageView, searchMatcherCandidates, searchRegisteredActions,
  type MatcherResult, type RegisteredExtension } from "../extensions/registry";
import { ExtensionView } from "../extensions/raycast/ExtensionView";
import { closeExtensionSession } from "../extensions/raycast/session";
import type { ExtensionCommand, OpenView, ViewAction } from "../extensions/raycast/types";
import { readContextSelection, type ContextHandoff } from "./context-handoff";
import { createSelectionGlass } from "./selection-glass";
import { addAgentDraftInput, emptyAgentDraft, type AgentDraft } from "./agent-draft";
import { AgentOpening } from "./AgentLoading";
import { readAgentImage } from "./agent-image";
import "./launcher.css";

const AgentWorkspaceWindow = lazy(() =>
  import("./AgentWorkspaceWindow").then(({ AgentWorkspaceWindow }) => ({ default: AgentWorkspaceWindow })),
);

type SelectionMove = { source: "keyboard"; wrapped: boolean } | { source: "pointer" };
type Selection = { index: number; resultId?: string; move?: SelectionMove; deliberate?: boolean };
type SearchMatches = { input: SearchContext; candidates: RegisteredExtension[]; matches: ReadonlyMap<string, MatcherResult>; complete: boolean };
type ResultFeedback = { id: string; input: SearchContext; text: string };
type LockedResults = { input: SearchContext; groups: string[]; entries: string[] };
const MAX_SEARCH_IMAGE_BYTES = 16 * 1024 * 1024;
const TEXT_MATCH_DELAY = 90;
const RESULT_FEEDBACK_DURATION = 1600;

function selectionIndex(selection: Selection, count: number, indices: ReadonlyMap<string, number>) {
  const index = selection.resultId === undefined ? undefined : indices.get(selection.resultId);
  return index ?? Math.min(selection.index, Math.max(0, count - 1));
}

function searchFieldValue(query: string) {
  // Keep visible selection offsets aligned with the original, including CRLF.
  return query.replace(/[\r\n]/g, " ");
}

function editSearchQuery(query: string, value: string) {
  const previous = searchFieldValue(query);
  if (previous === query) return value;

  // Apply edits to the source so adjacent pasted lines keep their line breaks.
  let start = 0;
  while (start < previous.length && start < value.length && previous[start] === value[start]) start++;
  let oldEnd = previous.length;
  let newEnd = value.length;
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === value[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return query.slice(0, start) + value.slice(start, newEnd) + query.slice(oldEnd);
}

const ResultRow = memo(function ResultRow({ entry, index, selected, feedback }: {
  entry: Result; index: number; selected: boolean; feedback?: string;
}) {
  return (
    <div id={rowId(entry)} data-result-index={index} role="option" aria-selected={selected} className="app-row"
      onMouseDown={(event) => event.preventDefault()}>
      <span className={`app-icon ${entry.kind !== "app" && !entry.iconDataUrl ? "extension-icon" : ""}`} aria-hidden="true">
        {entry.kind === "app"
          ? entry.application.icon ? <img src={entry.application.icon} alt="" draggable={false} /> : Array.from(entry.name)[0]?.toLocaleUpperCase()
          : <ExtensionIcon dataUrl={entry.iconDataUrl} />}
      </span>
      <span className="app-name" title={entry.detail}>
        <span className="app-name-text">{entry.name}</span>
        {entry.subtitle &&
          <span className="app-name-detail">{entry.subtitle}</span>}
      </span>
      <span className="app-location" data-feedback={feedback ? "success" : undefined}>{feedback ?? entry.location}</span>
    </div>
  );
});

function hitRow(target: EventTarget, viewport: HTMLDivElement | null) {
  if (!(target instanceof Element)) return;
  const row = target.closest<HTMLElement>("[data-result-index]");
  if (row && viewport?.contains(row)) return { row, index: Number(row.dataset.resultIndex) };
}

function SearchIcon() {
  return (
    <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none">
      <circle cx="10.8" cy="10.8" r="6.3" stroke="currentColor" strokeWidth="1.75" />
      <path d="m15.6 15.6 4.2 4.2" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}

function SearchImagePreview({ image }: { image: File }) {
  const [preview, setPreview] = useState<{ image: File; url: string }>();

  useEffect(() => {
    const url = URL.createObjectURL(image);
    setPreview({ image, url });
    return () => URL.revokeObjectURL(url);
  }, [image]);

  const removalHint = "输入框为空时按退格键移除图片";
  return (
    <span id="search-image-preview" className="search-image-thumbnail" role="img"
      aria-label={`已粘贴图片。${removalHint}`} title={removalHint}>
      {preview?.image === image ? (
        <img key={preview.url} src={preview.url} alt="" draggable={false} onError={() => {
          setPreview((current) => current === preview ? undefined : current);
        }} />
      ) : <span aria-hidden="true">图片</span>}
    </span>
  );
}

function KeylineIcon() {
  return (
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none">
      <rect x="1.8" y="3.2" width="16.4" height="13.6" rx="2.9" stroke="currentColor" strokeWidth="1.3" />
      <path d="m5.4 8 2.6 2-2.6 2m5 0h3.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function describeError(error: unknown) {
  return typeof error === "string" ? error : "操作失败，请重试。";
}

function revealRowInList(viewport: HTMLDivElement, row: HTMLElement, smooth: boolean, frame: RefObject<number | null>) {
  const style = getComputedStyle(viewport);
  const start = viewport.scrollTop;
  const top = row.offsetTop - (parseFloat(style.scrollPaddingTop) || 0);
  const bottom = row.offsetTop + row.offsetHeight - viewport.clientHeight
    + (parseFloat(style.scrollPaddingBottom) || 0);
  const limit = viewport.scrollHeight - viewport.clientHeight;
  const target = Math.max(0, Math.min(limit, top, Math.max(start, bottom)));
  if (Math.abs(target - start) < 0.5) return;
  if (!smooth) {
    viewport.scrollTo({ top: target, behavior: "instant" });
    return;
  }

  const started = performance.now();
  const duration = Math.min(185, 105 + Math.abs(target - start) * 0.2);
  let previous = start;
  const tick = (now: number) => {
    frame.current = null;
    if (Math.abs(viewport.scrollTop - previous) > 1) return;
    const progress = Math.min((now - started) / duration, 1);
    const top = start + (target - start) * (1 - (1 - progress) ** 3);
    viewport.scrollTo({ top, behavior: "instant" });
    previous = viewport.scrollTop;
    if (progress < 1) frame.current = requestAnimationFrame(tick);
  };
  frame.current = requestAnimationFrame(tick);
}

export function Launcher() {
  const [apps, setApps] = useState<Application[] | null>(null);
  const [extensions, setExtensions] = useState<ExtensionCommand[]>([]);
  const [query, setQuery] = useState("");
  const [searchImage, setSearchImage] = useState<File>();
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentDraft, setAgentDraft] = useState<AgentDraft>(emptyAgentDraft);
  const [agentSearchSubmission, setAgentSearchSubmission] = useState<AgentDraft>();
  const [openView, setOpenView] = useState<OpenView | null>(null);
  const [selection, setSelection] = useState<Selection>({ index: 0 });
  const selectionIntent = useRef(selection);
  const chooseResult = useCallback((index: number, move?: SelectionMove, resultId?: string, deliberate = resultId !== undefined) => {
    const next = { index, move, resultId, deliberate };
    selectionIntent.current = next;
    setSelection(next);
  }, []);
  const [catalogError, setCatalogError] = useState("");
  const [actionError, setActionError] = useState("");
  const [message, setMessage] = useState("");
  const [resultFeedback, setResultFeedback] = useState<ResultFeedback>();
  const [busy, setBusy] = useState(false);
  const [shortcutReady, setShortcutReady] = useState(true);
  const [registered, setRegistered] = useState<RegisteredExtension[]>([]);
  const [searchMatches, setSearchMatches] = useState<SearchMatches>();
  const [panelActive, setPanelActive] = useState(true);
  const [registeredView, setRegisteredView] = useState<{
    action: PackageViewCommand; state?: JsonValue; backToAgent?: boolean;
  } | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    const requests = new Set<AbortController>();
    const listening = listen<{ id: string; extensionId: string; input: string }>("agent-extension-match", ({ payload }) => {
      const controller = new AbortController();
      requests.add(controller);
      const timeout = setTimeout(() => controller.abort(), 6500);
      void matchExtensionInput(payload.extensionId, payload.input, controller.signal).then(
        (result) => invoke("agent_extension_match_reply", { id: payload.id, result }),
        (error: unknown) => invoke("agent_extension_match_reply", {
          id: payload.id, error: error instanceof Error ? error.message.slice(0, 240) : "无法匹配此扩展。",
        }),
      ).catch(console.error).finally(() => {
        requests.delete(controller);
        clearTimeout(timeout);
      });
    });
    return () => {
      for (const request of requests) request.abort();
      void listening.then((unlisten) => unlisten());
    };
  }, []);
  const [argumentCommand, setArgumentCommand] = useState<ExtensionCommand | null>(null);
  const [lockedResults, setLockedResults] = useState<LockedResults>();
  const [actionsOpen, setActionsOpen] = useState(false);
  const [brandMenuOpen, setBrandMenuOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selectionGlass = useRef<HTMLDivElement>(null);
  const glassMotion = useMemo(createSelectionGlass, []);
  const motionPreference = useMemo(() => matchMedia("(prefers-reduced-motion: reduce)"), []);
  const pending = useRef(false);
  const argumentUse = useRef<CommandUse | undefined>(undefined);
  const { history, refresh: refreshPreferences, record: recordUse, beginDetail, stopDetail,
    detailReady, currentDetail, recordDetail } = useCommandPreferences();
  const generation = useRef(0);
  const composing = useRef(false);
  const pointerPosition = useRef<{ x: number; y: number } | null>(null);
  const scrollFrame = useRef<number | null>(null);
  const stopListScroll = useCallback(() => {
    if (scrollFrame.current === null) return;
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
  }, []);
  const listVisible = !argumentCommand && !openView && !registeredView && !agentOpen;
  const searchContext = useMemo<SearchContext>(() => ({ query, image: searchImage }), [query, searchImage]);
  const matcherCandidates = useMemo(() => searchMatcherCandidates(registered, searchContext), [registered, searchContext]);
  const currentMatches = searchMatches?.input === searchContext && searchMatches.candidates === matcherCandidates
    ? searchMatches : undefined;
  const matchesByExtension = currentMatches?.matches;
  const matching = panelActive && listVisible && matcherCandidates.length > 0 && !currentMatches?.complete;
  useEffect(() => {
    if (!matching) return;
    const controller = new AbortController();
    const publish = (matches: ReadonlyMap<string, MatcherResult>, complete = false) => {
      if (!controller.signal.aborted) setSearchMatches({ input: searchContext, candidates: matcherCandidates, matches, complete });
    };
    const run = () => {
      void matchCommands(matcherCandidates, { kind: "search", input: searchContext }, publish, controller.signal)
        .then((matches) => publish(matches, true));
    };
    const timer = searchContext.image ? undefined : window.setTimeout(run, TEXT_MATCH_DELAY);
    if (timer === undefined) run();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [matcherCandidates, matching, searchContext]);

  const { resultGroups, results, resultIndices, preferenceScopes } = useMemo(() => {
    const matches = searchImage && !query.trim() ? [] : searchEntries([
      ...extensions.map((command) => raycastMenuCommand(command, "launcher")),
      ...(apps ?? []).map(applicationCommand),
    ], query);
    const { commands, suggestions, attachmentMatches } = searchRegisteredActions(registered, searchContext, matchesByExtension);
    const candidates = [
      ...attachmentMatches.map((entry) => ({ entry, score: 0 })),
      ...commands.map(({ entry, score }) => ({ entry, score: 10 + score })),
      ...matches.map(({ entry, score }) => ({ entry, score: 20 + score })),
      ...suggestions.map((entry) => ({ entry, score: 30 })),
    ];
    const preferenceScopes = launcherPreferenceScopes(searchContext, [...attachmentMatches, ...suggestions],
      matcherCandidates.length === 0 || currentMatches?.complete === true);
    const entries = candidates.map(({ entry }) => entry);
    const scores = new Map(candidates.map(({ entry, score }) => [entry, score]));
    const held = lockedResults?.input === searchContext ? lockedResults : undefined;
    const rank = (choices: Result[]) => held
      ? keepCommandOrder(choices, held.entries)
      : rankCommands(choices, preferenceScopes, history, (entry) => scores.get(entry) ?? 0);
    const appGroup = { id: "applications", title: "应用", entries: rank(entries.filter((entry) => entry.kind === "app")) };
    const extensionGroup = { id: "commands", title: "扩展命令", entries: rank(entries.filter((entry) => entry.kind !== "app")) };
    const browsing = !query.trim() && !searchImage;
    const groups = !browsing && entries[0]?.kind === "app" ? [appGroup, extensionGroup] : [extensionGroup, appGroup];
    const resultGroups = groups.filter((group) => group.entries.length);
    if (held && !browsing) {
      const position = (id: string) => held.groups.indexOf(id) < 0 ? held.groups.length : held.groups.indexOf(id);
      resultGroups.sort((left, right) => position(left.id) - position(right.id));
    }
    const results = resultGroups.flatMap<Result>((group) => group.entries);
    return { resultGroups, results, resultIndices: new Map(results.map((entry, index) => [rowId(entry), index])), preferenceScopes };
  }, [apps, currentMatches?.complete, extensions, history, lockedResults, matcherCandidates.length,
    matchesByExtension, query, registered, searchContext, searchImage]);
  const lastSelection = useRef<{ selection: Selection; groups: typeof resultGroups } | null>(null);
  const selectedIndex = selectionIndex(selection, results.length, resultIndices);
  const selected = results[selectedIndex];
  const selectedRowId = selected && rowId(selected);
  const enterLabel = selected?.enterLabel ?? "打开";
  const visibleFeedback = listVisible && resultFeedback?.input === searchContext && resultIndices.has(resultFeedback.id)
    ? resultFeedback : undefined;
  const canOpen = Boolean(selected && !argumentCommand && !busy);
  const showActions = actionsOpen && canOpen;
  const mac = navigator.platform.startsWith("Mac");
  const focusSearchOnWindowFocus = useEffectEvent(() => {
    if (!showActions && !brandMenuOpen) input.current?.focus({ preventScroll: true });
  });

  useLayoutEffect(() => {
    if (lockedResults?.input !== searchContext) return;
    const entries = results.map(rowId);
    if (entries.length !== lockedResults.entries.length || entries.some((id, index) => id !== lockedResults.entries[index])) {
      setLockedResults({ input: searchContext, groups: resultGroups.map((group) => group.id), entries });
    }
  }, [lockedResults, results, resultGroups, searchContext]);

  function lockResults() {
    if (lockedResults?.input === searchContext || !results.length) return;
    setLockedResults({ input: searchContext, groups: resultGroups.map((group) => group.id), entries: results.map(rowId) });
  }

  useEffect(() => {
    if (!resultFeedback) return;
    const timer = window.setTimeout(() => setResultFeedback((current) =>
      current === resultFeedback ? undefined : current), RESULT_FEEDBACK_DURATION);
    return () => window.clearTimeout(timer);
  }, [resultFeedback]);

  useEffect(() => {
    if (!isTauri()) {
      setCatalogError("请在 Keyline 桌面应用中搜索本机应用。");
      return;
    }
    let mounted = true;
    let extensionRequest = 0;
    const listeners: UnlistenFn[] = [];
    const refreshExtensions = async () => {
      const request = ++extensionRequest;
      const [commands, registrations] = await Promise.allSettled([
        invoke<ExtensionCommand[]>("raycast_commands"),
        loadRegisteredExtensions(),
      ]);
      if (!mounted || request !== extensionRequest) return;
      if (commands.status === "fulfilled") setExtensions(commands.value);
      else setActionError(describeError(commands.reason));
      if (registrations.status === "fulfilled") setRegistered(registrations.value);
    };
    const refreshCatalog = async () => {
      try {
        const entries = await invoke<Application[] | null>("app_catalog");
        if (mounted && entries !== null) setApps(entries);
      } catch (error) {
        if (mounted) setCatalogError(describeError(error));
      }
    };
    const endPanelSession = () => {
      glassMotion.stop();
      stopListScroll();
      stopDetail();
      argumentUse.current = undefined;
      ++generation.current;
      pending.current = false;
      setBusy(false);
      setOpenView(null);
      setAgentOpen(false);
      setAgentSearchSubmission(undefined);
      setRegisteredView(null);
      setActionsOpen(false);
      setBrandMenuOpen(false);
      setSearchImage(undefined);
      setSearchMatches(undefined);
      setLockedResults(undefined);
      setResultFeedback(undefined);
      setPanelActive(false);
    };
    const onPanelOpened = () => {
      endPanelSession();
      setPanelActive(true);
      void refreshPreferences();
      setQuery("");
      chooseResult(0);
      setArgumentCommand(null);
      setActionError("");
      setMessage("");
      composing.current = false;
      list.current?.scrollTo({ top: 0, behavior: "instant" });
      input.current?.focus();
    };
    const openContextHandoff = async () => {
      let request = generation.current;
      let receiving = false;
      const isCurrent = () => mounted && request === generation.current;
      try {
        const handoff = await invoke<ContextHandoff | null>("take_context_handoff");
        if (!handoff || !isCurrent()) return;
        onPanelOpened();
        request = generation.current;
        const { target, snapshot } = handoff;
        if (target.kind === "agent") {
          const image = snapshot.appId === "com.apple.finder" && snapshot.selectedFiles?.length ? undefined : snapshot.selectedImage;
          setAgentDraft((draft) => addAgentDraftInput(draft, snapshot.selectedText ?? "", [
            ...(image ? [{ ...image, contextId: snapshot.contextId }] : []),
            ...(snapshot.selectedFiles ?? []).map((file) => ({ ...file, contextId: snapshot.contextId })),
          ]));
          setAgentOpen(true);
          return;
        }
        if (target.kind === "raycast") {
          setOpenView(target.view);
          return;
        }
        receiving = true;
        pending.current = true;
        setBusy(true);
        const registrations = await loadRegisteredExtensions(target.command.extensionId);
        const needsImage = registrations.some(({ manifest }) => manifest.contextInputs?.includes("selectedImage"));
        const context = await readContextSelection(snapshot, needsImage);
        if (!isCurrent()) return;
        if (needsImage && snapshot.selectedImage && !context.selectedImage) throw "无法读取随境图片。";
        setQuery(context.selectedText ?? "");
        setSearchImage(context.selectedImage);
        const action = restorePackageView(registrations, target.command, context);
        if (!action) throw "找不到这项随境操作。";
        setRegisteredView({ action, state: target.state });
      } catch (error) {
        if (isCurrent()) setActionError(describeError(error));
      } finally {
        if (receiving && isCurrent()) {
          pending.current = false;
          setBusy(false);
        }
      }
    };
    const receiveExtensionDraft = async () => {
      const handoff = await invoke<{ extensionId: string; label: string; prompt: string; context: unknown } | null>("take_extension_agent_draft");
      if (!handoff || !mounted) return;
      const name = handoff.label.replace(/[\\/:*?"<>|\x00-\x1f]/g, " ").trim() + ".json";
      const file = new File([JSON.stringify({ extensionId: handoff.extensionId, selection: handoff.context })], name, { type: "application/json" });
      setAgentDraft(current => addAgentDraftInput(current, handoff.prompt, [{ id: crypto.randomUUID(), name, type: file.type, file }]));
      setAgentOpen(true);
    };
    const receiveDraft = () => { void receiveExtensionDraft().catch(error => { if (mounted) setActionError(describeError(error)); }); };
    const keep = (unlisten: UnlistenFn) => mounted ? listeners.push(unlisten) : unlisten();

    void Promise.all([
      listen("catalog-ready", () => { void refreshCatalog(); }).then(keep),
      listen("panel-opened", onPanelOpened).then(keep),
      listen("context-handoff-ready", () => { void openContextHandoff(); }).then(keep),
      listen("extension-agent-ready", receiveDraft).then(keep),
      listen("panel-closed", endPanelSession).then(keep),
      listen("keyline-extensions-changed", () => { void refreshExtensions(); }).then(keep),
      listen("ai-config-changed", () => { void refreshExtensions(); }).then(keep),
      listen<{ ready: boolean }>("launcher-shortcut-changed", ({ payload }) => setShortcutReady(payload.ready)).then(keep),
    ]).then(() => {
      if (!mounted) return;
      void refreshCatalog();
      void refreshExtensions();
      void refreshPreferences();
      void openContextHandoff();
      receiveDraft();
    }).catch((error: unknown) => {
      if (mounted) setCatalogError(describeError(error));
    });
    void invoke<boolean>("shortcut_ready").then((ready) => {
      if (mounted) setShortcutReady(ready);
    }).catch(() => {});
    const focusInput = () => focusSearchOnWindowFocus();
    window.addEventListener("focus", focusInput);
    focusInput();
    return () => {
      mounted = false;
      listeners.forEach((unlisten) => unlisten());
      window.removeEventListener("focus", focusInput);
    };
  }, [chooseResult, glassMotion, refreshPreferences, stopDetail, stopListScroll]);

  useLayoutEffect(() => {
    const previous = lastSelection.current;
    if (listVisible && selection !== selectionIntent.current && previous?.groups === resultGroups) return;
    stopListScroll();
    const viewport = list.current;
    const glass = selectionGlass.current;
    const row = selectedRowId && document.getElementById(selectedRowId);
    if (!viewport || !glass || !row || row.offsetParent !== viewport) {
      glassMotion.reset();
      lastSelection.current = null;
      return;
    }

    const move = previous?.selection === selection ? undefined : selection.move;
    const motionAllowed = !motionPreference.matches;
    const source = motionAllowed && previous?.groups === resultGroups && !(move?.source === "keyboard" && move.wrapped)
      ? move?.source : undefined;
    // Use list coordinates so opening the panel and scrolling don't shift the target offsets.
    glassMotion.place(glass, row.offsetTop, row.offsetHeight, source);
    lastSelection.current = { selection, groups: resultGroups };
    if (move?.source !== "pointer") {
      revealRowInList(viewport, row, motionAllowed && move?.source === "keyboard", scrollFrame);
    }
  }, [glassMotion, listVisible, motionPreference, resultGroups, selectedRowId, selection, stopListScroll]);

  useLayoutEffect(() => {
    const viewport = list.current;
    const glass = selectionGlass.current;
    if (!viewport || !glass) return;
    const resize = new ResizeObserver(() => {
      const index = selectionIndex(selectionIntent.current, results.length, resultIndices);
      const row = viewport.querySelector<HTMLElement>(`[data-result-index="${index}"]`);
      if (row?.offsetParent === viewport) glassMotion.place(glass, row.offsetTop, row.offsetHeight);
    });
    resize.observe(viewport, { box: "border-box" });
    viewport.querySelectorAll(".launcher-result-group").forEach((group) => resize.observe(group, { box: "border-box" }));
    return () => resize.disconnect();
  }, [glassMotion, listVisible, resultGroups, resultIndices, results.length]);

  useEffect(() => {
    const updateMotion = () => {
      if (!motionPreference.matches) return;
      glassMotion.stop();
      stopListScroll();
    };
    motionPreference.addEventListener("change", updateMotion);
    return () => {
      motionPreference.removeEventListener("change", updateMotion);
      glassMotion.reset();
      stopListScroll();
    };
  }, [glassMotion, motionPreference, stopListScroll]);

  useEffect(() => {
    if (!argumentCommand && !openView && !registeredView) input.current?.focus();
  }, [argumentCommand, openView, registeredView]);

  async function action(work: (isCurrent: () => boolean) => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    setBusy(true);
    setMessage("");
    setResultFeedback(undefined);
    setActionError("");
    try {
      await work(isCurrent);
    } catch (error) {
      if (isCurrent()) setActionError(describeError(error));
    } finally {
      if (isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  function runExtension(command: ExtensionCommand, args?: Record<string, string>, viewAction?: ViewAction,
    entry?: Result, selection?: CommandUse) {
    const existingUse = currentDetail();
    void action(async (isCurrent) => {
      const result = await executeRaycastCommand(command, {
        surface: "launcher", args, action: viewAction, openView,
      });
      if (viewAction && !result.view?.result.confirmation) recordUse(existingUse);
      else if (!result.view) recordUse(selection);
      if (!isCurrent()) {
        if (result.view) await closeExtensionSession(result.view.session);
        return;
      }
      argumentUse.current = undefined;
      setArgumentCommand(null);
      if (result.view) {
        setOpenView(result.view);
        if (!viewAction) {
          beginDetail(selection);
          detailReady();
        }
      }
      if (result.message && entry && !result.view) {
        setResultFeedback({ id: rowId(entry), input: searchContext, text: result.message });
      } else {
        setMessage(result.message || "");
      }
    });
  }

  function showArguments(command: ExtensionCommand, selection?: CommandUse) {
    argumentUse.current = selection;
    setArgumentCommand(command);
    setActionError("");
    setMessage("");
  }

  function activate(entry: Result, deliberate: boolean) {
    if (pending.current) return;
    stopListScroll();
    lockResults();
    setActionsOpen(false);
    const selection = createCommandUse(entry, preferenceScopes, results.length, deliberate);
    if ("run" in entry) {
      void action(async (isCurrent) => {
        const text = await entry.run();
        recordUse(selection);
        if (isCurrent() && text) setResultFeedback({ id: rowId(entry), input: searchContext, text });
      });
    } else if ("open" in entry) {
      beginDetail(selection);
      setRegisteredView({ action: entry });
    } else if (requiresArguments(entry.command)) {
      showArguments(entry.command, selection);
    } else {
      runExtension(entry.command, undefined, undefined, entry, selection);
    }
  }

  function openSelected(deliberate = false) {
    const entry = results[selectionIndex(selectionIntent.current, results.length, resultIndices)];
    if (!entry || !canOpen) return;
    restoreSearchFocus();
    activate(entry, deliberate || selectionIntent.current.deliberate === true);
  }

  function restoreSearchFocus() {
    const field = input.current;
    if (field && document.activeElement !== field) field.focus({ preventScroll: true });
  }

  function changeActionsVisibility(open: boolean) {
    if (open) {
      lockResults();
      setBrandMenuOpen(false);
    }
    else restoreSearchFocus();
    setActionsOpen(open);
  }

  function toggleActions() {
    if (canOpen) changeActionsVisibility(!showActions);
  }

  function resetSearchResults() {
    stopListScroll();
    list.current?.scrollTo({ top: 0, behavior: "instant" });
    chooseResult(0);
    setLockedResults(undefined);
    setActionError("");
    setActionsOpen(false);
    setMessage("");
    setResultFeedback(undefined);
  }

  function pasteIntoSearch(event: ClipboardEvent<HTMLInputElement>) {
    const image = getClipboardImage(event.clipboardData);
    if (!image) {
      const field = event.currentTarget;
      const text = event.clipboardData.getData("text/plain");
      if (!text || (!/[\r\n]/.test(text) && query === field.value)) return;
      const start = field.selectionStart ?? field.value.length;
      const end = field.selectionEnd ?? start;
      event.preventDefault();
      field.setRangeText(searchFieldValue(text), start, end, "end");
      setQuery(query.slice(0, start) + text + query.slice(end));
      resetSearchResults();
      return;
    }
    event.preventDefault();
    if (!image.size || image.size > MAX_SEARCH_IMAGE_BYTES) {
      setActionError("请粘贴不超过 16 MB 的有效图片。");
      return;
    }
    setSearchImage(image);
    resetSearchResults();
  }

  function removeSearchImage() {
    setSearchImage(undefined);
    resetSearchResults();
    input.current?.focus({ preventScroll: true });
  }

  function openAgent(mode: "open" | "draft" | "send" = "open") {
    if (pending.current) return;
    stopListScroll();
    setActionsOpen(false);
    setBrandMenuOpen(false);
    if (mode !== "open") {
      const attachments = searchImage ? [{
        id: crypto.randomUUID(), name: searchImage.name, type: searchImage.type, file: searchImage,
      }] : [];
      if (mode === "send" && (query.trim() || attachments.length)) {
        setAgentSearchSubmission({ requestId: crypto.randomUUID(), text: query, attachments });
      } else if (mode === "draft") {
        setAgentDraft((draft) => addAgentDraftInput(draft, query, attachments));
      }
    }
    setAgentOpen(true);
  }

  function dismiss() {
    if (pending.current) return;
    stopListScroll();
    if (argumentCommand) {
      argumentUse.current = undefined;
      setArgumentCommand(null);
      setActionError("");
      return;
    }
    void action(() => invoke("dismiss_launcher"));
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerType !== "mouse" || event.buttons !== 0) return;
    const { clientX: x, clientY: y } = event;
    // Scrolling can put another row under the cursor without the mouse moving.
    if (pointerPosition.current?.x === x && pointerPosition.current.y === y) return;
    pointerPosition.current = { x, y };
    if (showActions) return;
    const hit = hitRow(event.target, list.current);
    const entry = hit && results[hit.index];
    if (!hit || !entry) return;
    lockResults();
    stopListScroll();
    const id = rowId(entry);
    if (selectionIndex(selectionIntent.current, results.length, resultIndices) === hit.index) {
      if (selectionIntent.current.resultId !== id) chooseResult(hit.index, undefined, id, false);
      return;
    }
    const glass = selectionGlass.current;
    if (glass && hit.row.offsetParent === list.current) {
      // The next animation frame can use this target even if React hasn't committed the selection yet.
      glassMotion.place(glass, hit.row.offsetTop, hit.row.offsetHeight, motionPreference.matches ? undefined : "pointer");
    }
    chooseResult(hit.index, { source: "pointer" }, id);
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (event.repeat) return;
      if (showActions) toggleActions();
      else dismiss();
      return;
    }
    if ((mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
        && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k" && canOpen) {
      event.preventDefault();
      if (!event.repeat) toggleActions();
      return;
    }
    if (showActions || argumentCommand || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Tab" && event.target === input.current && !pending.current) {
      event.preventDefault();
      if (!event.repeat) openAgent("send");
      return;
    }
    if (event.key === "Backspace" && event.target === input.current && searchImage && !query) {
      event.preventDefault();
      if (!event.repeat) removeSearchImage();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (results.length === 0 || pending.current) return;
      event.preventDefault();
      lockResults();
      if (results.length === 1) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = selectionIndex(selectionIntent.current, results.length, resultIndices) + step;
      const index = (next + results.length) % results.length;
      chooseResult(index, { source: "keyboard", wrapped: next < 0 || next === results.length }, rowId(results[index]));
    } else if (event.key === "Enter" && selected && event.target === input.current) {
      event.preventDefault();
      if (!event.repeat) openSelected();
    }
  }

  async function openAgentExtension(handoff: ExtensionHandoff, recordId?: string) {
    const [extension] = await loadRegisteredExtensions(handoff.extensionId);
    if (!extension) throw new Error("扩展已停用或移除。");
    const image = handoff.image && await readAgentImage(handoff.image);
    setRegisteredView({ action: openExtensionWithInput(extension, { query: handoff.input, image }),
      state: recordId === undefined ? undefined : { kind: "record", id: recordId }, backToAgent: true });
    setAgentOpen(false);
  }

  if (agentOpen) {
    const back = () => {
      setAgentSearchSubmission(undefined);
      setAgentOpen(false);
      requestAnimationFrame(restoreSearchFocus);
    };
    const takeSearchSubmission = (submission: AgentDraft) => {
      setAgentSearchSubmission(undefined);
      setQuery((current) => current === submission.text ? "" : current);
      setSearchImage((current) => current === submission.attachments[0]?.file ? undefined : current);
      resetSearchResults();
    };
    return <Suspense fallback={<AgentOpening onBack={back} />}>
      <AgentWorkspaceWindow embedded draft={agentDraft} onDraftChange={setAgentDraft}
        searchSubmission={agentSearchSubmission} onTakeSearchSubmission={takeSearchSubmission}
        onBack={back} onOpenExtension={openAgentExtension} />
    </Suspense>;
  }

  if (registeredView) return <PinExtensionNavigation value={isTauri() ? {
    launch: (state) => registeredView.action.pinnedLaunch(state === undefined ? registeredView.state : state),
    onPinned: (state) => {
      // A body that cannot export its draft keeps the original view available.
      if (state === undefined) return;
      stopDetail();
      setRegisteredView(null);
    },
  } : null}>
    {registeredView.action.render({
      surface: "launcher", state: registeredView.state, onReady: detailReady, onUse: recordDetail,
      onSaveViewState: state => setRegisteredView(current => current?.action === registeredView.action ? { ...current, state } : current),
      onBack: () => {
        stopDetail();
        setRegisteredView(null);
        if (registeredView.backToAgent) setAgentOpen(true);
      },
    })}
  </PinExtensionNavigation>;

  if (openView) {
    return <PinExtensionNavigation value={isTauri() ? {
      disabled: busy || Boolean(openView.result.confirmation),
      launch: () => ({
        kind: "raycast", command: openView.command, arguments: openView.arguments,
        sourceSession: openView.session, result: openView.result,
      }),
      onPinned: () => {
        stopDetail();
        setOpenView(null);
      },
    } : null}><ExtensionView
      view={openView}
      busy={busy}
      error={actionError}
      onBack={() => {
        stopDetail();
        void action(async (isCurrent) => {
          await closeExtensionSession(openView.session);
          if (isCurrent()) setOpenView(null);
        });
      }}
      onAction={(request) => runExtension(openView.command, openView.arguments, request)}
      onCancelConfirmation={() => setOpenView((current) => current && ({
        ...current, result: { ...current.result, confirmation: undefined },
      }))}
    /></PinExtensionNavigation>;
  }

  const emptyText = matching ? "正在匹配扩展…" : searchImage
    ? "没有找到可处理此图片的扩展。"
    : catalogError || (apps === null ? "正在读取本机应用…" : query.trim() ? "没有找到匹配的应用或命令。" : "没有可用的应用或扩展命令。");
  return (
    <main className="launcher" onKeyDown={handleKeys} onPointerMove={handlePointerMove}>
      <div className="search-field">
        <span className="search-icon">{argumentCommand ? <ExtensionIcon dataUrl={argumentCommand.iconDataUrl} /> : <SearchIcon />}</span>
        {!argumentCommand && searchImage && <SearchImagePreview image={searchImage} />}
        {argumentCommand ? <span className="command-title">{argumentCommand.name}</span> : (
          <input
            ref={input}
            value={searchFieldValue(query)}
            role="combobox"
            aria-label="搜索应用或命令"
            aria-describedby={searchImage ? "search-image-preview" : undefined}
            aria-controls="app-results"
            aria-expanded={results.length > 0}
            aria-activedescendant={selectedRowId}
            aria-autocomplete="list"
            placeholder="搜索应用或命令…"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onPaste={pasteIntoSearch}
            onChange={(event) => {
              const value = event.target.value;
              setQuery((previous) => editSearchQuery(previous, value));
              resetSearchResults();
            }}
          />
        )}
        {!argumentCommand && selected?.kind === "extension" && selected.command.arguments.length > 0 && (
          <Button variant="text" disabled={busy} onClick={() => {
            lockResults();
            showArguments(selected.command, createCommandUse(selected, preferenceScopes, results.length, true));
          }}>参数</Button>
        )}
        {!argumentCommand && <Button variant="text" className="launcher-agent-shortcut" aria-keyshortcuts="Tab"
          disabled={busy} onClick={() => openAgent("draft")}>
          Agent <ShortcutKeys keys={["Tab"]} aria-hidden />
        </Button>}
        {argumentCommand && <Button variant="text" disabled={busy}
          aria-label="返回搜索" onClick={dismiss}>返回</Button>}
      </div>

      {argumentCommand ? (
        <form className="command-arguments" onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const args = Object.fromEntries(argumentCommand.arguments.map((arg) => [arg.name, String(fields.get(arg.name) ?? "")]));
          runExtension(argumentCommand, args, undefined, undefined, argumentUse.current);
        }}>
          {argumentCommand.arguments.map((arg, index) => (
            <label key={arg.name}>
              <span>{arg.name}{arg.required ? "" : " (可选)"}</span>
              <TextField name={arg.name} placeholder={arg.placeholder} required={arg.required} autoFocus={index === 0} autoComplete="off" />
            </label>
          ))}
          <Button variant="filled" type="submit" disabled={busy}>运行命令</Button>
        </form>
      ) : (
        <div ref={list} id="app-results" role="listbox" aria-label="搜索结果" className="app-list"
          onWheel={stopListScroll} onPointerDown={stopListScroll} onClick={(event) => {
            const hit = hitRow(event.target, list.current);
            if (!hit) return;
            const entry = results[hit.index];
            if (!entry) return;
            chooseResult(hit.index, undefined, rowId(entry));
            activate(entry, true);
          }}>
          <div ref={selectionGlass} className="launcher-selection-glass" aria-hidden="true" />
          {resultGroups.map((group) => (
            <div className="launcher-result-group" key={group.id} role="group" aria-labelledby={`results-${group.id}`}>
              <div className="results-header">
                <span id={`results-${group.id}`}>{group.title}</span>
                <span>{group.entries.length} 项</span>
              </div>
              {group.entries.map((entry) => (
                <ResultRow key={rowId(entry)} entry={entry} index={resultIndices.get(rowId(entry))!} selected={entry === selected}
                  feedback={visibleFeedback?.id === rowId(entry) ? visibleFeedback.text : undefined} />
              ))}
            </div>
          ))}
          {!results.length && <div role="status" className="empty-state">{emptyText}</div>}
        </div>
      )}

      <span className="launcher-result-announcement" role="status">{visibleFeedback?.text}</span>
      {(actionError || !shortcutReady) && (
        <div className="action-error keyline-error-text" role="status">
          {actionError || "全局快捷键不可用，可从菜单栏或托盘打开。"}
        </div>
      )}
      {message && !actionError && <div className="action-message" role="status">{message}</div>}

      <footer className="launcher-status-bar" onMouseDown={(event) => {
        if (event.target instanceof Element && event.target.closest(".keyline-popover")) event.stopPropagation();
      }}>
        <ActionCapsule>
          <ExtensionActionMenu label="Keyline" align="start" icon={<KeylineIcon />} keyboardShortcut={false} menu={{
            open: brandMenuOpen,
            onOpenChange: (open) => {
              if (open) setActionsOpen(false);
              setBrandMenuOpen(open);
            },
            disabled: busy,
            groups: [{ actions: [
              { title: "Agent", onSelect: () => openAgent() },
              { title: "设置", onSelect: () => { void action(() => invoke("show_settings")); } },
              { title: "扩展管理", onSelect: () => { void action(() => invoke("show_extension_manager")); } },
            ] }],
          }} />
        </ActionCapsule>
        {!argumentCommand && (
          <Menu className="launcher-footer-actions" contentClassName="launcher-action-popover"
            label={selected ? `${selected.name}的操作` : "打开操作"} placement="up" align="end"
            open={showActions} disabled={!canOpen} onOpenChange={changeActionsVisibility}
            restoreFocus={restoreSearchFocus}
            groups={[{ label: selected?.name, actions: [{
              title: enterLabel,
              onSelect: () => openSelected(true),
              shortcut: <ShortcutKeys keys={["↵"]} aria-hidden />,
            }] }]}
            renderAnchor={(anchorProps) => (
              <ActionCapsule className="launcher-action-controls">
                <Button variant="capsule" disabled={!canOpen} aria-keyshortcuts="Enter" onClick={() => openSelected(true)}>
                  {enterLabel} <ShortcutKeys keys={["↵"]} aria-hidden />
                </Button>
                <Button variant="capsule" {...anchorProps} aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}>
                  Actions <ShortcutKeys keys={[mac ? "⌘" : "Ctrl", "K"]} aria-hidden />
                </Button>
              </ActionCapsule>
            )} />
        )}
      </footer>
    </main>
  );
}
