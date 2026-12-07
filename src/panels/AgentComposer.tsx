import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import { AgentTopicGlyph } from "./AgentGlyph";
import { Button } from "../../packages/ui/index.js";
import {
  agentMonogram,
  findTrailingMentionQuery,
  matchAgentMentionQuery,
  type MentionableAgent,
} from "../../packages/agent/agent-mention.ts";
import { addAgentDraftInput, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";

export type DraftUpdate = Dispatch<SetStateAction<AgentDraft>>;
export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const MAX_ATTACHMENTS = 6;

export function AgentComposer({ draft, onDraftChange, composer, label, placeholder, pending, available,
  onSubmit, onOpenTask, onOpenMessage, leadingAction, runActions, showStop, notice, recipient, mentionAgents = [] }: {
  draft: AgentDraft;
  onDraftChange: DraftUpdate;
  composer: RefObject<HTMLTextAreaElement | null>;
  label: string;
  placeholder: string;
  pending: boolean;
  available: boolean;
  onSubmit(draft: AgentDraft): Promise<void>;
  onOpenTask(id: string): void;
  onOpenMessage(id: string): void;
  leadingAction?: ReactNode;
  runActions?: ReactNode;
  showStop: boolean;
  notice?: string;
  recipient?: string;
  mentionAgents?: MentionableAgent[];
}) {
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const [caret, setCaret] = useState<number | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const composing = useRef(false);
  const canSend = available && !pending && !picking && Boolean(draft.text.trim() || draft.attachments.length);

  const activeMention = useMemo(() => {
    if (pending || mentionAgents.length === 0) return null;
    const pos = caret === null ? draft.text.length : Math.min(caret, draft.text.length);
    return findTrailingMentionQuery(draft.text, pos);
  }, [draft.text, caret, mentionAgents.length, pending]);

  const mentionMatches = useMemo(() => {
    if (!activeMention) return [];
    const ranked: { agent: MentionableAgent; rank: number }[] = [];
    for (const agent of mentionAgents) {
      if (agent.archived) continue;
      const rank = matchAgentMentionQuery(agent, activeMention.query);
      if (rank < Infinity) ranked.push({ agent, rank });
    }
    ranked.sort((a, b) => a.rank - b.rank);
    return ranked.slice(0, 6).map((item) => item.agent);
  }, [activeMention, mentionAgents]);

  const mentionKey = activeMention ? `${activeMention.start}:${activeMention.query}` : null;
  const mentionOpen = Boolean(activeMention && mentionMatches.length > 0 && dismissedMentionKey !== mentionKey);

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionKey]);

  const pickMention = (agent: MentionableAgent) => {
    if (!activeMention) return;
    const inserted = `@${agent.name} `;
    const nextText = `${draft.text.slice(0, activeMention.start)}${inserted}${draft.text.slice(activeMention.end)}`;
    const nextCaret = activeMention.start + inserted.length;
    setDismissedMentionKey(null);
    setCaret(nextCaret);
    onDraftChange((current) => ({ ...current, text: nextText, requestId: crypto.randomUUID() }));
    requestAnimationFrame(() => {
      const el = composer.current;
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };
  useLayoutEffect(() => {
    const input = composer.current;
    if (!input) return;
    function fit() {
      if (!input || !input.clientWidth) return;
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    }
    fit();
    let width = input.clientWidth;
    let frame = 0;
    const resize = new ResizeObserver(() => {
      if (input.clientWidth === width || frame) return;
      // A width change can rewrap the draft. Set its new height after resize delivery.
      frame = requestAnimationFrame(() => {
        frame = 0;
        width = input.clientWidth;
        fit();
      });
    });
    resize.observe(input);
    return () => {
      resize.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [composer, draft.text]);

  function send() {
    if (!canSend) return;
    setError("");
    void onSubmit(draft).catch((failure) => setError(displayError(failure)));
  }

  function addFiles(files: File[]) {
    if (!files.length || pending || picking) return;
    const localFiles = [...draft.attachments.flatMap((attachment) => attachment.file ? [attachment.file] : []), ...files];
    if (localFiles.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENT_BYTES
      || draft.attachments.length + files.length > MAX_ATTACHMENTS) {
      setError("每次最多添加 6 个附件，合计不超过 16 MB。");
      return;
    }
    setError("");
    onDraftChange((current) => addAgentDraftInput(current, "", files.map((file) => ({
      id: crypto.randomUUID(), name: file.name, type: file.type, file,
    }))));
  }

  async function pickFiles() {
    const limit = MAX_ATTACHMENTS - draft.attachments.length;
    if (pending || picking || limit < 1) return;
    setPicking(true);
    setError("");
    try {
      const attachments = await invoke<AgentDraftAttachment[]>("agent_pick_files", { limit });
      onDraftChange((current) => addAgentDraftInput(current, "", attachments));
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      setPicking(false);
      composer.current?.focus({ preventScroll: true });
    }
  }

  return <form className="agent-composer" onSubmit={(event) => { event.preventDefault(); send(); }}
    onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={(event) => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      addFiles(Array.from(event.dataTransfer.files));
    }}>
    {(error || notice) && <p className="agent-composer-notice keyline-error-text" role="alert">{error || notice}</p>}
    <div className="agent-composer-box keyline-editor-surface">
      {mentionOpen && (
        <div className="agent-mention-popover" role="listbox" aria-label="选择要提及的智能体">
          {mentionMatches.map((agent, index) => {
            const active = index === (mentionIdx % mentionMatches.length);
            return (
              <button
                key={agent.id}
                type="button"
                role="option"
                aria-selected={active}
                className="agent-mention-item"
                onMouseEnter={() => setMentionIdx(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pickMention(agent);
                }}
              >
                <span className="agent-mention-avatar" aria-hidden="true">
                  {agentMonogram(agent.name)}
                </span>
                <span className="agent-mention-copy">
                  <span className="agent-mention-name">{agent.name}</span>
                  {(agent.roleTitle || agent.description) && (
                    <span className="agent-mention-sub">{agent.roleTitle || agent.description}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {recipient && <div className="agent-composer-recipient" title={recipient}><AgentTopicGlyph create={false} />
        <span>回复{recipient === "新话题" ? "新话题" : `「${recipient}」`}</span>
      </div>}
      {(draft.task || draft.replyTo) && <div className="agent-draft-references">
        {draft.task && <div className="agent-draft-reference">
          <button className="agent-draft-reference-link" type="button" onClick={() => draft.task && onOpenTask(draft.task.id)}>
            <strong>继续任务</strong><span>{draft.task.title}</span>
          </button>
          <Button variant="text" size="small" iconOnly disabled={pending} aria-label="移除任务"
            onClick={() => onDraftChange((current) => ({ ...current, task: undefined, requestId: crypto.randomUUID() }))}>×</Button>
        </div>}
        {draft.replyTo && <div className="agent-draft-reference">
          <button className="agent-draft-reference-link" type="button" onClick={() => draft.replyTo && onOpenMessage(draft.replyTo.id)}>
            <strong>引用{draft.replyTo.role === "user" ? "你的消息" : " Agent"}</strong><span>{draft.replyTo.excerpt}</span>
          </button>
          <Button variant="text" size="small" iconOnly disabled={pending} aria-label="移除引用"
            onClick={() => onDraftChange((current) => ({ ...current, replyTo: undefined, requestId: crypto.randomUUID() }))}>×</Button>
        </div>}
      </div>}
      <div className="agent-attachments">
        {draft.attachments.map((attachment) => <span key={attachment.id}>
          <b title={attachment.name}>{attachment.name}</b>
          <Button variant="text" size="small" iconOnly disabled={pending} aria-label={`移除 ${attachment.name}`}
            onClick={() => onDraftChange((current) => ({ ...current, requestId: crypto.randomUUID(),
              attachments: current.attachments.filter((item) => item.id !== attachment.id) }))}>×</Button>
        </span>)}
      </div>
      <textarea aria-label={label} ref={composer} rows={1} value={draft.text} disabled={pending}
        placeholder={placeholder}
        onChange={(event) => {
          const text = event.target.value;
          setCaret(event.target.selectionStart ?? text.length);
          setDismissedMentionKey(null);
          onDraftChange((current) => ({ ...current, text, requestId: crypto.randomUUID() }));
        }}
        onSelect={(event) => {
          setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
        }}
        onPaste={(event) => { if (event.clipboardData.files.length) addFiles(Array.from(event.clipboardData.files)); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(event) => {
          composing.current = false;
          setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
        }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={(event) => {
          const isIme = composing.current || event.nativeEvent.isComposing || event.keyCode === 229;
          if (isIme) return;
          if (mentionOpen) {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setMentionIdx((prev) => (prev + 1) % mentionMatches.length);
              return;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              setMentionIdx((prev) => (prev - 1 + mentionMatches.length) % mentionMatches.length);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setDismissedMentionKey(mentionKey);
              return;
            }
            if ((event.key === "Enter" && !event.shiftKey && !event.altKey) || event.key === "Tab") {
              event.preventDefault();
              const chosen = mentionMatches[mentionIdx % mentionMatches.length];
              if (chosen) pickMention(chosen);
              return;
            }
          }
          if (event.key !== "Enter" || event.shiftKey || event.altKey || event.defaultPrevented) return;
          event.preventDefault();
          if (!event.repeat) void send();
        }} />
      <div className="agent-composer-footer">
        <Button variant="text" iconOnly aria-label="添加附件" title="添加附件"
          disabled={pending || picking || draft.attachments.length >= MAX_ATTACHMENTS} onClick={() => void pickFiles()}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M15.54 8.2 9 14.75a2.6 2.6 0 0 1-3.68-3.67l6.6-6.6a1.6 1.6 0 1 1 2.27 2.25L8 12.93" />
          </svg>
        </Button>
        {leadingAction}
        <div className="agent-composer-submit">
          {runActions}
          {!showStop && <Button variant="filled" iconOnly type="submit" disabled={!canSend} aria-label="发送"
              title="回车发送 · Shift+回车换行" aria-keyshortcuts="Enter">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 12.5v-9m-3.5 3.5L8 3.5 11.5 7" />
              </svg>
            </Button>}
        </div>
      </div>
    </div>
  </form>;
}

function displayError(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "操作失败，请重试。";
}
