import { memo, useId, useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";

interface AgentMarkdownProps {
  text: string;
  incomplete: boolean;
  onOpenLink: (href: string) => void;
}

const internalLink = /^keyline:\/\/(message|task)\/([a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$/u;

export function agentInternalLink(href: string) {
  const match = href.match(internalLink);
  return match?.[0] === href ? { kind: match[1], id: match[2].toLowerCase() } : undefined;
}

function externalUrl(href: string): string | undefined {
  if (!/^https?:\/\//i.test(href)) return undefined;
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

export const AgentMarkdown = memo(function AgentMarkdown({ text, incomplete, onOpenLink }: AgentMarkdownProps) {
  const footnotePrefix = `agent-footnote-${useId()}-`;
  const footnoteLabelId = `${footnotePrefix}label`;
  const components = useMemo<Components>(() => ({
    a: ({ node: _, href, children, "aria-describedby": description, ...attributes }) => {
      if (!href) return <span>{children}</span>;
      if (href.startsWith(`#${footnotePrefix}`)) {
        return <a {...attributes} href={href}
          aria-describedby={description === "footnote-label" ? footnoteLabelId : description}>{children}</a>;
      }
      const internal = agentInternalLink(href);
      const title = internal ? internal.kind === "task" ? "查看任务" : "查看原消息" : href;
      return <button type="button" role="link" className="agent-markdown-link" title={title}
        onClick={() => onOpenLink(href)}>{children}</button>;
    },
    h2: ({ node: _, id, ...attributes }) =>
      <h2 {...attributes} id={id === "footnote-label" ? footnoteLabelId : id} />,
    img: ({ alt }) => alt ? <span className="agent-markdown-image">{alt}</span> : null,
    table: ({ children }) => <div className="agent-markdown-table" role="region" aria-label="表格" tabIndex={0}>
      <table>{children}</table>
    </div>,
  }), [footnoteLabelId, footnotePrefix, onOpenLink]);

  return <div className="agent-answer agent-markdown">
    <Markdown
      skipHtml
      remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
      remarkRehypeOptions={{
        clobberPrefix: footnotePrefix,
        footnoteLabel: "脚注",
        footnoteLabelProperties: {},
        footnoteBackLabel: "返回引用处",
      }}
      urlTransform={(url, key) => {
        if (key !== "href") return;
        if (url.startsWith(`#${footnotePrefix}`) || agentInternalLink(url)) return url;
        return externalUrl(url);
      }}
      components={components}
    >
      {incomplete ? remend(text, { katex: false, linkMode: "text-only", singleTilde: false }) : text}
    </Markdown>
  </div>;
});
