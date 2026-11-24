import type { ToolLayout } from "../../packages/sdk/index.js";
export type { ToolLayout } from "../../packages/sdk/index.js";

export interface CustomTool {
  type: "custom";
  entry: string;
  toolbar?: string | null;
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
  capabilities: ("agent.tools" | "ai.generateText" | "clipboard.capture" | "clipboard.writeImage" | "clipboard.writeText"
    | "files.save" | "files.search" | "homebrew.manage" | "hosts.manage" | "mole.manage" | "records")[];
  matcher?: string | null;
  search?: InstalledSearchContribution | null;
  tool: CustomTool;
}
