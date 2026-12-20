import { createContext } from "react";
import type { KeylineMarkdownWorkspaceState, MatterReplyInteractionState } from "../../panels/AgentSnippetCard";

export const MobileCardInteraction = createContext<MatterReplyInteractionState>({});
export const MobileCardWorkspace = createContext<Pick<KeylineMarkdownWorkspaceState, "agents" | "matters"> & {
  onOpenLink: (href: string) => void;
}>({ agents: [], matters: [], onOpenLink: () => {} });
