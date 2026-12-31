import { createContext, useContext, type ReactNode } from "react";

export interface EmbeddedMatterShell {
  onBack: () => void;
  backLabel: string;
  onOpenInWorkbench: () => void;
  openLabel: string;
  openTitle?: string;
  composerActions?: ReactNode;
}

// Host shell contract for embedded MatterXrayView (Tools sidebar, Browser sidebar, etc.).
export const EmbeddedMatterShellContext = createContext<EmbeddedMatterShell | null>(null);

// Legacy context kept for composer-only action injection and direct unit tests.
export const ToolConversationContext = createContext<ReactNode>(null);

export function useEmbeddedMatterShell(): EmbeddedMatterShell | null {
  return useContext(EmbeddedMatterShellContext);
}

export function useToolConversationActions(): ReactNode {
  const shell = useContext(EmbeddedMatterShellContext);
  const legacy = useContext(ToolConversationContext);
  return shell?.composerActions ?? legacy;
}
