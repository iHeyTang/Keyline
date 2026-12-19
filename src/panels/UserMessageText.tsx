import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  createContext,
  memo,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { MentionableAgent } from "../../packages/agent/agent-mention.ts";
import type {
  ComposerSkillItem,
  ComposerSlashCommand,
  PlaybookLike,
} from "../../packages/agent/composer-commands.ts";
import {
  detectUnfencedCodeBlock,
  normalizeCodeLanguage,
} from "../../packages/agent/code-syntax.ts";
import { renderHighlightedCode } from "../shared/code-highlight";
import { parseUserBubbleContent } from "../shared/composer-syntax";
import { useI18n } from "../shared/i18n";
import {
  remarkUserMessageMarkdown,
  transformUserMarkdownUrl,
} from "./user-message-markdown";

export interface UserMessageTextProps {
  text: string;
  agents?: readonly MentionableAgent[];
  commands?: readonly Pick<ComposerSlashCommand, "id" | "name" | "label" | "title" | "aliases">[];
  playbooks?: readonly Pick<PlaybookLike, "id" | "title" | "slashSlug">[];
  skills?: readonly Pick<ComposerSkillItem, "id" | "name">[];
  onOpenAgent?: (agentId: string) => void;
  onOpenLink?: (href: string) => void;
}

interface UserMessageRenderContextValue {
  onOpenAgent?: (agentId: string) => void;
  onOpenLink?: (href: string) => void;
}

const UserMessageRenderContext = createContext<UserMessageRenderContextValue>({});

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined") return false;
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

function UserMarkdownCodeBlock({
  source,
  language,
  children,
  preProps,
}: {
  source: string;
  language?: string;
  children: ReactNode;
  preProps: Record<string, unknown>;
}) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  const effectiveLang = useMemo(() => {
    const normalized = normalizeCodeLanguage(language);
    if (normalized !== "plain") return normalized;
    return detectUnfencedCodeBlock(source)?.language ?? "plain";
  }, [language, source]);
  const highlighted = useMemo(
    () => (effectiveLang !== "plain" ? renderHighlightedCode(source, effectiveLang) : null),
    [effectiveLang, source],
  );

  const handleCopy = () => {
    const run = isTauri()
      ? invoke("copy_text", { text: source }).catch(() => navigator.clipboard.writeText(source))
      : navigator.clipboard.writeText(source);
    void Promise.resolve(run).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  return (
    <div className="pp-user-md-code-block" data-language={effectiveLang !== "plain" ? effectiveLang : undefined}>
      {source.trim().length > 0 && (
        <div className="pp-user-md-code-actions" role="toolbar" aria-label={tr("代码块操作", "Code block actions")}>
          <button
            type="button"
            className="pp-user-md-code-copy"
            onClick={handleCopy}
          >
            {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
          </button>
        </div>
      )}
      <pre {...preProps}>
        {highlighted ? <code className={`language-${effectiveLang}`}>{highlighted}</code> : children}
      </pre>
    </div>
  );
}

const UserMarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  const code = node?.children.length === 1 ? node.children[0] : undefined;
  if (code?.type !== "element" || code.tagName !== "code") {
    return <pre {...props}>{children}</pre>;
  }
  const classes = code.properties?.className;
  const primaryLang = Array.isArray(classes)
    ? classes.map((name) => String(name).replace(/^language-/, "")).find((lang) => lang.trim().length > 0)
    : undefined;
  const source = code.children
    .map((part) => (part.type === "text" ? part.value : ""))
    .join("")
    .trimEnd();
  return (
    <UserMarkdownCodeBlock source={source} language={primaryLang} preProps={props as Record<string, unknown>}>
      {children}
    </UserMarkdownCodeBlock>
  );
};

const UserMarkdownAnchor: Components["a"] = ({
  node: _,
  href,
  children,
  ...attributes
}) => {
  const { onOpenLink } = useContext(UserMessageRenderContext);
  if (!href) return <span>{children}</span>;
  return (
    <a
      {...attributes}
      href={href}
      tabIndex={0}
      className="pp-user-md-link"
      title={href}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        if (hasActiveTextSelection()) return;
        onOpenLink?.(href);
      }}
      onAuxClick={(event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
      }}
    >
      {children}
    </a>
  );
};

type UserSyntaxSpanProps = ComponentProps<"span"> & {
  node?: unknown;
  "data-user-syntax"?: string;
  "data-kind"?: string;
  "data-agent-id"?: string;
  "data-agent-name"?: string;
  "data-command-title"?: string;
  "data-skill-name"?: string;
  "data-file-path"?: string;
};

const UserMarkdownSpan = ({
  node: _,
  "data-user-syntax": isUserSyntax,
  "data-kind": kind,
  "data-agent-id": agentId,
  "data-agent-name": agentName,
  "data-command-title": commandTitle,
  "data-skill-name": skillName,
  "data-file-path": filePath,
  children,
  ...rest
}: UserSyntaxSpanProps) => {
  const { tr } = useI18n();
  const { onOpenAgent } = useContext(UserMessageRenderContext);

  if (isUserSyntax !== "true" || !kind) {
    return <span {...rest}>{children}</span>;
  }

  const rawText = typeof children === "string" ? children : "";
  const canOpenPartner = kind === "partner" && Boolean(onOpenAgent && agentId);
  const title = kind === "partner"
    ? (canOpenPartner
        ? tr("点击前往与「{name}」的对话", "Open conversation with {name}", { name: agentName ?? rawText.slice(1) })
        : tr("提及伙伴：{name}", "Mentioned Partner: {name}", { name: agentName ?? rawText.slice(1) }))
    : kind === "command"
      ? tr("指令：{command}", "Command: {command}", { command: commandTitle || rawText })
      : kind === "skill"
        ? tr("技能：{name}", "Skill: {name}", { name: skillName ?? rawText.slice(1) })
        : tr("引用路径：{path}", "Referenced path: {path}", { path: filePath ?? rawText.slice(1) });

  return (
    <span
      className="pp-user-syntax-pill"
      data-kind={kind}
      data-clickable={canOpenPartner || undefined}
      role={canOpenPartner ? "button" : undefined}
      tabIndex={canOpenPartner ? 0 : undefined}
      title={title}
      onClick={canOpenPartner ? () => {
        if (hasActiveTextSelection()) return;
        if (agentId) onOpenAgent?.(agentId);
      } : undefined}
      onKeyDown={canOpenPartner ? (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (agentId) onOpenAgent?.(agentId);
        }
      } : undefined}
    >
      {children}
    </span>
  );
};

const UserMarkdownImage: Components["img"] = ({ node: _, alt }) => (
  alt ? <span className="pp-user-md-image">{alt}</span> : null
);

const UserMarkdownTable: Components["table"] = ({ node: _, children }) => {
  const { tr } = useI18n();
  return (
    <div className="pp-user-md-table" role="region" aria-label={tr("表格", "Table")} tabIndex={0}>
      <table>{children}</table>
    </div>
  );
};

// Keep component identities module-stable so React never unmounts/remounts
// interactive <a> or @partner pill nodes mid-click across parent re-renders.
const USER_MARKDOWN_COMPONENTS: Components = {
  pre: UserMarkdownPre,
  a: UserMarkdownAnchor,
  span: UserMarkdownSpan as Components["span"],
  img: UserMarkdownImage,
  table: UserMarkdownTable,
};

export const UserMessageText = memo(function UserMessageText({
  text,
  agents,
  commands,
  playbooks,
  skills,
  onOpenAgent,
  onOpenLink,
}: UserMessageTextProps) {
  const { directives, body } = useMemo(() => parseUserBubbleContent(text), [text]);
  const remarkPlugins = useMemo<NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]>>(
    () => [
      [remarkGfm, { singleTilde: false }],
      [remarkUserMessageMarkdown, { agents, commands, playbooks, skills }],
    ],
    [agents, commands, playbooks, skills],
  );
  const renderContext = useMemo<UserMessageRenderContextValue>(
    () => ({ onOpenAgent, onOpenLink }),
    [onOpenAgent, onOpenLink],
  );

  if (!text) return null;

  return (
    <>
      {directives.length > 0 && (
        <div className="pp-user-bubble-directives">
          {directives.map((dir, index) => (
            <span
              key={`${dir.kind}:${dir.token ?? dir.label}:${index}`}
              className="pp-user-directive-chip"
              data-kind={dir.kind}
              title={dir.raw}
            >
              {dir.token && (
                <span className="pp-user-directive-token">{dir.token}</span>
              )}
              {dir.kind === "skill" && (
                <span className="pp-user-directive-glyph" aria-hidden="true">✦</span>
              )}
              {(dir.kind === "file" || dir.kind === "dir" || dir.kind === "doc" || dir.kind === "browser") && (
                <span className="pp-user-directive-glyph" aria-hidden="true">@</span>
              )}
              <span className="pp-user-directive-label">{dir.label}</span>
            </span>
          ))}
        </div>
      )}
      {body && (
        <div className="pp-user-bubble-markdown">
          <UserMessageRenderContext.Provider value={renderContext}>
            <Markdown
              remarkPlugins={remarkPlugins}
              urlTransform={transformUserMarkdownUrl}
              components={USER_MARKDOWN_COMPONENTS}
            >
              {body}
            </Markdown>
          </UserMessageRenderContext.Provider>
        </div>
      )}
    </>
  );
});
