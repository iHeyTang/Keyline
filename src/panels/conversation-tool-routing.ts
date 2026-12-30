import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";

/** Tasks can browse enabled tools. Other conversations only expose an explicitly opened tool. */
export function resolveConversationSidebarTools(options: {
  tools: readonly ToolRegistryRecord[];
  selectedToolId: string | null;
  taskPicker?: boolean;
}) {
  const id = options.selectedToolId?.trim();
  const activeTool = id
    ? options.tools.find((tool) => tool.enabled && (tool.id === id || tool.slug === id)) ?? null
    : null;
  const enabledTools = options.taskPicker
    ? options.tools.filter((tool) => tool.enabled)
    : activeTool ? [activeTool] : [];
  return { activeTool, enabledTools };
}

export type ToolInternalLinkDestination =
  | { kind: "partner_sidebar"; toolId: string }
  | { kind: "matter_sidebar"; toolId: string }
  | { kind: "global_tools"; toolId?: string };

export function resolveToolInternalLinkDestination(options: {
  toolId?: string;
  matchedTool?: ToolRegistryRecord;
  section: "lobby" | "chat" | "tasks" | "tools" | "browser" | "automations" | "marketplace" | "settings";
  partnerConfigOpen: boolean;
  directPartnerChat?: boolean;
  mountedMatterId: string | null;
}): ToolInternalLinkDestination {
  const { toolId, matchedTool, section, partnerConfigOpen, mountedMatterId } = options;

  if (!toolId) {
    return { kind: "global_tools" };
  }

  if (matchedTool?.enabled) {
    if (section === "chat" && !partnerConfigOpen && !options.directPartnerChat) {
      return { kind: "partner_sidebar", toolId: matchedTool.id };
    }
    if ((section === "lobby" || section === "tasks" || section === "automations") && mountedMatterId) {
      return {
        kind: "matter_sidebar",
        toolId: matchedTool.id,
      };
    }
  }

  return {
    kind: "global_tools",
    toolId: matchedTool?.id ?? toolId,
  };
}
