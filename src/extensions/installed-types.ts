import type { ContextField, ToolLayout } from "../../packages/sdk/index.js";
export type { ToolLayout } from "../../packages/sdk/index.js";

export interface CustomTool {
  type: "custom";
  entry: string;
}

export interface InstalledSearchContribution {
  layout: ToolLayout;
  enterLabel: string;
}

export interface InstalledManifest {
  schemaVersion: 2;
  id: string;
  title: string;
  iconDataUrl?: string;
  keywords: string[];
  capabilities: ("agent.open" | "agent.tools" | "ai.generateText" | "clipboard.capture" | "clipboard.writeImage" | "clipboard.writeText"
    | "screen.pickColor" | "files.save" | "files.search" | "homebrew.manage" | "hosts.manage" | "mole.manage" | "records")[];
  contextInputs?: ContextField[];
  matcher?: string | null;
  search?: InstalledSearchContribution | null;
  tool: CustomTool;
}
