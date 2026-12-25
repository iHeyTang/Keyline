import { useContext, useMemo, type ReactNode } from "react";
import {
  parseInlineA2UIBlock,
  parseInlineA2UIToolEmbed,
  parseStreamingA2UIBlock,
  type A2UIComponent,
  type A2UIToolEmbedSpec,
} from "../../../packages/agent/a2ui.ts";
import { InlineA2UICard } from "../../a2ui/InlineA2UICard";
import { AgentVisual } from "../../panels/AgentVisual";
import type { RichFenceKind } from "../../panels/agent-markdown-fence";
import { parseAgentSnippetBlock } from "../../panels/agent-snippets";
import {
  AgentSnippetBlock,
  KeylineMarkdownWorkspaceProvider,
  MatterReplyInteractionProvider,
} from "../../panels/AgentSnippetCard";
import { tr } from "../../shared/i18n";
import { MobileCardInteraction, MobileCardWorkspace } from "./mobile-card-context";
import "../../../packages/ui/segmented-capsule.css";
import "../../../packages/ui/controls.css";
import "../../../packages/ui/menu.css";
import "../../shared/code-highlight.css";
import "./mobile-cards.css";

// A transcript isn't a running tool. Keep field edits local until a deliberate
// button tap, and never focus the keyboard or capture paste on message arrival.
function mobileComponent(component: A2UIComponent): A2UIComponent {
  switch (component.type) {
    case "TextField":
      return { ...component, autoFocus: false, changeAction: undefined, submitAction: undefined };
    case "TextArea":
    case "Select":
    case "Switch":
    case "CheckboxGroup":
    case "RadioGroup":
    case "Slider":
      return { ...component, changeAction: undefined };
    case "Tabs":
      return { ...component, action: undefined };
    case "List":
      return { ...component, selectAction: undefined, activateAction: undefined };
    case "Table":
      return { ...component, selectAction: undefined };
    case "Drawer":
      return { ...component, closeAction: undefined, side: "bottom" };
    case "SplitPane":
      return { ...component, resizable: false };
    case "DiffView":
      if (component.mode === undefined || component.mode === "auto") {
        return { ...component, defaultMode: component.defaultMode ?? "unified" };
      }
      if (component.mode === "side-by-side" && component.allowModeSwitch !== true) {
        return { ...component, mode: "unified" };
      }
      return component;
    case "FileDrop":
      return { id: component.id, type: "Text", variant: "muted", visible: component.visible,
        text: tr("请在电脑端添加文件", "Add files on your computer") };
    default:
      return component;
  }
}

function parseBlock(kind: RichFenceKind, source: string, line: number, unclosed: boolean) {
  if (unclosed) {
    if (kind !== "a2ui") return null;
    const streamingSurface = parseStreamingA2UIBlock(source, `inline-stream-${line}`);
    if (!streamingSurface) return null;
    const components = Object.fromEntries(
      Object.entries(streamingSurface.components).map(([id, c]) => [id, mobileComponent(c)]),
    );
    return { surface: { ...streamingSurface, components }, streaming: true as const };
  }
  if (kind === "mermaid" || kind === "vega-lite") return { visual: { kind, source } } as const;
  if (kind === "card") return { cards: parseAgentSnippetBlock(source) };
  const tool = parseInlineA2UIToolEmbed(source);
  if (tool) return { tool };
  if (kind !== "a2ui") return null;
  const surface = parseInlineA2UIBlock(source, `inline-${line}`);
  if (!surface) return null;
  const components = Object.fromEntries(Object.entries(surface.components).map(([id, c]) => [id, mobileComponent(c)]));
  return { surface: { ...surface, components }, streaming: false as const };
}

function desktopTool(spec: A2UIToolEmbedSpec) {
  return (
    <div className="m-card-note">
      <strong>{spec.title || spec.toolId}</strong>
      {spec.subtitle && <div>{spec.subtitle}</div>}
      {spec.summary && <div>{spec.summary}</div>}
      <div>{tr("请在电脑端打开此工具", "Open this tool on your computer")}</div>
    </div>
  );
}

export default function MobileRichBlock({ kind, source, line = 0, unclosed = false, superseded, fallback }: {
  kind: RichFenceKind;
  source: string;
  line?: number;
  unclosed?: boolean;
  superseded: boolean;
  fallback: ReactNode;
}) {
  const interaction = useContext(MobileCardInteraction);
  const { onOpenLink, onOpenNewTask, agents, matters } = useContext(MobileCardWorkspace);
  const block = useMemo(() => parseBlock(kind, source, line, unclosed), [kind, source, line, unclosed]);
  if (!block) return fallback;
  if (block.visual) return <AgentVisual visual={block.visual} />;
  if (block.tool) return desktopTool(block.tool);
  if (block.surface) {
    return (
      <MatterReplyInteractionProvider {...interaction} onOpenNewTask={onOpenNewTask}>
        <InlineA2UICard
          surface={block.surface}
          streaming={block.streaming}
          superseded={superseded}
          onOpenLink={onOpenLink}
          renderToolEmbed={desktopTool}
          fallback={fallback}
        />
      </MatterReplyInteractionProvider>
    );
  }
  if (!block.cards) return fallback;
  return (
    <KeylineMarkdownWorkspaceProvider agents={agents} matters={matters}>
      <MatterReplyInteractionProvider {...(superseded ? {} : interaction)}>
        {block.cards.map((card, index) => {
          // These desktop flows can poll a connector or persist a local playbook.
          if (card.type === "connector_qr" || card.type === "playbook" || card.type === "micro_tool" || card.type === "schedule") {
            return <div key={index} className="m-card-note">
              <strong>{card.title || tr("连接伙伴", "Connect partner")}</strong>
              <div>{card.type === "schedule" ? card.text : card.description}</div>
              <div>{tr("请在电脑端继续操作", "Continue on your computer")}</div>
            </div>;
          }
          if (card.type === "partner_creation" && !matters.some(m => m.task.id === card.taskId && m.task.partnerCreation)) {
            return <div key={index} className="m-card-note">{tr("请在电脑端查看伙伴名片", "View this partner card on your computer")}</div>;
          }
          return <AgentSnippetBlock key={index} cards={[card]} onOpenLink={onOpenLink} />;
        })}
      </MatterReplyInteractionProvider>
    </KeylineMarkdownWorkspaceProvider>
  );
}
