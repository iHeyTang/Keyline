import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TaskProject } from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { FileTypeIcon } from "./AgentArtifactPreview";
import { detectArtifactPreviewKind } from "./artifact-preview-model";
import {
  SidebarFinderGlyph,
  SidebarRefreshGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import {
  ProjectWikiView,
  type ProjectWikiController,
  type ProjectWikiRevealRequest,
} from "./ProjectWikiView";
import {
  buildWikiSidebarWorkbenchSource,
  type ProjectWikiActiveView,
} from "./conversation-wiki-model";
import { revealInFileManagerLabel } from "./runtime-provider-picker";
import type { DraftQuoteLike } from "../shared/conversation-selection-quote";

// Mount ProjectWikiView lazily once the user opens the Wiki tab so tasks where
// the user never inspects the library avoid eager tree/document RPCs, while
// keeping reading/edit state alive across temporary sidebar collapses.
function WikiSidebarSession({ open, children }: { open: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  useLayoutEffect(() => {
    if (open) setOpened(true);
  }, [open]);
  return open || opened ? children : null;
}

export interface UseConversationWikiExtensionOptions {
  project: TaskProject | null;
  matterId?: string;
  revealRequest?: ProjectWikiRevealRequest | null;
  matterWikiUpdateCount?: number;
  hasUnreadAsyncWikiUpdate?: boolean;
  onConsumeRevealRequest?: () => void;
  onOpenLink: (url: string) => void;
  onQuoteSelection?: (quote: DraftQuoteLike) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onCreateTaskFromDoc?: (opts: { projectId: string; initialText: string }) => void;
  onProjectsChanged?: () => void;
}

export function useConversationWikiExtension({
  project,
  matterId,
  revealRequest,
  matterWikiUpdateCount,
  hasUnreadAsyncWikiUpdate,
  onConsumeRevealRequest,
  onOpenLink,
  onQuoteSelection,
  onBootstrapProject,
  onCreateTaskFromDoc,
  onProjectsChanged,
}: UseConversationWikiExtensionOptions): ConversationSidebarExtension | null {
  const { tr } = useI18n();
  const controllerRef = useRef<ProjectWikiController | null>(null);
  const controllersByTabRef = useRef<Map<string, ProjectWikiController | null>>(new Map());
  const [activeViewsByTab, setActiveViewsByTab] = useState<Record<string, ProjectWikiActiveView | null>>({});
  const [activeView, setActiveView] = useState<ProjectWikiActiveView | null>(null);

  useEffect(() => {
    setActiveView(null);
    setActiveViewsByTab({});
    controllerRef.current = null;
    controllersByTabRef.current.clear();
  }, [project?.id]);

  const sameWikiView = (prev: ProjectWikiActiveView | null | undefined, next: ProjectWikiActiveView) => Boolean(
    prev
    && prev.pane === next.pane
    && prev.rootKey === next.rootKey
    && prev.relativePath === next.relativePath
    && prev.title === next.title
    && prev.kind === next.kind
    && prev.revision === next.revision
    && prev.readonly === next.readonly
    && prev.isEditing === next.isEditing
    && prev.pendingProposalCount === next.pendingProposalCount
    && prev.treeLoading === next.treeLoading
    && prev.wikiRootPath === next.wikiRootPath,
  );

  const handleTabActiveViewChange = useCallback((tabKey: string, isActiveTab: boolean, next: ProjectWikiActiveView) => {
    setActiveViewsByTab((all) => (sameWikiView(all[tabKey], next) ? all : { ...all, [tabKey]: next }));
    if (isActiveTab) {
      setActiveView((prev) => (sameWikiView(prev, next) ? prev : next));
    }
  }, []);

  const captureContextForTab = useCallback(async (tabKey?: string) => {
    const ctrl = (tabKey ? controllersByTabRef.current.get(tabKey) : null) ?? controllerRef.current;
    return (await ctrl?.captureContext()) ?? {};
  }, []);

  return useMemo<ConversationSidebarExtension | null>(() => {
    if (!project) return null;
    const pendingProposals = activeView?.pendingProposalCount ?? 0;
    const statusDot: ConversationSidebarExtension["statusDot"] = project.wikiCurating
      ? { tone: "busy", label: tr("正在沉淀项目资料…", "Curating project library…") }
      : pendingProposals > 0
        ? {
            tone: "warn",
            label: tr("{count} 条待审资料库提案", "{count} pending library proposals", { count: pendingProposals }),
          }
        : hasUnreadAsyncWikiUpdate
          ? {
              tone: "ready",
              label: tr("本任务有新的后台资料沉淀", "New background library update in this task"),
            }
          : undefined;
    const badge = matterWikiUpdateCount && matterWikiUpdateCount > 0 ? matterWikiUpdateCount : undefined;

    const wikiFallbackLabel = tr("{name} · 资料库", "{name} · Wiki", { name: project.name });
    const workbenchSource = buildWikiSidebarWorkbenchSource(
      project,
      activeView,
      () => captureContextForTab(),
      wikiFallbackLabel,
    );

    return {
      id: "wiki",
      label: tr("资料库", "Wiki"),
      icon: "wiki",
      keepAlive: true,
      badge,
      statusDot,
      workbenchSource,
      resolveTabLabel: (tab) => {
        const view = activeViewsByTab[tab.id];
        if (view?.pane === "doc" && view.title?.trim()) return view.title.trim();
        return tr("资料库", "Wiki");
      },
      renderTabIcon: (tab) => {
        const view = activeViewsByTab[tab.id];
        if (view?.pane !== "doc") return null;
        const kind = detectArtifactPreviewKind({
          name: view.relativePath || view.title || "document.md",
          mimeType: "text/markdown",
        });
        return (
          <span className="pp-ws-tab-file-icon" data-kind={kind}>
            <FileTypeIcon kind={kind} />
          </span>
        );
      },
      resolveTabWorkbenchSource: (tab) => buildWikiSidebarWorkbenchSource(
        project,
        activeViewsByTab[tab.id] ?? null,
        () => captureContextForTab(tab.id),
        wikiFallbackLabel,
      ),
      onReselect: () => {
        controllerRef.current?.backToTree();
      },
      onTabReselect: (tab) => {
        (controllersByTabRef.current.get(tab.id) ?? controllerRef.current)?.backToTree();
      },
      onEscape: () => controllerRef.current?.handleEscape() ?? false,
      onTabEscape: (tab) => (controllersByTabRef.current.get(tab.id) ?? controllerRef.current)?.handleEscape() ?? false,
      renderHeaderActions: ({ usesExternalHeader, tab }) => {
        const tabKey = tab?.id ?? "default";
        const tabView = activeViewsByTab[tabKey] ?? activeView;
        const getCtrl = () => controllersByTabRef.current.get(tabKey) ?? controllerRef.current;
        return (
          <>
            <Tooltip content={tr("刷新资料库", "Refresh library")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label={tr("刷新资料库", "Refresh library")}
                onClick={() => getCtrl()?.refresh()}
              >
                <SidebarRefreshGlyph spinning={tabView?.treeLoading} />
              </button>
            )} />
            <Tooltip content={revealInFileManagerLabel()} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
                aria-label={revealInFileManagerLabel()}
                onClick={() => getCtrl()?.revealInFinder()}
              >
                <SidebarFinderGlyph />
              </button>
            )} />
          </>
        );
      },
      renderContent: ({ open, active, isSplitView, tab }) => {
        const tabKey = tab?.id ?? "default";
        const tabControllerRef = {
          get current() {
            return controllersByTabRef.current.get(tabKey) ?? null;
          },
          set current(val: ProjectWikiController | null) {
            if (val) controllersByTabRef.current.set(tabKey, val);
            else controllersByTabRef.current.delete(tabKey);
            if (active || !controllerRef.current) {
              controllerRef.current = val;
            }
          },
        };
        return (
          <WikiSidebarSession key={project.id} open={open && active}>
            <ProjectWikiView
              project={project}
              matterId={matterId}
              sidebarMode={isSplitView ? "split" : "compact"}
              active={open && active}
              revealRequest={active && revealRequest?.projectId === project.id ? revealRequest : null}
              onConsumeRevealRequest={onConsumeRevealRequest}
              onOpenLink={onOpenLink}
              onQuoteSelection={onQuoteSelection}
              onBootstrapProject={onBootstrapProject}
              onCreateTaskFromDoc={onCreateTaskFromDoc}
              onProjectsChanged={onProjectsChanged}
              onActiveViewChange={(next) => handleTabActiveViewChange(tabKey, active, next)}
              controllerRef={tabControllerRef}
            />
          </WikiSidebarSession>
        );
      },
    };
  }, [
    project,
    matterId,
    activeView,
    activeViewsByTab,
    matterWikiUpdateCount,
    hasUnreadAsyncWikiUpdate,
    captureContextForTab,
    tr,
    revealRequest,
    onConsumeRevealRequest,
    onOpenLink,
    onQuoteSelection,
    onBootstrapProject,
    onCreateTaskFromDoc,
    onProjectsChanged,
    handleTabActiveViewChange,
  ]);
}
