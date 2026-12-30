import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";

const CONTEXT_REMARK_PLUGINS = [remarkGfm];

const ContextInlineMarkdown = memo(function ContextInlineMarkdown({
  output,
  streaming,
}: {
  output: string;
  streaming: boolean;
}) {
  return (
    <Markdown remarkPlugins={CONTEXT_REMARK_PLUGINS}>
      {streaming ? remend(output) : output}
    </Markdown>
  );
});
import type { AgentProfile, QuickAction, TaskProject, ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import {
  matchProjectFromDesktopContext,
  selectPlaybooksForFlash,
  selectToolsForContextPanel,
} from "../shared/capability-scope";
import { detectContextResources } from "../shared/agent-context-routing";
import { resolveTaskDestination } from "../shared/task-dispatch";
import {
  backgroundTaskMaterials,
  backgroundTaskSelection,
  buildBackgroundTaskPayload,
  getBackgroundTaskPlaceholder,
  selectTaskMaterials,
  partitionContextPartners,
} from "../shared/context-panel-model";
import {
  selectInlineContextActions,
  type InlineContextQuickAction,
} from "../shared/context-quick-actions";
import { inspectClipboardPreview, runQuickTransform } from "../shared/quick-tools";
import { bytesToBase64, openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { matchBuiltinContextToolTriggers, type BuiltinContextToolTrigger } from "../shared/tool-triggers";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { detectSystemPermissionFromMessage, type SystemPermissionKind } from "../shared/system-permissions";
import { MAX_TOOL_FILES } from "../../packages/agent/material-input.ts";
import { CapabilitySuggestion } from "./CapabilitySuggestion";
import { recommendCapabilities } from "../shared/capability-recommendations";
import { ToolMaterialPicker } from "./ToolMaterialPicker";
import { matchesMaterials, type MaterialItem } from "../shared/tool-materials";
import { tr, useI18n } from "../shared/i18n";
import { PartnerAvatar } from "./PartnerAvatar";
import { browserActions, type BrowserAction } from "../shared/browser-dispatch";
import type { ContextHandoffTarget, ContextSnapshot } from "./context-handoff";
import "./context.css";

type MenuKey = "Escape" | "ArrowDown" | "ArrowUp" | "Enter";
type MenuPointer = { contextId: string; position: { x: number; y: number } | null };

interface ContextRoutingSnapshot {
  orgId?: string | null;
  orgName?: string;
  resolvedDefaultAgentId?: string | null;
  agents: AgentProfile[];
  projects?: TaskProject[];
}

interface QuickStreamEvent {
  streamId: string;
  actionId?: string;
  agentId?: string;
  agentName?: string;
  assistantMessageId?: string;
  channelId?: string;
  type: "delta" | "done" | "error" | "aborted";
  delta?: string;
  text?: string;
  error?: string;
}

interface InlineRunHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

interface InlineRunState {
  action: InlineContextQuickAction;
  streamId: string;
  agentId?: string;
  agentName?: string;
  registeredMessageId?: string;
  registeredChannelId?: string;
  createdTaskId?: string;
  status: "running" | "streaming" | "done" | "error";
  output: string;
  usedLocalOcr?: boolean;
  customPrompt?: string;
  history: InlineRunHistoryTurn[];
  copied?: boolean;
  notice?: string;
  permissionKind?: SystemPermissionKind;
}

interface BackgroundTaskComposerState {
  action: InlineContextQuickAction;
  instruction: string;
  ownerAgentId?: string;
  projectId: string;
  excluded: string[];
  submitting: boolean;
  error: string;
}

function errorMessage(error: unknown) {
  return typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : tr("操作失败，请重试。", "Action failed. Please try again.");
}

function quickTweakSuggestions(action: InlineContextQuickAction, trFn: typeof tr = tr): readonly string[] {
  if (action.id === "explain_error" || action.id === "improve_code") {
    return [
      trFn("给完整代码", "Full code"),
      trFn("再简短点", "Make shorter"),
      trFn("补充排查步骤", "Add debugging steps"),
    ];
  }
  if (action.id === "translate" || action.id === "translate_image") {
    return [
      trFn("翻成英文", "Translate to English"),
      trFn("更地道口语", "More natural tone"),
      trFn("对照原句", "Side-by-side"),
    ];
  }
  if (action.id === "ocr_image") {
    return [
      trFn("整理成表格", "Format as table"),
      trFn("提炼要点", "Extract key points"),
      trFn("翻译成中文", "Translate to Chinese"),
    ];
  }
  return [
    trFn("更精炼", "More concise"),
    trFn("更专业", "More professional"),
    trFn("列出要点", "Bullet points"),
  ];
}

function renderPlaybookPrompt(template: string, selectedText: string): string {
  const clean = selectedText.trim();
  if (/\{\{\s*input\s*\}\}/i.test(template)) {
    return template.replace(/\{\{\s*input\s*\}\}/gi, clean);
  }
  const vars = [...template.matchAll(/\{\{([^{}]+)\}\}/g)].map((m) => m[1]!.trim()).filter(Boolean);
  if (vars.length === 1 && clean) {
    return template.replace(/\{\{[^{}]+\}\}/g, clean);
  }
  return template.replace(/\{\{\s*input\s*\}\}/gi, "").trim();
}

function ShortcutMenuGlyph({ action }: { action: InlineContextQuickAction }) {
  const accepts = action.playbook?.acceptsInput;
  const isImage = accepts === "image"
    || action.id === "ocr_image"
    || action.id === "translate_image"
    || action.id === "explain_image";
  const isFile = accepts === "file" || action.id === "summarize_file";
  const isFolder = accepts === "folder" || action.id === "summarize_folder";
  if (isImage) {
    return (
      <span className="context-menu-badge" data-kind="image" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
          <circle cx="5.8" cy="6.3" r="1.1" />
          <path d="m2.8 11.4 3.1-2.8 2.4 2.1 2.2-2.2 2.7 2.9" />
        </svg>
      </span>
    );
  }
  if (isFile) {
    return (
      <span className="context-menu-badge" data-kind="file" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.2 2.2h4.9l2.9 2.9v8.7a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 13.8V3.4a1.2 1.2 0 0 1 1.2-1.2Z" />
          <path d="M9 2.2v3h3" />
          <path d="M5.5 8.5h5M5.5 11.2h3.4" />
        </svg>
      </span>
    );
  }
  if (isFolder) {
    return (
      <span className="context-menu-badge" data-kind="folder" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.2 4.2a1.4 1.4 0 0 1 1.4-1.4h2.9l1.3 1.4h4.6a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.2Z" />
        </svg>
      </span>
    );
  }
  return (
    <span className="context-menu-badge" data-kind="text" aria-hidden="true">/</span>
  );
}

function ToolMenuGlyph() {
  return (
    <span className="context-menu-badge" data-kind="tool" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
      </svg>
    </span>
  );
}

function ContextResourceBadgeGlyph({ kind }: { kind: "folder" | "file" | "image" | "text" }) {
  if (kind === "image") {
    return (
      <span className="context-menu-badge" data-kind="image" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
          <circle cx="5.8" cy="6.3" r="1.1" />
          <path d="m2.8 11.4 3.1-2.8 2.4 2.1 2.2-2.2 2.7 2.9" />
        </svg>
      </span>
    );
  }
  if (kind === "file") {
    return (
      <span className="context-menu-badge" data-kind="file" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.2 2.2h4.9l2.9 2.9v8.7a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 13.8V3.4a1.2 1.2 0 0 1 1.2-1.2Z" />
          <path d="M9 2.2v3h3" />
          <path d="M5.5 8.5h5M5.5 11.2h3.4" />
        </svg>
      </span>
    );
  }
  if (kind === "folder") {
    return (
      <span className="context-menu-badge" data-kind="folder" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.2 4.2a1.4 1.4 0 0 1 1.4-1.4h2.9l1.3 1.4h4.6a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.2Z" />
        </svg>
      </span>
    );
  }
  return (
    <span className="context-menu-badge" data-kind="text" aria-hidden="true">/</span>
  );
}

function BackgroundTaskMenuGlyph() {
  return (
    <span className="context-menu-badge" data-kind="task" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9.1 2.2 4.3 8.8h3.6l-.9 5 4.7-6.6H8.1l1-5Z" />
      </svg>
    </span>
  );
}

const browserIcons: Record<BrowserAction, string> = {
  element: "M3 2.5 13 7.2 8.6 8.8 7 13.2 3 2.5Z M9.5 9.5 13 13",
  capture: "M2 6V3h4m4 0h4v3m0 4v3h-4m-4 0H2v-3 M5 6h6v4H5z",
  quote: "M2 3h12v8H8l-3 2.5V11H2z M5 6h6 M5 8.5h3",
  image: "M2 2.5h12v11H2z M2 11l4-4 4 4 2-2 2 2 M11 5.5h.1",
  bookmark: "M8 1.5 10 6l4.5.5-3.3 3 .9 4.5L8 11.8 3.9 14l.9-4.5-3.3-3L6 6Z",
  disable: "M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M4 4l8 8",
};

type UnifiedContextMenuItem =
  | { id: string; kind: "browser"; action: BrowserAction; title: string; dividerBefore?: boolean }
  | {
      id: string;
      kind: "shortcut";
      title: string;
      action: InlineContextQuickAction;
      shortcutIndex?: number;
      partnerHint?: string;
      projectBadge?: { name: string; color: string };
      dividerBefore?: boolean;
    }
  | {
      id: string;
      kind: "instant_copy";
      title: string;
      copyText: string;
      swatch?: string;
      dividerBefore?: boolean;
    }
  | {
      id: string;
      kind: "builtin_tool";
      title: string;
      trigger: BuiltinContextToolTrigger;
      dividerBefore?: boolean;
    }
  | {
      id: string;
      kind: "micro_tool";
      title: string;
      tool: ToolRegistryRecord;
      projectBadge?: { name: string; color: string };
      dividerBefore?: boolean;
    }
  | {
      id: string;
      kind: "partner";
      title: string;
      agent: AgentProfile;
      isDefault: boolean;
      isSubPartner?: boolean;
      roleHint?: string;
      dividerBefore?: boolean;
    }
  | {
      id: string;
      kind: "background_task";
      title: string;
      action: InlineContextQuickAction;
      dividerBefore?: boolean;
    };

export function ContextPanel() {
  const { tr, locale } = useI18n();
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [defaultAgentId, setDefaultAgentId] = useState<string>("");
  const [playbooks, setPlaybooks] = useState<QuickAction[]>([]);
  const [playbooksLoaded, setPlaybooksLoaded] = useState(false);
  const [microTools, setMicroTools] = useState<ToolRegistryRecord[]>([]);
  const [projects, setProjects] = useState<TaskProject[]>([]);
  const [instantCopied, setInstantCopied] = useState(false);
  const [activeOrgLabel, setActiveOrgLabel] = useState<string>("");
  const [activeOrgId, setActiveOrgId] = useState("");
  const [orgCount, setOrgCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [activeId, setActiveId] = useState<string>();
  const [inlineRun, setInlineRun] = useState<InlineRunState | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [materialTool, setMaterialTool] = useState<string>();
  const [bgTaskComposer, setBgTaskComposer] = useState<BackgroundTaskComposerState | null>(null);
  const bgTaskDraft = useRef<BackgroundTaskComposerState | null>(null);
  const [tweakText, setTweakText] = useState("");

  const panel = useRef<HTMLElement>(null);
  const panelHeader = useRef<HTMLElement>(null);
  const actionList = useRef<HTMLDivElement>(null);
  const actionItems = useRef<HTMLDivElement>(null);
  const inlineBodyRef = useRef<HTMLDivElement>(null);
  const tweakInputRef = useRef<HTMLInputElement>(null);
  const bgTaskInputRef = useRef<HTMLTextAreaElement>(null);
  const passiveHoverEl = useRef<HTMLElement | null>(null);
  const pointer = useRef<MenuPointer | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const activeStreamIdRef = useRef<string | null>(null);
  const pendingRecordRef = useRef<{
    streamId: string;
    promise: Promise<{ agentId?: string; assistantMessageId?: string; channelId?: string } | null>;
  } | null>(null);
  const tweakIme = useImeCompositionGuard();
  const bgTaskIme = useImeCompositionGuard();
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");

  const abortActiveStream = () => {
    const sid = activeStreamIdRef.current;
    if (!sid) return;
    activeStreamIdRef.current = null;
    void invoke("agent_workspace_rpc", {
      method: "context_quick_abort",
      args: { streamId: sid },
    }).catch(() => {});
  };

  const onPassiveKey = useEffectEvent(({ contextId, key }: { contextId: string; key: MenuKey }) => {
    if (contextId === snapshot?.contextId) handleMenuKey(key);
  });
  const onPassivePointer = useEffectEvent((event: MenuPointer) => {
    if (snapshot && event.contextId !== snapshot.contextId) return;
    trackPointer(event);
  });
  const onQuickStream = useEffectEvent((payload: QuickStreamEvent) => {
    if (!payload?.streamId || payload.streamId !== activeStreamIdRef.current) return;
    if (payload.type === "delta" && typeof payload.text === "string") {
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== payload.streamId) return prev;
        return {
          ...prev,
          ...(payload.agentId ? { agentId: payload.agentId } : {}),
          ...(payload.agentName ? { agentName: payload.agentName } : {}),
          status: "streaming",
          output: payload.text!,
          copied: false,
          notice: undefined,
          permissionKind: undefined,
        };
      });
      requestAnimationFrame(() => {
        const el = inlineBodyRef.current;
        if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
          el.scrollTop = el.scrollHeight;
        }
      });
    } else if (payload.type === "done" && typeof payload.text === "string") {
      activeStreamIdRef.current = null;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== payload.streamId) return prev;
        return {
          ...prev,
          ...(payload.agentId ? { agentId: payload.agentId } : {}),
          ...(payload.agentName ? { agentName: payload.agentName } : {}),
          ...(payload.assistantMessageId ? { registeredMessageId: payload.assistantMessageId } : {}),
          ...(payload.channelId ? { registeredChannelId: payload.channelId } : {}),
          status: "done",
          output: payload.text!.trim() || prev.output || tr("未生成可用内容。", "No usable output was generated."),
        };
      });
    } else if (payload.type === "aborted") {
      activeStreamIdRef.current = null;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== payload.streamId) return prev;
        const partial = payload.text?.trim() || prev.output;
        return partial
          ? {
              ...prev,
              ...(payload.agentId ? { agentId: payload.agentId } : {}),
              ...(payload.agentName ? { agentName: payload.agentName } : {}),
              status: "done",
              output: partial,
              notice: tr("已停止生成", "Generation stopped"),
              permissionKind: undefined,
            }
          : null;
      });
    } else if (payload.type === "error") {
      activeStreamIdRef.current = null;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== payload.streamId) return prev;
        return {
          ...prev,
          ...(payload.agentId ? { agentId: payload.agentId } : {}),
          ...(payload.agentName ? { agentName: payload.agentName } : {}),
          status: "error",
          output: payload.error || tr("操作失败，请重试。", "Action failed. Please try again."),
        };
      });
    }
  });

  useEffect(() => {
    let mounted = true;
    const listeners: UnlistenFn[] = [];
    const keep = (unlisten: UnlistenFn) => (mounted ? listeners.push(unlisten) : unlisten());
    const clear = () => {
      abortActiveStream();
      ++generation.current;
      bgTaskDraft.current = null;
      pending.current = false;
      setBusy(false);
      setSnapshot(null);
      setActiveOrgId("");
      setActiveOrgLabel("");
      setAgents([]);
      setProjects([]);
      setPlaybooks([]);
      setPlaybooksLoaded(false);
      setError("");
      setInlineRun(null);
      setBgTaskComposer(null);
      setMaterialTool(undefined);
      setTweakText("");
      setInstantCopied(false);
      pointer.current = null;
      if (passiveHoverEl.current) {
        passiveHoverEl.current.removeAttribute("data-passive-hover");
        passiveHoverEl.current = null;
      }
      setActiveId(undefined);
    };

    async function readContext() {
      clear();
      setLoading(true);
      const request = generation.current;
      const isCurrent = () => mounted && generation.current === request;
      try {
        const next = await invoke<ContextSnapshot | null>("context_snapshot");
        if (!isCurrent() || !next) return;
        setSnapshot(next);
        // An unselected page needs only the browser actions. Selected text
        // also retains the usual selection tools and partner handoff below.
        if (next.browser && !next.selectedText) return;
        const [quickActionList, routingSnap, orgList, toolList] = await Promise.all([
          invoke<QuickAction[]>("agent_workspace_rpc", { method: "quick_actions_list", args: {} }).catch(() => []),
          invoke<ContextRoutingSnapshot>("agent_workspace_rpc", { method: "quick_action_routing_get", args: {} }).catch(() => null),
          invoke<unknown[]>("agent_workspace_rpc", { method: "organizations_list", args: {} }).catch(() => []),
          invoke<ToolRegistryRecord[]>("agent_workspace_rpc", { method: "tools_list", args: {} }).catch(() => []),
        ]);
        if (!isCurrent()) return;
        setAgents(routingSnap?.agents ?? []);
        if (Array.isArray(quickActionList)) {
          setPlaybooks(quickActionList);
          setPlaybooksLoaded(true);
        }
        if (Array.isArray(toolList)) setMicroTools(toolList.filter((t) => t.enabled && t.showInLauncher));
        setProjects(routingSnap?.projects ?? []);
        setDefaultAgentId(routingSnap?.resolvedDefaultAgentId?.trim() || "");
        setActiveOrgLabel(routingSnap?.orgName?.trim() || "");
        setActiveOrgId(routingSnap?.orgId || "");
        setOrgCount(Array.isArray(orgList) ? orgList.length : 0);
      } catch (failure) {
        if (isCurrent()) setError(errorMessage(failure));
      } finally {
        if (isCurrent()) {
          setLoading(false);
          const menu = panel.current;
          if (document.hasFocus() && menu && !menu.contains(document.activeElement)) menu.focus();
        }
      }
    }

    void Promise.all([
      listen("context-opened", () => { void readContext(); }).then(keep),
      listen("context-closed", clear).then(keep),
      listen<{ contextId: string; key: MenuKey }>("context-menu-key", ({ payload }) => onPassiveKey(payload)).then(keep),
      listen<MenuPointer>("context-menu-pointer", ({ payload }) => onPassivePointer(payload)).then(keep),
      listen<QuickStreamEvent>("quick-stream", ({ payload }) => onQuickStream(payload)).then(keep),
    ]).then(() => {
      if (mounted && !document.hidden) return readContext();
    }).catch((failure: unknown) => {
      if (mounted) {
        setLoading(false);
        setError(errorMessage(failure));
      }
    });

    return () => {
      mounted = false;
      abortActiveStream();
      listeners.forEach((unlisten) => unlisten());
    };
  }, []);

  const detected = useMemo(() => {
    if (!snapshot) return { resources: [], fileExtensions: [], summary: "" };
    return detectContextResources(snapshot);
  }, [snapshot, locale]);

  const { defaultAgent } = useMemo(
    () => partitionContextPartners(agents, defaultAgentId),
    [agents, defaultAgentId],
  );

  const matchedDesktopProject = useMemo(() => {
    if (!snapshot || projects.length === 0) return null;
    return matchProjectFromDesktopContext(
      {
        appName: snapshot.appName,
        appId: snapshot.appId,
        windowTitle: snapshot.window?.title,
        pageUrl: snapshot.page?.url,
        pageTitle: snapshot.page?.title,
        selectedFolderPaths: snapshot.selectedFolders?.map((f) => f.path),
      },
      projects,
    );
  }, [projects, snapshot]);

  const activeProjectId = matchedDesktopProject?.project.id ?? null;

  const scopedPlaybooks = useMemo(
    () => selectPlaybooksForFlash(playbooks, projects, {
      activeProjectId,
      appName: snapshot?.appName,
      appId: snapshot?.appId,
      pageUrl: snapshot?.page?.url,
    }),
    [activeProjectId, playbooks, projects, snapshot?.appId, snapshot?.appName, snapshot?.page?.url],
  );

  const inlineActions = useMemo(
    () => (snapshot
      ? selectInlineContextActions(detected.resources, snapshot.selectedText, {
          hasImage: Boolean(snapshot.selectedImage),
          hasFiles: Boolean(snapshot.selectedFiles?.length),
          hasFolders: Boolean(snapshot.selectedFolders?.length),
          fileExtensions: detected.fileExtensions,
          playbooks: scopedPlaybooks,
          strictBuiltins: playbooksLoaded,
          activeProjectId,
          appName: snapshot.appName,
          appId: snapshot.appId,
          pageUrl: snapshot.page?.url,
        })
      : []),
    [activeProjectId, detected.fileExtensions, detected.resources, snapshot, scopedPlaybooks, playbooksLoaded, locale],
  );
  const shortcutActions = useMemo(
    () => inlineActions.filter((a) => a.kind === "inline_ai" || a.kind === "playbook_ai" || a.kind === "local_transform"),
    [inlineActions],
  );
  const backgroundTaskAction = useMemo(
    () => inlineActions.find((a) => a.kind === "background_task") ?? null,
    [inlineActions],
  );

  // 0-Token Instant Local Detection on highlighted text (color / math / timestamp / JSON)
  const instantSuggestion = useMemo(() => {
    const raw = snapshot?.selectedText?.trim();
    if (!raw) return null;
    const hit = inspectClipboardPreview({ sequence: 0, kind: "text", text: raw });
    if (hit && (hit.kind === "color" || hit.kind === "math" || hit.kind === "timestamp" || hit.kind === "json") && hit.copyText) {
      return hit;
    }
    return null;
  }, [snapshot?.selectedText, locale]);

  // 0-Token A2UI Triggers (content-aware: JSON / URL / QR screenshot / Diff across installed tools)
  const builtinToolTriggers = useMemo(() => {
    if (!snapshot) return [];
    return matchBuiltinContextToolTriggers({
      selectedText: snapshot.selectedText,
      hasImage: Boolean(snapshot.selectedImage),
      tools: microTools,
    });
  }, [microTools, snapshot, locale]);

  const toolMaterials = useMemo<MaterialItem[]>(() => {
    if (!snapshot) return [];
    const { contextId, selectedFiles, selectedImage, selectedText } = snapshot;
    const items: MaterialItem[] = (selectedFiles ?? []).map(({ id, name, type, size }) => ({ id, name, type, size, contextId }));
    if (selectedImage && !(snapshot.appId === "com.apple.finder" && items.length)) {
      items.push({ id: selectedImage.id, name: selectedImage.name, type: selectedImage.type, contextId });
    }
    if (!items.length && !snapshot.selectedFolders?.length && selectedText?.trim()) {
      items.push({ id: "selection", name: tr("选中文本.txt", "selection.txt"), selectedText });
    }
    return items;
  }, [snapshot, tr]);

  // Match installed tools to the selected content.
  const matchedMicroTools = useMemo(() => {
    if (!snapshot || microTools.length === 0) return [];
    const customTools = selectToolsForContextPanel(microTools, {
      appName: snapshot.appName,
      appId: snapshot.appId,
      pageUrl: snapshot.page?.url,
    }).filter((t) => t.sourceKind !== "builtin");
    if (customTools.length === 0) return [];
    const hasText = Boolean(snapshot.selectedText?.trim());
    const hasFiles = Boolean(snapshot.selectedFiles?.length);
    const hasFolders = Boolean(snapshot.selectedFolders?.length);
    const textLower = (snapshot.selectedText ?? "").toLowerCase();
    const ranking = recommendCapabilities({ question: "", tools: customTools, materials: toolMaterials,
      appId: snapshot.appId, appName: snapshot.appName, url: snapshot.page?.url });
    const scores = new Map(ranking.map(entry => [entry.id, entry.score]));
    return customTools.filter((tool) => {
      if (tool.contextRules?.enabled === false) return false;
      if (tool.contextRules?.resources?.length) {
        if (!tool.contextRules.resources.some((r) => detected.resources.includes(r))) return false;
      }
      if (tool.contextRules?.keywords?.length && hasText) {
        if (!tool.contextRules.keywords.some((kw) => textLower.includes(kw.toLowerCase()))) return false;
      }
      if (tool.materialInput) return matchesMaterials(tool, toolMaterials);
      if (!hasText && !hasFiles && !hasFolders) return false;
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
      const keys = Object.keys(props);
      if (keys.length === 0) return hasText;
      if (hasText && keys.some((k) => /^(?:text|input|content|json|code|query|raw|source)$/i.test(k) || props[k]?.type === "string")) {
        return true;
      }
      if ((hasFiles || hasFolders) && keys.some((k) => /^(?:path|filepath|file|dir|folder)$/i.test(k))) {
        return true;
      }
      return false;
    }).sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0)
      || Number(!!b.materialInput) - Number(!!a.materialInput));
  }, [detected.resources, microTools, snapshot, toolMaterials]);

  const menuItems = useMemo<UnifiedContextMenuItem[]>(() => {
    const items: UnifiedContextMenuItem[] = [];
    const browserItems: UnifiedContextMenuItem[] = snapshot?.browser
      ? browserActions(snapshot.browser, Boolean(snapshot.selectedText), tr)
        .map((item) => ({ ...item, kind: "browser", id: "browser:" + item.action }))
      : [];
    if (browserItems.length && !snapshot?.selectedText) return browserItems;
    const matchedProj = matchedDesktopProject?.project;

    // 1) Unified quick shortcuts (matched space shortcuts first, then built-in + global custom)
    shortcutActions.forEach((act, idx) => {
      const isMatchedProjectShortcut = Boolean(matchedProj && act.playbook?.projectId === matchedProj.id);
      items.push({
        id: act.id,
        kind: "shortcut",
        title: act.label,
        action: act,
        ...(idx < 4 ? { shortcutIndex: idx } : {}),
        ...(isMatchedProjectShortcut && matchedProj ? { projectBadge: { name: matchedProj.name, color: matchedProj.color } } : {}),
      });
    });

    // 2) Instant local copy & matching local tools
    let toolSectionStarted = false;
    const markToolDivider = () => {
      if (toolSectionStarted) return false;
      toolSectionStarted = true;
      return items.length > 0;
    };
    if (instantSuggestion?.copyText) {
      items.push({
        id: "instant:local-copy",
        kind: "instant_copy",
        title: instantSuggestion.title,
        copyText: instantSuggestion.copyText,
        ...(instantSuggestion.swatch ? { swatch: instantSuggestion.swatch } : {}),
        dividerBefore: markToolDivider(),
      });
    }
    for (const trigger of builtinToolTriggers) {
      items.push({
        id: trigger.id,
        kind: "builtin_tool",
        title: trigger.label,
        trigger,
        dividerBefore: markToolDivider(),
      });
    }
    for (const tool of matchedMicroTools.slice(0, 3)) {
      items.push({
        id: `microtool:${tool.id}`,
        kind: "micro_tool",
        title: tool.title,
        tool,
        dividerBefore: markToolDivider(),
      });
    }

    // 3) Single partner + Background task
    let partnerSectionStarted = false;
    const markPartnerDivider = () => {
      if (partnerSectionStarted) return false;
      partnerSectionStarted = true;
      return items.length > 0;
    };
    if (detected.resources.length > 0 && defaultAgent) {
      items.push({
        id: `ctx-agent:${defaultAgent.id}`,
        kind: "partner",
        title: tr("交给 {name}", "Send to {name}", { name: defaultAgent.name }),
        agent: defaultAgent,
        isDefault: true,
        dividerBefore: markPartnerDivider(),
      });
    }
    if (backgroundTaskAction && !loading) {
      items.push({
        id: backgroundTaskAction.id,
        kind: "background_task",
        title: tr("转为后台任务", "Run as Background Task"),
        action: backgroundTaskAction,
        dividerBefore: markPartnerDivider(),
      });
    }

    if (browserItems.length && items.length) items[0].dividerBefore = true;
    return browserItems.concat(items);
  }, [
    snapshot,
    shortcutActions,
    defaultAgent,
    instantSuggestion,
    builtinToolTriggers,
    matchedMicroTools,
    matchedDesktopProject,
    detected.resources.length,
    backgroundTaskAction,
    loading,
    tr,
  ]);

  const activePartners = useMemo(
    () => (defaultAgent ? [defaultAgent] : []),
    [defaultAgent],
  );
  const materials = useMemo(
    () => (snapshot ? backgroundTaskMaterials(snapshot) : []),
    [snapshot, locale],
  );
  const destination = resolveTaskDestination({
    orgId: activeOrgId,
    projects, agents: activePartners,
    selection: { projectId: bgTaskComposer?.projectId },
    selectedAgentId: bgTaskComposer?.ownerAgentId,
    defaultAgentId: defaultAgent?.id,
  });
  const { summary: materialSummary, count: materialCount, overflow: materialOverflow } =
    backgroundTaskSelection(materials, bgTaskComposer?.excluded ?? []);
  const included = snapshot && bgTaskComposer ? selectTaskMaterials(snapshot, bgTaskComposer.excluded) : null;
  const includedItems: MaterialItem[] = included ? [
    ...toolMaterials.filter(item => item.id === included.selectedImage?.id || included.selectedFiles?.some(f => f.id === item.id)),
    ...(included.selectedText?.trim() ? [{ id: "selection", name: tr("选中文本.txt", "selection.txt"), selectedText: included.selectedText }] : []),
  ] : [];
  const inDetailView = Boolean(inlineRun || bgTaskComposer || materialTool);

  const choices = useMemo(() => menuItems.map((m) => m.id), [menuItems]);
  const count = choices.length;
  const active = choices.indexOf(activeId ?? "");
  const enterTarget = Math.max(0, active);

  const lastHeightSyncSigRef = useRef("");
  const pointerRafRef = useRef(0);

  useLayoutEffect(() => {
    if (!snapshot) return;
    lastHeightSyncSigRef.current = "";
    const resize = (height: number | null, actionBounds: number[] | null) => {
      const sig = `${snapshot.contextId}|${height ?? ""}|${actionBounds ? actionBounds.map((n) => Math.round(n)).join(",") : ""}`;
      if (sig === lastHeightSyncSigRef.current) return;
      lastHeightSyncSigRef.current = sig;
      void invoke("set_context_panel_height", { contextId: snapshot.contextId, height, actionBounds }).catch(() => {});
    };
    const menu = panel.current;
    if (!menu) return;

    const fit = () => {
      const list = actionList.current;
      const items = actionItems.current;
      let bounds: number[] | null = null;
      if (inDetailView) {
        bounds = [8, 8, Math.max(0, menu.clientWidth - 16), Math.max(0, menu.clientHeight - 16)];
      } else if (list && items) {
        list.toggleAttribute("data-overlay-scrollbar", list.scrollHeight > list.clientHeight && list.clientWidth === list.offsetWidth);
        if (items.querySelector("button[data-choice]:enabled")) {
          const menuRect = menu.getBoundingClientRect();
          const r = list.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            bounds = [r.left - menuRect.left, r.top - menuRect.top, r.width, r.height];
          }
        }
      }
      if (menu.offsetHeight > 0) resize(menu.offsetHeight, bounds);
    };
    fit();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        fit();
      });
    });
    observer.observe(menu);
    if (panelHeader.current) observer.observe(panelHeader.current);
    if (actionList.current) observer.observe(actionList.current);
    if (actionItems.current) observer.observe(actionItems.current);
    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [
    snapshot,
    busy,
    menuItems.length,
    loading,
    inDetailView,
    inlineRun?.status,
    bgTaskComposer?.error,
    bgTaskComposer?.submitting,
  ]);

  function setPassiveHoverTarget(next: HTMLElement | null) {
    if (passiveHoverEl.current === next) return;
    if (passiveHoverEl.current) {
      passiveHoverEl.current.removeAttribute("data-passive-hover");
    }
    if (next) {
      next.setAttribute("data-passive-hover", "true");
    }
    passiveHoverEl.current = next;
  }

  function syncPointerChoice() {
    const last = pointer.current;
    if (!last || last.contextId !== snapshot?.contextId || !panel.current) {
      setPassiveHoverTarget(null);
      return;
    }
    const pos = last.position;
    const hit = pos ? document.elementFromPoint(pos.x, pos.y) : null;
    if (inDetailView) {
      setActiveId(undefined);
      const btn = hit?.closest<HTMLButtonElement>("button:enabled");
      setPassiveHoverTarget(btn && panel.current.contains(btn) ? btn : null);
      return;
    }
    const toggleBtn = hit?.closest<HTMLButtonElement>("button.context-partner-toggle:enabled");
    if (toggleBtn && panel.current.contains(toggleBtn)) {
      setPassiveHoverTarget(toggleBtn);
      setActiveId(undefined);
      return;
    }
    setPassiveHoverTarget(null);
    const row = hit?.closest<HTMLButtonElement>("button[data-choice]:enabled");
    const choice = row && panel.current.contains(row) ? row.dataset.choice : undefined;
    setActiveId(choice);
  }

  function trackPointer(event: MenuPointer) {
    pointer.current = event;
    if (pointerRafRef.current === 0) {
      pointerRafRef.current = requestAnimationFrame(() => {
        pointerRafRef.current = 0;
        refreshPointerChoice();
      });
    }
  }

  useEffect(() => () => {
    if (pointerRafRef.current !== 0) {
      cancelAnimationFrame(pointerRafRef.current);
      pointerRafRef.current = 0;
    }
  }, []);

  const refreshPointerChoice = useEffectEvent(syncPointerChoice);
  useLayoutEffect(() => {
    refreshPointerChoice();
  }, [snapshot, menuItems, busy, inDetailView]);

  function focusChoice(id: string) {
    pointer.current = null;
    setActiveId(id);
  }

  function transfer(target: ContextHandoffTarget) {
    return invoke<void>("open_context_in_launcher", { contextId: snapshot?.contextId, target });
  }

  function handoffToAgent(agent: AgentProfile, _draftOnly = false) {
    if (pending.current || !snapshot) return;
    if ((snapshot.selectedFiles?.length ?? 0) > 6) {
      setError(tr("对话最多接收 6 个附件，请减少所选文件或用工具打开。", "Chat accepts up to 6 files. Select fewer or open with a tool."));
      return;
    }
    pending.current = true;
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    setBusy(true);
    setError("");
    void transfer({
      kind: "agent",
      agentId: agent.id,
      sendImmediately: false,
    }).catch((failure: unknown) => {
      if (isCurrent()) setError(errorMessage(failure));
    }).finally(() => {
      if (isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    });
  }

  function executeMenuItem(item: UnifiedContextMenuItem, draftOnly = false) {
    if (busy || pending.current) return;
    switch (item.kind) {
      case "browser": {
        if (!snapshot?.browser) return;
        const request = generation.current;
        pending.current = true;
        void invoke("context_browser_action", { contextId: snapshot.contextId, action: item.action })
          .catch((failure) => {
            if (generation.current === request) {
              pending.current = false;
              setError(errorMessage(failure));
            }
          });
        break;
      }
      case "shortcut":
        void runInlineAction(item.action);
        break;
      case "background_task":
        openBackgroundTaskComposer(item.action);
        break;
      case "instant_copy":
        void invoke("copy_text", { text: item.copyText })
          .then(() => {
            setInstantCopied(true);
            window.setTimeout(() => setInstantCopied(false), 1200);
          })
          .catch(() => {});
        break;
      case "builtin_tool":
        void runBuiltinContextTrigger(item.trigger);
        break;
      case "micro_tool":
        void runContextMicroTool(item.tool);
        break;
      case "partner":
        handoffToAgent(item.agent, draftOnly);
        break;
    }
  }

  function activate(index: number, draftOnly = false) {
    const item = menuItems[index];
    if (!item) return;
    executeMenuItem(item, draftOnly);
  }

  async function runBuiltinContextTrigger(trigger: BuiltinContextToolTrigger) {
    if (!snapshot) return;
    setError("");
    try {
      if (trigger.kind === "qr_decode") {
        const img = snapshot.selectedImage;
        if (!img) return;
        const raw = await invoke<ArrayBuffer>("context_image", { id: img.id });
        const bytes = new Uint8Array(raw).slice(0, 12 * 1024 * 1024);
        await openPinnedToolWindow({
          toolId: trigger.toolId,
          title: trigger.label,
          initialInput: {
            mode: "decode",
            imageBase64: bytesToBase64(bytes),
            imageMime: img.type || "image/png",
            imageName: img.name || tr("闪派截图.png", "quick-dispatch-screenshot.png"),
          },
        });
      } else {
        await openPinnedToolWindow({
          toolId: trigger.toolId,
          initialInput: trigger.initialInput,
        });
      }
      dismiss();
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function runContextMicroTool(tool: ToolRegistryRecord) {
    if (!snapshot) return;
    if (tool.materialInput) {
      setMaterialTool(tool.id);
      void invoke("focus_context_detail", { contextId: snapshot.contextId }).catch(() => {});
      return;
    }
    const selectedText = snapshot.selectedText?.trim() ?? "";
    const firstFile = snapshot.selectedFiles?.[0];
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
    const input: Record<string, unknown> = {};
    const textKey = Object.keys(props).find((k) => /^(?:text|input|content|json|code|query|raw|source)$/i.test(k))
      ?? Object.keys(props).find((k) => props[k]?.type === "string");
    if (selectedText) {
      if (textKey) input[textKey] = selectedText;
      else input.text = selectedText;
    }
    if (firstFile?.name) {
      input.fileName = firstFile.name;
    }
    if (toolSupportsA2UIPanel(tool)) {
      setError("");
      try {
        await openPinnedToolWindow({
          toolId: tool.id,
          title: tool.title,
          initialInput: input,
        });
        dismiss();
      } catch (failure) {
        setError(errorMessage(failure));
      }
      return;
    }

    abortActiveStream();
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    const streamId = crypto.randomUUID();
    const syntheticAction: InlineContextQuickAction = {
      id: `microtool:${tool.id}`,
      label: tool.title,
      kind: "inline_ai",
      replaceable: Boolean(selectedText),
    };
    setError("");
    setTweakText("");
    void invoke("focus_context_detail", { contextId: snapshot.contextId }).catch(() => {});
    setInlineRun({
      action: syntheticAction,
      streamId,
      agentName: tr("本地小工具", "Local Micro-Tool"),
      status: "running",
      output: "",
      history: [],
    });

    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: tool.id,
          input,
          actor: "human",
        },
      });
      if (!isCurrent()) return;
      const rendered = typeof res.output === "string"
        ? res.output
        : JSON.stringify(res.output, null, 2);
      setInlineRun({
        action: syntheticAction,
        streamId,
        agentName: `0 Token · ${res.durationMs}ms`,
        status: "done",
        output: rendered?.trim() || tr("执行完成（无文本输出）。", "Completed (no text output)."),
        history: [],
      });
    } catch (failure) {
      if (!isCurrent()) return;
      setInlineRun({
        action: syntheticAction,
        streamId,
        agentName: tr("0 Token · 本地小工具", "0 Token · Local Micro-Tool"),
        status: "error",
        output: errorMessage(failure),
        history: [],
      });
    }
  }

  function openBackgroundTaskComposer(action: InlineContextQuickAction) {
    if (!snapshot) return;
    const selectedText = snapshot.selectedText?.trim() ?? "";
    const hasImage = Boolean(snapshot.selectedImage);
    const hasFiles = Boolean(snapshot.selectedFiles?.length);
    const hasFolders = Boolean(snapshot.selectedFolders?.length);
    if (!selectedText && !hasImage && !hasFiles && !hasFolders) return;

    abortActiveStream();
    setError("");
    setTweakText("");
    setInlineRun(null);
    setBgTaskComposer(bgTaskDraft.current ?? {
      action,
      instruction: "",
      projectId: activeProjectId ?? "",
      excluded: [],
      submitting: false,
      error: "",
    });
    requestAnimationFrame(() => bgTaskInputRef.current?.focus());
    void invoke("focus_context_detail", { contextId: snapshot.contextId })
      .then(() => {
        requestAnimationFrame(() => bgTaskInputRef.current?.focus());
      })
      .catch(() => {});
  }

  function leaveBackgroundTask() {
    if (!bgTaskComposer || bgTaskComposer.submitting) return;
    bgTaskDraft.current = { ...bgTaskComposer, error: "" };
    setBgTaskComposer(null);
  }

  async function submitBackgroundTask() {
    if (reviewing || !snapshot || !bgTaskComposer || bgTaskComposer.submitting || destination.error || materialOverflow) return;
    const payload = buildBackgroundTaskPayload({
      instruction: bgTaskComposer.instruction,
      snapshot,
      ownerAgentId: destination.agent?.id,
      projectId: destination.projectId,
      excluded: bgTaskComposer.excluded,
    });
    if (!payload) {
      bgTaskInputRef.current?.focus();
      return;
    }

    const request = generation.current;
    const isCurrent = () => generation.current === request;
    const action = bgTaskComposer.action;
    setBgTaskComposer((prev) => (prev ? { ...prev, submitting: true, error: "" } : prev));
    try {
      const created = await invoke<{ id?: string; task?: { id?: string } }>("agent_workspace_rpc", {
        method: "matter_create",
        args: {
          requestId: crypto.randomUUID(),
          contextId: payload.contextId,
          ...(activeOrgId ? { orgId: activeOrgId } : {}),
          ...(payload.projectId ? { projectId: payload.projectId } : {}),
          title: payload.title,
          autoTitle: true,
          text: payload.text,
          ...(payload.ownerAgentId ? { ownerAgentId: payload.ownerAgentId } : {}),
          ...(payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
        },
      });
      if (!isCurrent()) return;
      const createdTaskId = created?.id ?? created?.task?.id;
      const ownerName = (payload.ownerAgentId ? agents.find((a) => a.id === payload.ownerAgentId)?.name : undefined)
        ?? defaultAgent?.name
        ?? tr("伙伴", "Partner");
      bgTaskDraft.current = null;
      setBgTaskComposer(null);
      setInlineRun({
        action,
        streamId: crypto.randomUUID(),
        agentName: ownerName,
        ...(createdTaskId ? { createdTaskId } : {}),
        status: "done",
        history: [],
        output: tr(
          "已将「{title}」交给{owner}。{summary}",
          "Assigned “{title}” to {owner}. {summary}",
          { title: payload.title, owner: ownerName, summary: [destination.project?.name, materialSummary].filter(Boolean).join(" · ") },
        ),
      });
    } catch (failure) {
      if (!isCurrent()) return;
      setBgTaskComposer((prev) => (prev ? { ...prev, submitting: false, error: errorMessage(failure) } : prev));
    }
  }

  async function runInlineAction(action: InlineContextQuickAction, opts?: { forceAi?: boolean }) {
    if (!snapshot) return;
    if (action.kind === "background_task") {
      openBackgroundTaskComposer(action);
      return;
    }
    const selectedText = snapshot.selectedText?.trim() ?? "";
    const hasImage = Boolean(snapshot.selectedImage);
    const hasFiles = Boolean(snapshot.selectedFiles?.length);
    const hasFolders = Boolean(snapshot.selectedFolders?.length);
    if (!selectedText && !hasImage && !hasFiles && !hasFolders) return;

    // 1. 0-Token local text transform (`transform_copy` shortcuts)
    if (action.kind === "local_transform" && action.playbook?.transform) {
      abortActiveStream();
      setError("");
      setTweakText("");
      setBgTaskComposer(null);
      void invoke("focus_context_detail", { contextId: snapshot.contextId }).catch(() => {});
      const streamId = crypto.randomUUID();
      try {
        const { output, feedback } = runQuickTransform(action.playbook.transform, snapshot.selectedText ?? "");
        void invoke("copy_text", { text: output }).catch(() => {});
        setInlineRun({
          action,
          streamId,
          agentName: tr("0 Token · 本地直出", "0 Token · Local"),
          status: "done",
          output,
          copied: true,
          notice: feedback,
          history: [],
        });
      } catch (failure) {
        setInlineRun({
          action,
          streamId,
          agentName: tr("0 Token · 本地直出", "0 Token · Local"),
          status: "error",
          output: errorMessage(failure),
          history: [],
        });
      }
      return;
    }

    // 2. Full-Harness dispatch for user shortcuts configured as background tasks (`defaultMode === "task"`)
    if (action.kind === "playbook_ai" && action.playbook?.defaultMode === "task") {
      abortActiveStream();
      const request = generation.current;
      const isCurrent = () => generation.current === request;
      const streamId = crypto.randomUUID();
      setError("");
      setTweakText("");
      setBgTaskComposer(null);
      void invoke("focus_context_detail", { contextId: snapshot.contextId }).catch(() => {});
      const renderedInstruction = action.playbook.promptTemplate
        ? renderPlaybookPrompt(action.playbook.promptTemplate, selectedText)
        : action.label;
      const targetProjectId = action.playbook.projectId ?? activeProjectId ?? undefined;
      const payload = buildBackgroundTaskPayload({
        instruction: renderedInstruction,
        snapshot,
        ownerAgentId: defaultAgent?.id,
        projectId: targetProjectId,
        excluded: [],
      });
      if (!payload) return;
      const taskAction: InlineContextQuickAction = { ...action, kind: "background_task", replaceable: false };
      setInlineRun({
        action: taskAction,
        streamId,
        agentName: defaultAgent?.name,
        status: "running",
        output: "",
        history: [],
      });
      try {
        const created = await invoke<{ id?: string; task?: { id?: string } }>("agent_workspace_rpc", {
          method: "matter_create",
          args: {
            requestId: crypto.randomUUID(),
            contextId: payload.contextId,
            ...(activeOrgId ? { orgId: activeOrgId } : {}),
            ...(payload.projectId ? { projectId: payload.projectId } : {}),
            title: action.label || payload.title,
            autoTitle: true,
            text: payload.text,
            ...(payload.ownerAgentId ? { ownerAgentId: payload.ownerAgentId } : {}),
            ...(payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
          },
        });
        if (!isCurrent()) return;
        const createdTaskId = created?.id ?? created?.task?.id;
        const ownerName = defaultAgent?.name ?? tr("伙伴", "Partner");
        const projectName = targetProjectId
          ? projects.find((p) => p.id === targetProjectId)?.name
          : undefined;
        setInlineRun({
          action: taskAction,
          streamId,
          agentName: ownerName,
          ...(createdTaskId ? { createdTaskId } : {}),
          status: "done",
          history: [],
          output: tr(
            "已将「{title}」交给{owner}。{summary}",
            "Assigned “{title}” to {owner}. {summary}",
            { title: action.label || payload.title, owner: ownerName, summary: projectName ?? "" },
          ),
        });
      } catch (failure) {
        if (!isCurrent()) return;
        setInlineRun({
          action: taskAction,
          streamId,
          status: "error",
          output: errorMessage(failure),
          history: [],
        });
      }
      return;
    }

    abortActiveStream();
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    const streamId = crypto.randomUUID();

    setError("");
    setTweakText("");
    setBgTaskComposer(null);
    void invoke("focus_context_detail", { contextId: snapshot.contextId }).catch(() => {});

    const customPrompt = action.kind === "playbook_ai" && action.playbook?.promptTemplate
      ? renderPlaybookPrompt(action.playbook.promptTemplate, selectedText)
      : undefined;

    activeStreamIdRef.current = streamId;
    setInlineRun({
      action,
      streamId,
      status: "running",
      output: "",
      customPrompt,
      history: [],
    });

    // 3. 0-Token on-device Vision OCR fast path for untouched built-in `ocr_image` on macOS
    const canTryLocalOcr = !opts?.forceAi
      && action.id === "ocr_image"
      && !customPrompt
      && (!action.playbook || action.playbook.createdAt === action.playbook.updatedAt);
    if (canTryLocalOcr) {
      const localOcr = await invoke<{ supported: boolean; text: string }>("quick_ocr_image", {
        contextId: snapshot.contextId,
      }).catch(() => null);
      if (!isCurrent() || activeStreamIdRef.current !== streamId) return;
      if (localOcr?.supported && localOcr.text.trim()) {
        const ocrText = localOcr.text.trim();
        activeStreamIdRef.current = null;
        setInlineRun((prev) => {
          if (!prev || prev.streamId !== streamId) return prev;
          return {
            ...prev,
            agentName: tr("本机识别", "On-device OCR"),
            status: "done",
            output: ocrText,
            usedLocalOcr: true,
          };
        });
        const recordPromise = invoke<{
          recorded?: boolean;
          agentId?: string;
          assistantMessageId?: string;
          channelId?: string;
        }>("agent_workspace_rpc", {
          method: "context_quick_record",
          args: {
            contextId: snapshot.contextId,
            actionId: "ocr_image",
            actionLabel: action.label,
            result: ocrText,
            runtimeKind: "local_ocr",
            ...(snapshot.appName ? { appName: snapshot.appName } : {}),
          },
        })
          .then((rec) => {
            if (!isCurrent() || !rec?.assistantMessageId) return null;
            setInlineRun((prev) => {
              if (!prev || prev.streamId !== streamId) return prev;
              return {
                ...prev,
                ...(rec.agentId ? { agentId: rec.agentId } : {}),
                registeredMessageId: rec.assistantMessageId,
                ...(rec.channelId ? { registeredChannelId: rec.channelId } : {}),
              };
            });
            return rec;
          })
          .catch(() => null)
          .finally(() => {
            if (pendingRecordRef.current?.streamId === streamId) {
              pendingRecordRef.current = null;
            }
          });
        pendingRecordRef.current = { streamId, promise: recordPromise };
        return;
      }
    }

    try {
      const res = await invoke<{
        result: string;
        aborted?: boolean;
        agentId?: string;
        agentName?: string;
        assistantMessageId?: string;
        channelId?: string;
      }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          streamId,
          contextId: snapshot.contextId,
          actionId: action.kind === "playbook_ai" ? "playbook" : action.id,
          actionLabel: action.label,
          ...(selectedText ? { text: selectedText } : {}),
          ...(customPrompt ? { customPrompt } : {}),
          ...(snapshot.appName ? { appName: snapshot.appName } : {}),
        },
      });
      if (!isCurrent()) return;
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      if (res?.aborted) return;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== streamId) return prev;
        return {
          ...prev,
          ...(res?.agentId ? { agentId: res.agentId } : {}),
          ...(res?.agentName ? { agentName: res.agentName } : {}),
          ...(res?.assistantMessageId ? { registeredMessageId: res.assistantMessageId } : {}),
          ...(res?.channelId ? { registeredChannelId: res.channelId } : {}),
          status: "done",
          output: res?.result?.trim() || prev.output || tr("未生成可用内容。", "No usable output was generated."),
        };
      });
    } catch (failure) {
      if (!isCurrent()) return;
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== streamId) return prev;
        return {
          ...prev,
          status: "error",
          output: errorMessage(failure),
        };
      });
    }
  }

  async function runInlineTweak(instructionRaw: string) {
    const instruction = instructionRaw.trim();
    if (!snapshot || !inlineRun || !instruction || inlineRun.status === "running" || inlineRun.status === "streaming") {
      return;
    }
    const previousOutput = inlineRun.output.trim();
    if (!previousOutput) return;

    abortActiveStream();
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    const streamId = crypto.randomUUID();
    const nextHistory: InlineRunHistoryTurn[] = [
      ...inlineRun.history,
      { role: "assistant", content: previousOutput },
    ];
    const selectedText = snapshot.selectedText?.trim() ?? "";

    let priorRegisteredMessageId = inlineRun.registeredMessageId;
    let priorAgentId = inlineRun.agentId;
    if (!priorRegisteredMessageId && pendingRecordRef.current?.streamId === inlineRun.streamId) {
      const settled = await pendingRecordRef.current.promise.catch(() => null);
      if (!isCurrent()) return;
      if (settled?.assistantMessageId) priorRegisteredMessageId = settled.assistantMessageId;
      if (!priorAgentId && settled?.agentId) priorAgentId = settled.agentId;
    }

    setError("");
    setTweakText("");
    activeStreamIdRef.current = streamId;
    setInlineRun({
      ...inlineRun,
      streamId,
      ...(priorAgentId ? { agentId: priorAgentId } : {}),
      registeredMessageId: undefined,
      registeredChannelId: undefined,
      status: "running",
      output: "",
      history: nextHistory,
      copied: false,
      notice: tr("按「{instruction}」微调中…", "Refining with \"{instruction}\"…", { instruction: instruction.slice(0, 16) }),
      permissionKind: undefined,
    });

    try {
      const res = await invoke<{
        result: string;
        aborted?: boolean;
        agentId?: string;
        agentName?: string;
        assistantMessageId?: string;
        channelId?: string;
      }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          streamId,
          contextId: snapshot.contextId,
          actionId: inlineRun.action.kind === "playbook_ai" ? "playbook" : inlineRun.action.id,
          actionLabel: inlineRun.action.label,
          ...(priorAgentId ? { agentId: priorAgentId } : {}),
          ...(selectedText ? { text: selectedText } : {}),
          ...(inlineRun.customPrompt ? { customPrompt: inlineRun.customPrompt } : {}),
          ...(snapshot.appName ? { appName: snapshot.appName } : {}),
          followUp: {
            previousOutput,
            instruction,
            history: nextHistory,
            ...(priorRegisteredMessageId ? { replyToMessageId: priorRegisteredMessageId } : {}),
          },
        },
      });
      if (!isCurrent()) return;
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      if (res?.aborted) return;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== streamId) return prev;
        return {
          ...prev,
          ...(res?.agentId ? { agentId: res.agentId } : {}),
          ...(res?.agentName ? { agentName: res.agentName } : {}),
          ...(res?.assistantMessageId ? { registeredMessageId: res.assistantMessageId } : {}),
          ...(res?.channelId ? { registeredChannelId: res.channelId } : {}),
          status: "done",
          output: res?.result?.trim() || prev.output || tr("未生成可用内容。", "No usable output was generated."),
          history: [...nextHistory, { role: "user", content: instruction }],
          notice: undefined,
          permissionKind: undefined,
        };
      });
    } catch (failure) {
      if (!isCurrent()) return;
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      setInlineRun((prev) => {
        if (!prev || prev.streamId !== streamId) return prev;
        return {
          ...prev,
          status: "error",
          output: errorMessage(failure),
          notice: undefined,
          permissionKind: undefined,
        };
      });
    }
  }

  async function handleCopyInlineResult() {
    if (!inlineRun?.output) return;
    try {
      await invoke("copy_text", { text: inlineRun.output });
      setInlineRun((prev) => (prev ? { ...prev, copied: true, notice: tr("已复制到剪贴板", "Copied to clipboard"), permissionKind: undefined } : prev));
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function handleReplaceSelection() {
    if (!inlineRun?.output) return;
    if (!caps.replaceSelection) {
      try {
        await invoke("copy_text", { text: inlineRun.output });
        setInlineRun((prev) => (prev ? { ...prev, copied: true, notice: tr("已复制到剪贴板，请直接粘贴替换", "Copied to clipboard — paste to replace"), permissionKind: undefined } : prev));
      } catch (failure) {
        setError(errorMessage(failure));
      }
      return;
    }
    try {
      const pasted = await invoke<boolean>("context_replace_selection", { text: inlineRun.output });
      if (!pasted && isMac) {
        setInlineRun((prev) => (
          prev
            ? {
                ...prev,
                copied: true,
                notice: tr("已复制（开启辅助功能权限可自动替换）", "Copied (enable Accessibility permission to auto-replace)"),
                permissionKind: "accessibility",
              }
            : prev
        ));
      }
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function handleContinueInDesk() {
    if (!inlineRun || !snapshot) return;
    abortActiveStream();
    let registeredMessageId = inlineRun.registeredMessageId;
    let registeredChannelId = inlineRun.registeredChannelId;
    let agentId = inlineRun.agentId;
    if (!registeredMessageId && pendingRecordRef.current?.streamId === inlineRun.streamId) {
      const settled = await pendingRecordRef.current.promise.catch(() => null);
      if (settled?.assistantMessageId) registeredMessageId = settled.assistantMessageId;
      if (settled?.channelId) registeredChannelId = settled.channelId;
      if (!agentId && settled?.agentId) agentId = settled.agentId;
    }
    if (registeredMessageId && registeredChannelId) {
      const excerpt = inlineRun.output.trim().replace(/\s+/g, " ").slice(0, 240);
      void invoke("agent_workspace_open", {
        target: {
          section: "chat",
          channelId: registeredChannelId,
          ...(agentId ? { agentId } : {}),
          replyTo: {
            id: registeredMessageId,
            role: "assistant",
            excerpt: excerpt || inlineRun.action.label,
          },
        },
      })
        .then(() => dismiss())
        .catch((failure) => setError(errorMessage(failure)));
      return;
    }
    const orig = snapshot.selectedText?.trim()
      ? tr("\n\n【原文】\n{text}", "\n\n[Original]\n{text}", { text: snapshot.selectedText })
      : "";
    const promptText = tr(
      "刚才通过「{label}」处理了当前内容，请继续帮我深化或完善：{orig}\n\n【当前结果】\n{output}",
      "I just processed this content with \"{label}\". Please help me refine or expand on it:{orig}\n\n[Current Result]\n{output}",
      { label: inlineRun.action.label, orig, output: inlineRun.output },
    );
    void transfer({
      kind: "agent",
      promptText,
      sendImmediately: false,
    }).catch((failure) => setError(errorMessage(failure)));
  }

  function dismiss() {
    abortActiveStream();
    void invoke("dismiss_context").catch((failure: unknown) => { setError(errorMessage(failure)); });
  }

  function handleMenuKey(key: MenuKey, repeat = false) {
    if (key === "Escape") {
      if (!repeat) {
        if (materialTool) {
          setMaterialTool(undefined);
        } else if (bgTaskComposer) {
          leaveBackgroundTask();
        } else if (inlineRun) {
          if (inlineRun.status === "running" || inlineRun.status === "streaming") {
            abortActiveStream();
          } else {
            setInlineRun(null);
            setTweakText("");
          }
        } else {
          dismiss();
        }
      }
      return true;
    }
    if (inDetailView) return false;
    if (key === "ArrowDown" || key === "ArrowUp") {
      if (!count || pending.current) return false;
      const next = key === "ArrowDown" ? (active + 1) % count
        : active <= 0 ? count - 1 : active - 1;
      focusChoice(choices[next]);
      const row = document.getElementById(`context-action-${next}`);
      if (document.hasFocus()) row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    } else if (key === "Enter" && !repeat) {
      activate(enterTarget, false);
    }
    return true;
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    const target = event.target as HTMLElement | null;
    const inTextInput = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA"));
    const { key } = event;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (inlineRun && inlineRun.status === "done" && inlineRun.action.kind !== "background_task" && mod && key === "Enter") {
      event.preventDefault();
      handleContinueInDesk();
      return;
    }
    if (inTextInput && key !== "Escape") return;
    if (!inDetailView && !event.metaKey && !event.ctrlKey && !event.altKey && !busy && /^[1-4]$/.test(key)) {
      const quickIdx = Number(key) - 1;
      const quickAct = snapshot?.browser && !snapshot.selectedText ? undefined : shortcutActions[quickIdx];
      if (quickAct) {
        event.preventDefault();
        void runInlineAction(quickAct);
        return;
      }
    }
    if (key === "Escape" || key === "ArrowDown" || key === "ArrowUp" || key === "Enter") {
      if (handleMenuKey(key, event.repeat)) event.preventDefault();
    }
  }

  const isInlineStreaming = inlineRun?.status === "running" || inlineRun?.status === "streaming";
  const canTweakInline = Boolean(
    inlineRun
    && inlineRun.status === "done"
    && inlineRun.action.kind !== "background_task"
    && inlineRun.action.kind !== "local_transform"
    && !inlineRun.action.id.startsWith("microtool:")
    && inlineRun.output.trim(),
  );

  const handleTweakSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!tweakText.trim()) return;
    void runInlineTweak(tweakText);
  };

  const inlineNoticePermission = inlineRun
    ? (inlineRun.permissionKind ?? detectSystemPermissionFromMessage(inlineRun.notice))
    : null;

  return (
    <main
      ref={panel}
      tabIndex={-1}
      className="launcher context-panel"
      data-inline-result={inDetailView || undefined}
      aria-label={tr("闪派菜单", "Quick Dispatch menu")}
      onKeyDown={keyDown}
      onPointerMove={(event) => {
        if (snapshot && event.pointerType === "mouse") {
          trackPointer({ contextId: snapshot.contextId, position: { x: event.clientX, y: event.clientY } });
        }
      }}
      onPointerLeave={() => { if (snapshot) trackPointer({ contextId: snapshot.contextId, position: null }); }}
    >
      {materialTool ? (
        <div className="context-inline-result">
          <ToolMaterialPicker
            key={snapshot?.contextId}
            items={toolMaterials}
            note={toolMaterials.length >= MAX_TOOL_FILES
              ? tr("随境最多列出 {n} 个文件，请核对所选清单。", "The context panel lists up to {n} files. Check your selection.", { n: MAX_TOOL_FILES })
              : toolMaterials[0]?.selectedText && [...toolMaterials[0].selectedText].length >= 4000
                ? tr("随境选文最多 4,000 字。如需全文，请选择原文件。", "Selection capture is limited to 4,000 characters. Select the original file for the full text.")
                : undefined}
            tools={matchedMicroTools.filter(t => t.materialInput)}
            toolId={materialTool}
            returnOrgId={activeOrgId}
            onCancel={() => setMaterialTool(undefined)}
            onDone={dismiss}
          />
        </div>
      ) : bgTaskComposer ? (
        <form
          className="context-inline-result context-bg-form"
          aria-label={tr("新建后台任务", "New background task")}
          onSubmit={(e) => {
            e.preventDefault();
            void submitBackgroundTask();
          }}
        >
          <header className="context-inline-head">
            <button
              type="button"
              className="context-inline-back"
              disabled={bgTaskComposer.submitting}
              onClick={leaveBackgroundTask}
            >
              {tr("← 返回", "← Back")}
            </button>
            <span className="context-inline-title">{tr("转为后台任务", "Run as Background Task")}</span>
          </header>

          <div className="context-bg-body">
            {!reviewing && materials.length > 1 && (
              <div className="context-bg-summary">
                <span role="status">
                  {materialCount
                    ? tr("已选 {n}/{total} · {items}", "{n}/{total} · {items}",
                      { n: materialCount, total: materials.length, items: materialSummary })
                    : tr("未选材料，仅发送要求", "Instructions only")}
                </span>
                <button type="button" disabled={bgTaskComposer.submitting}
                  onClick={() => setBgTaskComposer(prev => prev && ({
                    ...prev, error: "", excluded: materialCount ? materials.map(m => m.key) : [],
                  }))}>
                  {materialCount ? tr("清空选择", "Clear") : tr("全选", "Select all")}
                </button>
              </div>
            )}
            {!reviewing && materials.length > 0 && (
              <div className="context-bg-materials" role="group" aria-label={tr("随任务发送的材料", "Included materials")}>
                {materials.map((item) => (
                  <label key={item.key} className="context-bg-context" title={item.detail}>
                    <input
                      type="checkbox"
                      checked={!bgTaskComposer.excluded.includes(item.key)}
                      disabled={bgTaskComposer.submitting}
                      onChange={(event) => {
                        const include = event.target.checked;
                        setBgTaskComposer((prev) => prev && ({
                          ...prev,
                          excluded: include ? prev.excluded.filter((k) => k !== item.key) : [...prev.excluded, item.key],
                          error: "",
                        }));
                      }}
                    />
                    <ContextResourceBadgeGlyph kind={item.kind} />
                    <span className="context-bg-context-label">{item.label}</span>
                  </label>
                ))}
              </div>
            )}
            {materialOverflow > 0 && <div className="context-inline-error" role="alert">
              {tr("图片和文件最多 6 个，请再取消 {n} 个。", "Deselect {n} more. Maximum 6 files and images.", { n: materialOverflow })}
            </div>}
            <textarea
              ref={bgTaskInputRef}
              className="context-bg-input"
              rows={3}
              value={bgTaskComposer.instruction}
              disabled={bgTaskComposer.submitting}
              placeholder={!materialCount ? tr("输入任务要求，不附带材料…", "Enter instructions without materials…")
                : materialCount === 1 && snapshot ? getBackgroundTaskPlaceholder(selectTaskMaterials(snapshot, bgTaskComposer.excluded))
                : tr("希望伙伴怎样处理这些材料？", "What should the partner do with these materials?")}
              aria-label={tr("后台任务处理要求", "Background task instructions")}
              onCompositionStart={bgTaskIme.onCompositionStart}
              onCompositionEnd={bgTaskIme.onCompositionEnd}
              onBlur={bgTaskIme.onBlur}
              onChange={(e) => {
                const value = e.target.value;
                setBgTaskComposer((prev) => (prev ? { ...prev, instruction: value, error: "" } : prev));
              }}
              onKeyDown={(e) => {
                if (bgTaskIme.shouldIgnoreKeyDown(e, { keys: ["Enter"] })) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submitBackgroundTask();
                }
              }}
            />
            {snapshot && !bgTaskComposer.submitting && !bgTaskComposer.ownerAgentId && !materialOverflow
              && !included?.selectedFolders?.length && (bgTaskComposer.instruction.trim().length > 1 || includedItems.length > 0) &&
              <CapabilitySuggestion
                key={JSON.stringify([snapshot.contextId, activeOrgId, ...includedItems.map(i => i.id)])}
                onReview={setReviewing} origin="context" contextId={snapshot.contextId} projectId={destination.project?.id}
                question={bgTaskComposer.instruction} items={includedItems} returnOrgId={activeOrgId}
                tools={selectToolsForContextPanel(microTools, { appId: snapshot.appId, appName: snapshot.appName, pageUrl: snapshot.page?.url })}
                agents={activePartners}
                appName={snapshot.appName} appId={snapshot.appId} url={snapshot.page?.url ?? undefined}
                onAgent={a => setBgTaskComposer(prev => prev && ({ ...prev, ownerAgentId: a.id, error: "" }))}
                onClose={() => bgTaskInputRef.current?.focus({ preventScroll: true })}
              />}
            {!reviewing && (destination.projects.length > 0 || destination.projectId) && (
              <label className="context-bg-owner context-bg-project">
                <span>{tr("空间", "Space")}</span>
                <select
                  className="context-bg-owner-select"
                  disabled={bgTaskComposer.submitting}
                  value={destination.projectId}
                  onChange={(event) => {
                    const projectId = event.target.value;
                    setBgTaskComposer((prev) => prev && ({ ...prev, projectId, error: "" }));
                  }}
                >
                  <option value="">{tr("不归入空间", "No space")}</option>
                  {destination.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            )}
            {(bgTaskComposer.error || destination.error) && (
              <div className="context-inline-error" role="alert">{bgTaskComposer.error || destination.error}</div>
            )}
          </div>

          {!reviewing && <footer className="context-inline-footer context-bg-footer">
            <label className="context-bg-owner">
              <span>{tr("交给", "Assign to")}</span>
              <span className="context-bg-owner-static">
                {defaultAgent?.name ?? tr("AI 伙伴", "AI Partner")}
              </span>
            </label>
            <button
              type="submit"
              className="context-inline-btn is-primary"
              disabled={!bgTaskComposer.instruction.trim() || bgTaskComposer.submitting || materialOverflow > 0 || Boolean(destination.error)}
            >
              {bgTaskComposer.submitting ? tr("派发中…", "Dispatching…") : tr("派发任务 ↵", "Dispatch Task ↵")}
            </button>
          </footer>}
        </form>
      ) : inlineRun ? (
        <section className="context-inline-result" aria-label={tr("闪派快办：{label}", "Quick Dispatch: {label}", { label: inlineRun.action.label })}>
          <header className="context-inline-head">
            <button
              type="button"
              className="context-inline-back"
              onClick={() => {
                abortActiveStream();
                setInlineRun(null);
                setTweakText("");
              }}
            >
              {tr("← 返回", "← Back")}
            </button>
            <span className="context-inline-title">
              {inlineRun.action.label}{inlineRun.agentName ? ` · ${inlineRun.agentName}` : ""}
            </span>
            {inlineRun.notice && inlineNoticePermission ? (
              <PermissionPromptBanner
                variant="compact"
                kind={inlineNoticePermission}
                title={tr("已复制 · 开启辅助功能可自动替换", "Copied · Enable Accessibility to auto-replace")}
                onDismiss={() => setInlineRun((prev) => (prev ? { ...prev, notice: undefined, permissionKind: undefined } : prev))}
              />
            ) : inlineRun.notice ? (
              <span className="context-inline-notice">{inlineRun.notice}</span>
            ) : null}
            {isInlineStreaming && (
              <button
                type="button"
                className="context-inline-stop"
                onClick={abortActiveStream}
              >
                {tr("停止", "Stop")}
              </button>
            )}
          </header>

          <div ref={inlineBodyRef} className="context-inline-body">
            {inlineRun.status === "running" && !inlineRun.output ? (
              <div className="context-inline-loading" role="status">
                <span className="context-inline-thinking-dot" aria-hidden="true" />
                <span>{tr("正在处理…", "Processing…")}</span>
              </div>
            ) : inlineRun.status === "error" ? (
              <div className="context-inline-error">{inlineRun.output}</div>
            ) : (
              <div className="context-inline-output">
                <ContextInlineMarkdown
                  output={inlineRun.output}
                  streaming={inlineRun.status === "streaming"}
                />
                {inlineRun.status === "streaming" && <span className="context-inline-cursor" aria-hidden="true" />}
              </div>
            )}
          </div>

          {canTweakInline && (
            <div className="context-inline-tweak">
              <div className="context-inline-tweak-chips" role="group" aria-label={tr("快捷微调", "Quick refine")}>
                {inlineRun.usedLocalOcr && (
                  <button
                    type="button"
                    className="context-inline-tweak-chip"
                    onClick={() => { void runInlineAction(inlineRun.action, { forceAi: true }); }}
                  >
                    {tr("AI 精修", "Refine with AI")}
                  </button>
                )}
                {quickTweakSuggestions(inlineRun.action, tr).map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className="context-inline-tweak-chip"
                    onClick={() => { void runInlineTweak(chip); }}
                  >
                    {chip}
                  </button>
                ))}
              </div>
              <form className="context-inline-tweak-form" onSubmit={handleTweakSubmit}>
                <input
                  ref={tweakInputRef}
                  type="text"
                  className="context-inline-tweak-input"
                  value={tweakText}
                  placeholder={tr("再改一句，回车原地微调…", "Refine further, press Enter to update in place…")}
                  aria-label={tr("继续微调结果", "Continue refining result")}
                  onCompositionStart={tweakIme.onCompositionStart}
                  onCompositionEnd={tweakIme.onCompositionEnd}
                  onBlur={tweakIme.onBlur}
                  onKeyDown={(e) => {
                    tweakIme.shouldIgnoreKeyDown(e, { keys: ["Enter"] });
                  }}
                  onChange={(e) => setTweakText(e.target.value)}
                />
                <button
                  type="submit"
                  className="context-inline-tweak-send"
                  disabled={!tweakText.trim()}
                >
                  {tr("微调", "Refine")}
                </button>
              </form>
            </div>
          )}

          {inlineRun.status === "done" && (
            <footer className="context-inline-footer">
              {inlineRun.action.replaceable && caps.replaceSelection && (
                <button
                  type="button"
                  className="context-inline-btn is-primary"
                  onClick={() => { void handleReplaceSelection(); }}
                >
                  {tr("替换原文", "Replace Selection")}
                </button>
              )}
              {inlineRun.action.kind !== "background_task" && (
                <button
                  type="button"
                  className={`context-inline-btn${!caps.replaceSelection && inlineRun.action.replaceable ? " is-primary" : ""}`}
                  onClick={() => { void handleCopyInlineResult(); }}
                >
                  {inlineRun.copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
                </button>
              )}
              {inlineRun.action.kind !== "background_task" ? (
                <button
                  type="button"
                  className="context-inline-btn"
                  title={tr("继续深聊 ({shortcut})", "Continue in Workspace ({shortcut})", { shortcut: isMac ? "⌘↵" : "Ctrl+↵" })}
                  onClick={handleContinueInDesk}
                >
                  {tr("继续深聊 {shortcut}", "Continue {shortcut}", { shortcut: isMac ? "⌘↵" : "Ctrl+↵" })}
                </button>
              ) : (
                <>
                  {inlineRun.createdTaskId && (
                    <button
                      type="button"
                      className="context-inline-btn"
                      onClick={() => {
                        const taskId = inlineRun.createdTaskId;
                        dismiss();
                        void invoke("agent_workspace_open", {
                          target: { section: "tasks", taskId },
                        }).catch(() => {});
                      }}
                    >
                      {tr("查看任务", "View Task")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="context-inline-btn is-primary"
                    onClick={dismiss}
                  >
                    {tr("好的", "Done")}
                  </button>
                </>
              )}
            </footer>
          )}
        </section>
      ) : (
        <>
          <header ref={panelHeader} className="context-panel-head">
            <span className="context-panel-heading">
              {snapshot?.browser ? tr("闪派 · 内置浏览器", "Quick Dispatch · Built-in Browser") : detected.summary ? tr("闪派 · {summary}", "Quick Dispatch · {summary}", { summary: detected.summary }) : tr("闪派", "Quick Dispatch")}
              {matchedDesktopProject ? ` · ${matchedDesktopProject.project.name}` : ""}
              {!snapshot?.browser && orgCount > 1 && activeOrgLabel ? ` · ${activeOrgLabel}` : ""}
            </span>
          </header>

          <div ref={actionList} className="context-actions" aria-busy={loading || busy} onScroll={syncPointerChoice}>
            <div ref={actionItems} className="context-action-items">
              {menuItems.map((item, index) => {
                const isActive = active === index;

                const iconNode = item.kind === "browser" ? (
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
                    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={browserIcons[item.action]} /></svg>
                ) : item.kind === "shortcut" ? (
                  <ShortcutMenuGlyph action={item.action} />
                ) : item.kind === "instant_copy" ? (
                  item.swatch ? (
                    <span className="context-menu-swatch" style={{ background: item.swatch }} aria-hidden="true" />
                  ) : (
                    <ToolMenuGlyph />
                  )
                ) : item.kind === "builtin_tool" || item.kind === "micro_tool" ? (
                  <ToolMenuGlyph />
                ) : item.kind === "background_task" ? (
                  <BackgroundTaskMenuGlyph />
                ) : (
                  <PartnerAvatar
                    agent={item.agent}
                    size="xs"
                    fallbackLabel={item.agent.name.slice(0, 1)}
                  />
                );

                const trailingNode = item.kind === "shortcut" ? (
                  item.projectBadge ? (
                    <span className="context-menu-trailing" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: item.projectBadge.color, flexShrink: 0 }} aria-hidden="true" />
                      <span>{item.projectBadge.name}</span>
                    </span>
                  ) : item.partnerHint ? (
                    <span className="context-menu-trailing">{item.partnerHint}</span>
                  ) : item.shortcutIndex !== undefined ? (
                    <kbd className="context-menu-kbd" aria-hidden="true">{item.shortcutIndex + 1}</kbd>
                  ) : null
                ) : item.kind === "instant_copy" ? (
                  <span className="context-menu-trailing" data-ok={instantCopied || undefined}>
                    {instantCopied ? tr("已复制", "Copied") : tr("复制", "Copy")}
                  </span>
                ) : item.kind === "builtin_tool" ? (
                  <span className="context-menu-trailing">{tr("工具", "Tool")}</span>
                ) : item.kind === "micro_tool" ? (
                  item.projectBadge ? (
                    <span className="context-menu-trailing" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: item.projectBadge.color, flexShrink: 0 }} aria-hidden="true" />
                      <span>{item.projectBadge.name}</span>
                    </span>
                  ) : (
                    <span className="context-menu-trailing">{tr("工具", "Tool")}</span>
                  )
                ) : item.kind === "background_task" ? (
                  <span className="context-menu-trailing">{tr("填写要求", "Add Details")}</span>
                ) : item.kind === "partner" && !item.isDefault && item.roleHint ? (
                  <span className="context-menu-trailing">{item.roleHint}</span>
                ) : null;

                return (
                  <div key={item.id}>
                    {item.dividerBefore && <div className="context-divider" aria-hidden="true" />}
                    <div
                      className="context-menu-row-wrap"
                      data-active={isActive || undefined}
                      data-sub-row={(item.kind === "partner" && item.isSubPartner) || undefined}
                    >
                      <button
                        id={`context-action-${index}`}
                        type="button"
                        className="context-menu-row"
                        data-choice={item.id}
                        disabled={busy}
                        onMouseDown={(e) => e.preventDefault()}
                        onFocus={() => focusChoice(item.id)}
                        onClick={(e) => executeMenuItem(item, e.shiftKey)}
                      >
                        <span className="context-menu-icon">{iconNode}</span>
                        <span className="context-menu-title">{item.title}</span>
                        {trailingNode}
                      </button>
                    </div>
                  </div>
                );
              })}
              {!loading && menuItems.length === 0 && (
                agents.some((a) => !a.archived) ? (
                  <div className="context-empty">
                    <span>
                      {detected.resources.length === 0
                        ? tr("未检测到选中的文本、图片、文件或文件夹", "No selected text, image, file, or folder detected")
                        : tr("暂无可用操作", "No actions available")}
                    </span>
                  </div>
                ) : (
                  <div className="context-empty" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span>{tr("尚未创建伙伴", "No Partners yet")}</span>
                    <button
                      type="button"
                      className="context-inline-btn is-primary"
                      onClick={() => {
                        dismiss();
                        void invoke("agent_workspace_open", { target: { section: "chat" } }).catch(() => {});
                      }}
                    >
                      {tr("前往创建 →", "Create Partner →")}
                    </button>
                  </div>
                )
              )}
            </div>
          </div>
          {error && <p className="context-message" role="alert">{error}</p>}
        </>
      )}
    </main>
  );
}
