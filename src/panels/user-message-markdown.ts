import {
  tokenizeComposerSyntax,
  type ComposerSyntaxContext,
} from "../shared/composer-syntax.ts";
import { agentExternalUrl, agentInternalLink } from "./agent-links.ts";

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
}

const BLOCK_HTML_CONTAINERS = new Set(["root", "blockquote", "listItem"]);
const SKIP_SYNTAX_NODES = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "image",
  "imageReference",
  "definition",
  "footnoteDefinition",
  "userSyntaxPill",
]);

function convertHtmlToLiteralText(node: MdastNode): void {
  if (!Array.isArray(node.children) || node.children.length === 0) return;

  const isBlockContainer = BLOCK_HTML_CONTAINERS.has(node.type);
  const nextChildren: MdastNode[] = [];

  for (const child of node.children) {
    if (child.type === "html") {
      const value = child.value ?? "";
      if (isBlockContainer) {
        nextChildren.push({
          type: "paragraph",
          children: [{ type: "text", value }],
        });
      } else {
        const prev = nextChildren[nextChildren.length - 1];
        if (prev?.type === "text") {
          prev.value = (prev.value ?? "") + value;
        } else {
          nextChildren.push({ type: "text", value });
        }
      }
      continue;
    }

    convertHtmlToLiteralText(child);

    if (!isBlockContainer && child.type === "text") {
      const prev = nextChildren[nextChildren.length - 1];
      if (prev?.type === "text") {
        prev.value = (prev.value ?? "") + (child.value ?? "");
        continue;
      }
    }
    nextChildren.push(child);
  }

  node.children = nextChildren;
}

function splitSoftBreaks(node: MdastNode): void {
  if (!Array.isArray(node.children) || node.children.length === 0) return;

  const nextChildren: MdastNode[] = [];

  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string" && child.value.includes("\n")) {
      const parts = child.value.split(/\r?\n/);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (part.length > 0) {
          nextChildren.push({ type: "text", value: part });
        }
        if (i < parts.length - 1) {
          nextChildren.push({ type: "break" });
        }
      }
      continue;
    }

    splitSoftBreaks(child);
    nextChildren.push(child);
  }

  node.children = nextChildren;
}

function highlightComposerSyntax(
  node: MdastNode,
  syntaxContext: ComposerSyntaxContext,
  allowSlashAtParagraphStart: boolean,
): void {
  if (SKIP_SYNTAX_NODES.has(node.type)) return;
  if (!Array.isArray(node.children) || node.children.length === 0) return;

  const isTopLevelParagraph = allowSlashAtParagraphStart && node.type === "paragraph";
  let lineStart = isTopLevelParagraph;
  const nextChildren: MdastNode[] = [];

  for (const child of node.children) {
    if (child.type === "break") {
      nextChildren.push(child);
      if (isTopLevelParagraph) lineStart = true;
      continue;
    }

    if (child.type === "text") {
      const value = child.value ?? "";
      const segments = tokenizeComposerSyntax(value, {
        ...syntaxContext,
        allowLeadingSlash: lineStart,
      });
      if (segments.length === 1 && segments[0]!.kind === "text") {
        nextChildren.push(child);
      } else {
        for (const seg of segments) {
          if (seg.kind === "text") {
            nextChildren.push({ type: "text", value: seg.text });
            continue;
          }
          const hProperties: Record<string, unknown> = {
            className: ["pp-user-syntax-pill"],
            "data-user-syntax": "true",
            "data-kind": seg.kind,
          };
          if (seg.agentId) hProperties["data-agent-id"] = seg.agentId;
          if (seg.agentName) hProperties["data-agent-name"] = seg.agentName;
          if (seg.commandTitle) hProperties["data-command-title"] = seg.commandTitle;
          if (seg.skillName) hProperties["data-skill-name"] = seg.skillName;
          if (seg.filePath) hProperties["data-file-path"] = seg.filePath;

          nextChildren.push({
            type: "userSyntaxPill",
            data: {
              hName: "span",
              hProperties,
            },
            children: [{ type: "text", value: seg.text }],
          });
        }
      }
      if (isTopLevelParagraph && value.trim().length > 0) {
        lineStart = false;
      }
      continue;
    }

    // Only direct paragraph children of `root` can contain raw start-of-line `/command` tokens.
    const childCanMatchSlash = node.type === "root" && child.type === "paragraph";
    highlightComposerSyntax(child, syntaxContext, childCanMatchSlash);
    nextChildren.push(child);
    if (isTopLevelParagraph) lineStart = false;
  }

  node.children = nextChildren;
}

/**
 * Remark plugin tailored for user chat/task bubbles:
 * 1. Keeps literal angle-bracket tokens (e.g. `<agentId>`, `Array<T>`) safely escaped as text instead of dropping them.
 * 2. Preserves single line breaks (`\n`) inside paragraphs/lists/quotes as `<br>`.
 * 3. Highlights `@partner`, `@file`, `/command`, and `$skill` inline pills outside code blocks and links.
 */
export function remarkUserMessageMarkdown(syntaxContext?: ComposerSyntaxContext) {
  const ctx = syntaxContext ?? {};
  return (tree: MdastNode) => {
    convertHtmlToLiteralText(tree);
    splitSoftBreaks(tree);
    highlightComposerSyntax(tree, ctx, false);
  };
}

export function transformUserMarkdownUrl(url: string, key: string): string | undefined {
  if (key !== "href") return;
  if (agentInternalLink(url)) return url;
  return agentExternalUrl(url)?.href;
}
