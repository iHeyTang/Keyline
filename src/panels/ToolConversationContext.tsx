import { createContext, useContext, type ReactNode } from "react";

// Only the task embedded in a tool gets these controls above its existing composer.
export const ToolConversationContext = createContext<ReactNode>(null);

export function useToolConversationActions() {
  return useContext(ToolConversationContext);
}
