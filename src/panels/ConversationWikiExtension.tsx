import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TaskProject } from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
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
  revealRequest?: ProjectWikiRevealRequest | null;
  onConsumeRevealRequest?: () => void;
  onOpenLink: (url: string) => void;
  onBootstrapProject?: (project: TaskProject) => Promise<void> | void;
  onCreateTaskFromDoc?: (opts: { projectId: string; initialText: string }) => void;
  onProjectsChanged?: () => void;
}

export function useConversationWikiExtension({
  project,
  revealRequest,
  onConsumeRevealRequest,
  onOpenLink,
  onBootstrapProject,
  onCreateTaskFromDoc,
  onProjectsChanged,
}: UseConversationWikiExtensionOptions): ConversationSidebarExtension | null {
  const { tr } = useI18n();
  const controllerRef = useRef<ProjectWikiController | null>(null);
  const [activeView, setActiveView] = useState<ProjectWikiActiveView | null>(null);

  useEffect(() => {
    setActiveView(null);
    controllerRef.current = null;
  }, [project?.id]);

  const handleActiveViewChange = useCallback((next: ProjectWikiActiveView) => {
    setActiveView((prev) => {
      if (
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
        && prev.wikiRootPath === next.wikiRootPath
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const captureContext = useCallback(async () => {
    return (await controllerRef.current?.captureContext()) ?? {};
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
        : undefined;

    const workbenchSource = buildWikiSidebarWorkbenchSource(
      project,
      activeView,
      captureContext,
      tr("{name} · 资料库", "{name} · Wiki", { name: project.name }),
    );

    return {
      id: "wiki",
      label: tr("资料库", "Wiki"),
      icon: "wiki",
      keepAlive: true,
      statusDot,
      workbenchSource,
      onReselect: () => {
        controllerRef.current?.backToTree();
      },
      onEscape: () => controllerRef.current?.handleEscape() ?? false,
      renderHeaderActions: ({ usesExternalHeader }) => (
        <>
          <Tooltip content={tr("刷新资料库", "Refresh library")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={tr("刷新资料库", "Refresh library")}
              onClick={() => controllerRef.current?.refresh()}
            >
              <SidebarRefreshGlyph spinning={activeView?.treeLoading} />
            </button>
          )} />
          <Tooltip content={revealInFileManagerLabel()} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              aria-label={revealInFileManagerLabel()}
              onClick={() => controllerRef.current?.revealInFinder()}
            >
              <SidebarFinderGlyph />
            </button>
          )} />
        </>
      ),
      renderContent: ({ open, active, isSplitView }) => (
        <WikiSidebarSession key={project.id} open={open && active}>
          <ProjectWikiView
            project={project}
            sidebarMode={isSplitView ? "split" : "compact"}
            active={open && active}
            revealRequest={revealRequest?.projectId === project.id ? revealRequest : null}
            onConsumeRevealRequest={onConsumeRevealRequest}
            onOpenLink={onOpenLink}
            onBootstrapProject={onBootstrapProject}
            onCreateTaskFromDoc={onCreateTaskFromDoc}
            onProjectsChanged={onProjectsChanged}
            onActiveViewChange={handleActiveViewChange}
            controllerRef={controllerRef}
          />
        </WikiSidebarSession>
      ),
    };
  }, [
    project,
    activeView,
    captureContext,
    tr,
    revealRequest,
    onConsumeRevealRequest,
    onOpenLink,
    onBootstrapProject,
    onCreateTaskFromDoc,
    onProjectsChanged,
    handleActiveViewChange,
  ]);
}
