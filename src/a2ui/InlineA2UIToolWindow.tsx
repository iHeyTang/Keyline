import { invoke, isTauri } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  classifyInlineA2UIAction,
  isSafeA2UIHref,
  type A2UISurfaceState,
  type A2UIToolEmbedSpec,
  type A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import { findBuiltinTool, type BuiltinA2UIToolDefinition } from "../../packages/agent/builtin-tools.ts";
import type { ToolEmbedRecord } from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import { useKeylineMarkdownWorkspace } from "../panels/AgentSnippetCard";
import { browserLinkHref } from "../panels/browser-links";
import { useI18n } from "../shared/i18n";
import { computeInlineToolEmbedKey, type SharedInlineToolSnapshot } from "../shared/share-view";
import { openPinnedToolWindow } from "../shared/tool-launcher";
import { A2UIErrorBoundary } from "./A2UIErrorBoundary";
import { getBuiltinA2UIController } from "./builtin-controllers";
import { KeylineA2UIRenderer } from "./KeylineA2UIRenderer";
import { ToolPanelHost } from "./ToolPanelHost";

export interface InlineA2UIToolWindowProps {
  spec: A2UIToolEmbedSpec;
  onOpenLink?: (href: string) => void;
  fallback?: ReactNode;
  /** Optional frozen snapshot used when rendering inside a read-only shared view. */
  frozenSnapshot?: SharedInlineToolSnapshot;
}

const MAX_EMBED_CACHE_SIZE = 128;
const embedRecordCache = new Map<string, ToolEmbedRecord>();

function getCachedToolEmbed(embedId: string): ToolEmbedRecord | undefined {
  const hit = embedRecordCache.get(embedId);
  if (!hit) return undefined;
  // Refresh LRU order
  embedRecordCache.delete(embedId);
  embedRecordCache.set(embedId, hit);
  return hit;
}

function setCachedToolEmbed(record: ToolEmbedRecord): void {
  if (embedRecordCache.has(record.id)) {
    embedRecordCache.delete(record.id);
  }
  embedRecordCache.set(record.id, record);
  if (embedRecordCache.size > MAX_EMBED_CACHE_SIZE) {
    const oldest = embedRecordCache.keys().next().value;
    if (oldest) embedRecordCache.delete(oldest);
  }
}

function ToolWindowIcon({ icon }: { icon?: BuiltinA2UIToolDefinition["icon"] }) {
  const common = {
    width: 13.5,
    height: 13.5,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.55,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (icon) {
    case "json":
      return (
        <svg {...common}>
          <path d="M5.5 3.2c-1.1 0-1.6.6-1.6 1.6v1.8c0 .8-.5 1.4-1.2 1.4.7 0 1.2.6 1.2 1.4v1.8c0 1 .5 1.6 1.6 1.6" />
          <path d="M10.5 3.2c1.1 0 1.6.6 1.6 1.6v1.8c0 .8.5 1.4 1.2 1.4-.7 0-1.2.6-1.2 1.4v1.8c0 1-.5 1.6-1.6 1.6" />
        </svg>
      );
    case "diff":
      return (
        <svg {...common}>
          <path d="M3 5.2h10M10.4 2.8 13 5.2l-2.6 2.4" />
          <path d="M13 10.8H3M5.6 8.4 3 10.8l2.6 2.4" />
        </svg>
      );
    case "qr":
      return (
        <svg {...common}>
          <rect x="2.5" y="2.5" width="4.2" height="4.2" rx="0.8" />
          <rect x="9.3" y="2.5" width="4.2" height="4.2" rx="0.8" />
          <rect x="2.5" y="9.3" width="4.2" height="4.2" rx="0.8" />
          <path d="M9.5 9.5h1.8v1.8H9.5zM12 12h1.5v1.5H12zM9.5 12.6h1.2" />
        </svg>
      );
    case "color":
      return (
        <svg {...common}>
          <path d="M8 2.4c2.8 3.2 4.3 5.2 4.3 7.1a4.3 4.3 0 1 1-8.6 0c0-1.9 1.5-3.9 4.3-7.1Z" />
        </svg>
      );
    case "calc":
      return (
        <svg {...common}>
          <rect x="3" y="2.2" width="10" height="11.6" rx="1.8" />
          <path d="M5.4 5.2h5.2M5.6 8.4h1.6M9.2 8.4h1.6M5.6 11h1.6M9.2 11h1.6" />
        </svg>
      );
    case "clipboard":
      return (
        <svg {...common}>
          <rect x="3.5" y="3.4" width="9" height="10.4" rx="1.6" />
          <path d="M6 2.4h4a.8.8 0 0 1 .8.8v1H5.2v-1a.8.8 0 0 1 .8-.8Z" />
        </svg>
      );
    case "image":
      return (
        <svg {...common}>
          <rect x="2.4" y="3" width="11.2" height="10" rx="1.8" />
          <circle cx="6" cy="6.4" r="1" />
          <path d="m3.5 11.4 3-3 2.2 2 2-2.2 2 3.2" />
        </svg>
      );
    case "files":
      return (
        <svg {...common}>
          <path d="M2.5 4.4a1.4 1.4 0 0 1 1.4-1.4h2.8l1.2 1.4h4.2a1.4 1.4 0 0 1 1.4 1.4v5.8a1.4 1.4 0 0 1-1.4 1.4H3.9a1.4 1.4 0 0 1-1.4-1.4V4.4Z" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
        </svg>
      );
  }
}

function OpenInSidebarGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        d="M10.1 3.4h1.65c.85 0 1.4.55 1.4 1.4v6.4c0 .85-.55 1.4-1.4 1.4H10.1V3.4Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="none"
      />
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.1" />
      <path d="M10.1 2.8v10.4" />
    </svg>
  );
}

function ExpandHeightGlyph({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {expanded ? (
        <>
          <path d="m5 6 3-2.8L11 6" />
          <path d="m5 10 3 2.8L11 10" />
        </>
      ) : (
        <>
          <path d="m5 5.6 3-2.6 3 2.6" />
          <path d="m5 10.4 3 2.6 3-2.6" />
        </>
      )}
    </svg>
  );
}

function ShareSnapshotGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.4v7.4M5.2 5.2 8 2.4l2.8 2.8" />
      <path d="M3.2 8.8v3.2a1.4 1.4 0 0 0 1.4 1.4h6.8a1.4 1.4 0 0 0 1.4-1.4V8.8" />
    </svg>
  );
}

const NOOP_DATA_CHANGE = () => {};

type EmbedErrorState =
  | { kind: "env_unsupported" }
  | { kind: "not_found" }
  | { kind: "load_failed"; detail?: string }
  | null;

export const InlineA2UIToolWindow = memo(function InlineA2UIToolWindow({
  spec,
  onOpenLink,
  fallback,
  frozenSnapshot,
}: InlineA2UIToolWindowProps) {
  const { tr } = useI18n();
  const workspace = useKeylineMarkdownWorkspace();

  const resolvedFrozenSnapshot = useMemo<SharedInlineToolSnapshot | undefined>(() => {
    if (frozenSnapshot) return frozenSnapshot;
    const map = workspace.sharedInlineTools;
    if (!map || map.size === 0) return undefined;
    const exactKey = computeInlineToolEmbedKey(spec);
    const byKey = map.get(exactKey);
    if (byKey) return byKey;
    if (spec.embedId) {
      for (const item of map.values()) {
        if (item.embedId === spec.embedId) return item;
      }
    }
    return undefined;
  }, [frozenSnapshot, spec, workspace.sharedInlineTools]);

  const isReadOnlySnapshot = Boolean(workspace.readOnlySnapshot || resolvedFrozenSnapshot);

  const initialCached = !isReadOnlySnapshot && spec.embedId ? getCachedToolEmbed(spec.embedId) : undefined;
  const [embedRecord, setEmbedRecord] = useState<ToolEmbedRecord | null>(initialCached ?? null);
  const [embedLoading, setEmbedLoading] = useState<boolean>(!isReadOnlySnapshot && Boolean(spec.embedId && !initialCached && !spec.input));
  const [embedErrorState, setEmbedErrorState] = useState<EmbedErrorState>(null);
  const [surfaceLayout, setSurfaceLayout] = useState<"compact" | "split" | "panel">(
    resolvedFrozenSnapshot?.surface?.layout === "split" || resolvedFrozenSnapshot?.surface?.layout === "panel"
      ? resolvedFrozenSnapshot.surface.layout
      : "compact",
  );
  const [expanded, setExpanded] = useState(false);
  const latestSurfaceRef = useRef<A2UISurfaceState | null>(null);
  const [hasLiveSurface, setHasLiveSurface] = useState(false);

  useEffect(() => {
    if (isReadOnlySnapshot) {
      setEmbedLoading(false);
      setEmbedErrorState(null);
      return;
    }
    const eid = spec.embedId?.trim();
    if (!eid) {
      setEmbedRecord(null);
      setEmbedLoading(false);
      setEmbedErrorState(null);
      return;
    }
    const cached = getCachedToolEmbed(eid);
    if (cached) {
      setEmbedRecord(cached);
      setEmbedLoading(false);
      setEmbedErrorState(null);
      return;
    }
    if (!isTauri()) {
      setEmbedLoading(false);
      if (!spec.input) {
        setEmbedErrorState({ kind: "env_unsupported" });
      }
      return;
    }
    let cancelled = false;
    setEmbedLoading(true);
    setEmbedErrorState(null);
    void invoke<ToolEmbedRecord | null>("agent_workspace_rpc", {
      method: "tool_embed_get",
      args: { embedId: eid },
    })
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setCachedToolEmbed(res);
          setEmbedRecord(res);
        } else if (!spec.input) {
          setEmbedErrorState({ kind: "not_found" });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (!spec.input) {
          const detail = typeof err === "string" ? err : err instanceof Error ? err.message : undefined;
          setEmbedErrorState({ kind: "load_failed", detail });
        }
      })
      .finally(() => {
        if (!cancelled) setEmbedLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isReadOnlySnapshot, spec.embedId, spec.input]);

  const embedError = embedErrorState
    ? embedErrorState.kind === "env_unsupported"
      ? tr("当前环境暂时无法读取这个工具的历史内容。", "Unable to load saved tool history in this environment.")
      : embedErrorState.kind === "not_found"
        ? tr("未找到这个工具之前保存的内容。", "Previously saved content for this tool was not found.")
        : (embedErrorState.detail || tr("工具内容加载失败。", "Failed to load tool content."))
    : "";

  const rawToolId = embedRecord?.toolId ?? spec.toolId;
  const builtinController = getBuiltinA2UIController(rawToolId);
  const effectiveToolId = builtinController?.toolId ?? rawToolId;
  const builtinDef = findBuiltinTool(effectiveToolId);
  const registeredTool = useMemo(
    () => (workspace.tools ?? []).find((t) => t.id === effectiveToolId || t.slug === effectiveToolId || t.id === rawToolId || t.slug === rawToolId),
    [effectiveToolId, rawToolId, workspace.tools],
  );
  const resolvedToolId = registeredTool?.id ?? effectiveToolId;
  const isBuiltin = Boolean(builtinController);

  // For subprocess-backed custom micro-tools, observe viewport visibility so scrolling long
  // threads keeps active Node tool sandboxes bounded while mounting seamlessly on demand.
  const hostContainerRef = useRef<HTMLDivElement | null>(null);
  const [inViewport, setInViewport] = useState<boolean>(isBuiltin);

  useEffect(() => {
    if (isBuiltin) {
      setInViewport(true);
      return;
    }
    const el = hostContainerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setInViewport(visible);
      },
      { rootMargin: "450px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isBuiltin]);

  const resolvedInput = useMemo<Record<string, unknown>>(
    () => ({ ...(embedRecord?.input ?? {}), ...(spec.input ?? {}) }),
    [embedRecord?.input, spec.input],
  );
  const toolDisplayName = resolvedFrozenSnapshot?.toolTitle ?? builtinDef?.title ?? registeredTool?.title ?? resolvedToolId;
  const customTitle = (resolvedFrozenSnapshot?.title ?? spec.title ?? embedRecord?.title ?? "").trim();
  const primaryTitle = customTitle || toolDisplayName;
  const showToolBadge = Boolean(customTitle && customTitle !== toolDisplayName);
  const subtitle = (resolvedFrozenSnapshot?.subtitle ?? spec.subtitle ?? embedRecord?.subtitle ?? "").trim();

  const handleSurfaceChange = useCallback((nextSurface: A2UISurfaceState | null) => {
    latestSurfaceRef.current = nextSurface;
    setHasLiveSurface(Boolean(nextSurface));
    if (!nextSurface) return;
    if (nextSurface.layout === "split" || nextSurface.layout === "panel" || nextSurface.layout === "compact") {
      setSurfaceLayout(nextSurface.layout);
    } else {
      setSurfaceLayout("compact");
    }
  }, []);

  const handleReadOnlyAction = useCallback((action: A2UIUserAction) => {
    const kind = classifyInlineA2UIAction(action.actionName);
    if (kind === "copy") {
      const raw = action.context?.text ?? action.context?.value ?? action.context?.code ?? "";
      const text = typeof raw === "string" ? raw : JSON.stringify(raw);
      if (text) void navigator.clipboard?.writeText(text).catch(() => {});
      return;
    }
    if (kind === "link") {
      const href = browserLinkHref(isSafeA2UIHref(action.context?.href ?? action.context?.url));
      if (href) {
        if (onOpenLink) onOpenLink(href);
        else window.open(href, "_blank", "noopener,noreferrer");
      }
    }
  }, [onOpenLink]);

  const onShareInlineTool = workspace.onShareInlineTool;
  const handleShareSnapshot = useCallback(() => {
    if (!onShareInlineTool || !latestSurfaceRef.current) return;
    onShareInlineTool({
      toolId: resolvedToolId,
      ...(registeredTool?.slug ? { toolSlug: registeredTool.slug } : {}),
      toolTitle: primaryTitle,
      surface: latestSurfaceRef.current,
    });
  }, [onShareInlineTool, primaryTitle, registeredTool?.slug, resolvedToolId]);

  const openToolInSidebar = workspace.onOpenToolInSidebar;
  const handleOpenInSidebar = useCallback(() => {
    if (!openToolInSidebar) return;
    const hasInput = Object.keys(resolvedInput).length > 0;
    openToolInSidebar({
      toolId: resolvedToolId,
      ...(hasInput ? { initialInput: resolvedInput } : {}),
    });
  }, [openToolInSidebar, resolvedInput, resolvedToolId]);

  const handleOpenCrossTool = useCallback((nextToolId: string, nextInput?: Record<string, unknown>, pinned?: boolean) => {
    if (!pinned && openToolInSidebar) {
      const hasInput = Boolean(nextInput && Object.keys(nextInput).length > 0);
      openToolInSidebar({
        toolId: nextToolId,
        ...(hasInput ? { initialInput: nextInput } : {}),
      });
      return;
    }
    void openPinnedToolWindow({
      toolId: nextToolId,
      initialInput: nextInput,
    }).catch(() => {});
  }, [openToolInSidebar]);

  const bodyStyle = useMemo<CSSProperties | undefined>(() => {
    const baseHeight = spec.height ?? (surfaceLayout === "compact" ? 360 : 340);
    const targetHeight = expanded ? Math.max(540, baseHeight + 180) : baseHeight;
    if (surfaceLayout === "split" || surfaceLayout === "panel") {
      return { height: `${targetHeight}px` };
    }
    return { "--a2ui-tool-win-max-h": `${targetHeight}px` } as CSSProperties;
  }, [expanded, spec.height, surfaceLayout]);

  const resetKey = `${resolvedToolId}:${spec.embedId ?? ""}:${JSON.stringify(resolvedInput)}`;

  return (
    <A2UIErrorBoundary resetKey={resetKey} contextLabel={`InlineToolWindow:${resolvedToolId}`} fallback={fallback}>
      <section
        ref={hostContainerRef}
        className="a2ui-tool-win"
        aria-label={tr("{name}工具窗口", "{name} tool window", { name: toolDisplayName })}
        data-layout={surfaceLayout}
        data-expanded={expanded ? "true" : undefined}
      >
        <header className="a2ui-tool-win-head">
          <div className="a2ui-tool-win-head-left">
            <span className="a2ui-tool-win-icon">
              <ToolWindowIcon icon={builtinDef?.icon} />
            </span>
            <span className="a2ui-tool-win-title" title={primaryTitle}>
              {primaryTitle}
            </span>
            {showToolBadge && (
              <span className="a2ui-tool-win-badge">{toolDisplayName}</span>
            )}
            {subtitle && (
              <span className="a2ui-tool-win-sub" title={subtitle}>
                {subtitle}
              </span>
            )}
          </div>
          <div className="a2ui-tool-win-head-actions">
            <Tooltip
              content={expanded ? tr("收起小窗高度", "Collapse window height") : tr("展开小窗高度", "Expand window height")}
              placement="down"
              renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="a2ui-tool-win-btn"
                  aria-label={expanded ? tr("收起小窗高度", "Collapse window height") : tr("展开小窗高度", "Expand window height")}
                  aria-pressed={expanded}
                  onClick={() => setExpanded((prev) => !prev)}
                >
                  <ExpandHeightGlyph expanded={expanded} />
                  <span>{expanded ? tr("收起", "Collapse") : tr("展开", "Expand")}</span>
                </button>
              )}
            />
            {!isReadOnlySnapshot && onShareInlineTool && hasLiveSurface && (
              <Tooltip
                content={tr("将当前工具界面生成只读分享快照", "Share a read-only snapshot of this tool view")}
                placement="down"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="a2ui-tool-win-btn"
                    aria-label={tr("分享工具界面", "Share tool view")}
                    onClick={handleShareSnapshot}
                  >
                    <ShareSnapshotGlyph />
                    <span>{tr("分享", "Share")}</span>
                  </button>
                )}
              />
            )}
            {!isReadOnlySnapshot && openToolInSidebar && (
              <Tooltip
                content={tr("在右侧边栏中打开此工具", "Open this tool in the right sidebar")}
                placement="down"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="a2ui-tool-win-btn"
                    aria-label={tr("在侧边栏打开", "Open in sidebar")}
                    onClick={handleOpenInSidebar}
                  >
                    <OpenInSidebarGlyph />
                    <span>{tr("在侧边栏打开", "Open in sidebar")}</span>
                  </button>
                )}
              />
            )}
          </div>
        </header>

        <div className="a2ui-tool-win-body" style={bodyStyle}>
          {isReadOnlySnapshot ? (
            resolvedFrozenSnapshot?.surface ? (
              <KeylineA2UIRenderer
                surface={resolvedFrozenSnapshot.surface}
                readOnly
                inline
                onDataChange={NOOP_DATA_CHANGE}
                onUserAction={handleReadOnlyAction}
                onOpenLink={onOpenLink}
              />
            ) : (
              <div className="a2ui-tool-win-placeholder" data-tone="warn" role="status">
                <span>
                  {resolvedFrozenSnapshot?.unavailableReason
                    || tr("该内嵌工具界面未包含在当前只读快照中。", "This embedded tool view was not included in this snapshot.")}
                </span>
                {(resolvedFrozenSnapshot?.fallbackMarkdown || spec.summary) && (
                  <pre className="a2ui-tool-win-fallback-summary" style={{ whiteSpace: "pre-wrap", textAlign: "left", maxWidth: "100%", overflowX: "auto" }}>
                    {resolvedFrozenSnapshot?.fallbackMarkdown || spec.summary}
                  </pre>
                )}
              </div>
            )
          ) : embedLoading ? (
            <div className="a2ui-tool-win-placeholder" role="status">
              {tr("正在打开工具…", "Opening tool…")}
            </div>
          ) : embedError ? (
            <div className="a2ui-tool-win-placeholder" data-tone="warn" role="status">
              <span>{embedError}</span>
              {spec.summary && <span className="a2ui-tool-win-fallback-summary">{spec.summary}</span>}
            </div>
          ) : !inViewport ? (
            <div className="a2ui-tool-win-placeholder" role="status">
              {tr("滚动到这里自动打开「{name}」…", "Scroll here to open \"{name}\" automatically…", { name: toolDisplayName })}
            </div>
          ) : (
            <ToolPanelHost
              toolId={resolvedToolId}
              title={primaryTitle}
              initialInput={resolvedInput}
              presentation="inline"
              onSurfaceChange={handleSurfaceChange}
              onOpenTool={handleOpenCrossTool}
              onOpenLink={onOpenLink}
            />
          )}
        </div>
      </section>
    </A2UIErrorBoundary>
  );
});
