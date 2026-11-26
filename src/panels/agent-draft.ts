import type { MessageReference } from "../../packages/agent/protocol.ts";

export interface AgentDraftAttachment {
  id: string;
  name: string;
  type?: string;
  file?: File;
  contextId?: string;
}

export interface AgentDraft {
  requestId: string;
  text: string;
  attachments: AgentDraftAttachment[];
  replyTo?: MessageReference;
  task?: { id: string; title: string };
}

export function emptyAgentDraft(): AgentDraft {
  return { requestId: crypto.randomUUID(), text: "", attachments: [] };
}

export function addAgentDraftInput(draft: AgentDraft, text: string, attachments: AgentDraftAttachment[]): AgentDraft {
  const next = [...draft.attachments];
  for (const attachment of attachments) {
    if (!next.some((item) => item.id === attachment.id || (item.file && item.file === attachment.file))) next.push(attachment);
  }
  const hasText = Boolean(text.trim()) && draft.text.trim() !== text.trim();
  if (!hasText && next.length === draft.attachments.length) return draft;
  return {
    ...draft,
    requestId: crypto.randomUUID(),
    text: hasText ? (draft.text.trim() ? draft.text + "\n\n" + text : text) : draft.text,
    attachments: next,
  };
}
