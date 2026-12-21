import { WorkHistoryIcon } from "./WorkHistoryIcon";
import { useState } from "react";
import { matchesMaterials, type MaterialItem } from "../shared/tool-materials";
import { useI18n } from "../shared/i18n";
import { useKeylineMarkdownWorkspace } from "./AgentSnippetCard";
import { CapabilitySuggestion } from "./CapabilitySuggestion";
import { ToolMaterialPicker } from "./ToolMaterialPicker";

export function ComposerMaterialTools({ items, question, returnScope, returnOrgId, onMention,
  mentionIds, projectAgentId, currentAgentId, suggest, historyMode, onReference, onHistoryClose, projectId, disableHistory }: {
  historyMode?: "search" | "versions";
  projectId?:string;
  disableHistory?:boolean;
  onHistoryClose:()=>void;
  onReference:import("../shared/work-handoff").WorkReference;
  items: readonly MaterialItem[];
  question: string;
  returnScope?: string;
  returnOrgId?: string;
  onMention: (name: string) => void;
  mentionIds: string[];
  projectAgentId?: string | null;
  currentAgentId?: string;
  suggest: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [used, setUsed] = useState(false);
  const [visible, setVisible] = useState(false);
  const { tr } = useI18n();
  const workspace = useKeylineMarkdownWorkspace();
  const registry = workspace.tools ?? [];
  const tools = items.length ? registry.filter(t => matchesMaterials(t, items)) : [];
  const onTool = returnScope && returnOrgId ? workspace.onOpenToolInSidebar : undefined;
  const choosing = open && !historyMode;
  return <>
    {choosing && <ToolMaterialPicker items={items} tools={tools} returnScope={returnScope}
      returnOrgId={returnOrgId} projectId={projectId} question={question} onTool={onTool}
      onCancel={() => setOpen(false)} onDone={() => { setOpen(false); setUsed(true); }} />}
    <CapabilitySuggestion paused={!suggest || choosing || used}
      projectId={projectId} historyMode={historyMode} onHistoryClose={onHistoryClose}
      onReference={onReference} disableHistory={disableHistory}
      items={items} tools={registry} question={question} returnOrgId={returnOrgId} returnScope={returnScope}
      agents={workspace.agents.filter(a => mentionIds.includes(a.id) && a.orgId === returnOrgId)}
      projectAgentId={projectAgentId ?? undefined} currentAgentId={currentAgentId}
      onAgent={a => onMention(a.name)} onVisible={setVisible} onTool={onTool}
      onMore={tools.length > 1 ? () => setOpen(true) : undefined}
    />
    {!choosing && !visible && tools.length > 0 && <button className="tool-material-open" type="button" onClick={() => setOpen(true)}>
      <WorkHistoryIcon kind="tool" />{tr("用工具处理附件…", "Open attachments with…")}
    </button>}
  </>;
}
