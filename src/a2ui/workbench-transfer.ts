import type { WorkbenchForm } from "../panels/WorkbenchSchemaTool";
import type { ToolPanelHostProps } from "./ToolPanelHost";

export interface WorkbenchPanelProps extends ToolPanelHostProps {
  placement: "task" | "tool";
  version: string;
  transferId?: number;
  form?: WorkbenchForm;
}

/** The source may have been opened normally, without a handoff nonce. */
export function canTransferPanel(from: WorkbenchPanelProps, to: WorkbenchPanelProps, request: number | null): boolean {
  return from.placement !== to.placement
    && request !== null && to.transferId === request
    && !!from.returnOrgId && from.returnOrgId === to.returnOrgId
    && from.toolId === to.toolId && from.version === to.version
    && !!from.form === !!to.form
    && from.uiKind === to.uiKind && from.pluginSlug === to.pluginSlug
    && from.pluginToolSlug === to.pluginToolSlug
    && JSON.stringify(from.initialInput ?? {}) === JSON.stringify(to.initialInput ?? {});
}
