import type { MessageReference } from "../../packages/agent/protocol.ts";
import type { BrowserReference } from "../../packages/agent/browser/references.ts";
import type { ComposerContextRefInput, SlashCommandId } from "../../packages/agent/composer-commands.ts";
import {
  extractNormalizedSelectionText,
  MAX_DRAFT_QUOTES,
} from "../shared/conversation-selection-quote.ts";

export interface AgentDraftQuote {
  id: string;
  text: string;
  sourceLabel?: string;
  includeSourceInPrompt?: boolean;
}

export interface AgentDraftAttachment {
  id: string;
  name: string;
  type?: string;
  size?: number;
  file?: File;
  browserSource?: string;
  selectedText?: string;
  contextId?: string;
  artifactId?: string;
  /** Applies only on an explicit follow-up to this exact task. */
  workRelation?: {taskId:string;previousId?:string;batch?:string};
}

export interface AgentDraftCommand {
  id: SlashCommandId;
  label: string;
  title: string;
  placeholderHint?: string;
  allowEmptyBody?: boolean;
}

export interface AgentDraftSkillRef {
  id: string;
  name: string;
  description?: string;
}

export type AgentDraftContextRef = ComposerContextRefInput;

export function addBrowserReference(draft: AgentDraft, ref: BrowserReference): AgentDraft {
  const refs = draft.contextRefs ?? [];
  if (refs.some((existing) => existing.id === ref.id)) return draft;
  return { ...draft, requestId: crypto.randomUUID(), contextRefs: [...refs, ref] };
}

export function addAgentDraftQuote(
  draft: AgentDraft,
  quote: { text: string; sourceLabel?: string; includeSourceInPrompt?: boolean },
): AgentDraft {
  const cleanText = extractNormalizedSelectionText(quote.text);
  if (!cleanText) return draft;
  const existing = draft.quotes ?? [];
  if (existing.some((item) => item.text === cleanText)) return draft;
  const sourceLabel = quote.sourceLabel?.trim() || undefined;
  const nextQuote: AgentDraftQuote = {
    id: crypto.randomUUID(),
    text: cleanText,
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(quote.includeSourceInPrompt ? { includeSourceInPrompt: true } : {}),
  };
  const nextQuotes = existing.length >= MAX_DRAFT_QUOTES
    ? [...existing.slice(existing.length - MAX_DRAFT_QUOTES + 1), nextQuote]
    : [...existing, nextQuote];
  return {
    ...draft,
    requestId: crypto.randomUUID(),
    quotes: nextQuotes,
  };
}

export interface AgentDraft {
  requestId: string;
  text: string;
  attachments: AgentDraftAttachment[];
  replyTo?: MessageReference;
  task?: { id: string; title: string };
  command?: AgentDraftCommand;
  skills?: AgentDraftSkillRef[];
  contextRefs?: AgentDraftContextRef[];
  quotes?: AgentDraftQuote[];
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

export function draftWorkRelations(taskId: string, files: readonly AgentDraftAttachment[]) {
  const relations = files.flatMap(({workRelation:link},index) =>
    link?.taskId===taskId && (link.previousId || link.batch)
      ? [{index,previousId:link.previousId,batch:link.batch}] : []);
  return relations.length ? {workRelations:relations} : {};
}
