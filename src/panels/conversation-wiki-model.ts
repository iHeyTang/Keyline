import type { TaskProject } from "../../packages/agent/protocol.ts";
import type { ToolViewContext } from "../shared/tool-view-context";
import type { WorkbenchSource } from "./workbench-context";

export interface ProjectWikiActiveView {
  pane: "tree" | "doc";
  rootKey: string;
  relativePath: string;
  title: string;
  kind: "doc" | "asset";
  revision?: number;
  readonly?: boolean;
  isEditing: boolean;
  pendingProposalCount: number;
  treeLoading: boolean;
  wikiRootPath?: string;
}

export function buildWikiSidebarWorkbenchSource(
  project: Pick<TaskProject, "id" | "name">,
  view: ProjectWikiActiveView | null,
  capture?: () => Promise<ToolViewContext>,
  treeLabel?: string,
): WorkbenchSource {
  if (!view || view.pane === "tree") {
    return {
      kind: "wiki",
      key: JSON.stringify([project.id, "tree"]),
      label: treeLabel ?? `${project.name} · 资料库`,
      locator: JSON.stringify({ projectId: project.id, view: "tree" }),
      capture,
    };
  }
  return {
    kind: "wiki",
    key: JSON.stringify([project.id, view.rootKey, view.relativePath, view.revision ?? 0, view.isEditing]),
    label: view.title || view.relativePath,
    locator: JSON.stringify({ projectId: project.id, rootKey: view.rootKey, relativePath: view.relativePath }),
    capture,
  };
}
