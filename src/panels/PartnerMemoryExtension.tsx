import { useMemo, useState } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import {
  SidebarRefreshGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { PartnerMemoryPanel } from "./PartnerMemoryPanel";

export interface UsePartnerMemoryExtensionOptions {
  agent?: AgentProfile;
}

export function usePartnerMemoryExtension({
  agent,
}: UsePartnerMemoryExtensionOptions): ConversationSidebarExtension | null {
  const { tr } = useI18n();
  const [refreshSeq, setRefreshSeq] = useState(0);

  return useMemo(() => {
    if (!agent) return null;
    return {
      id: "memory",
      label: tr("记忆", "Memory"),
      icon: "memory",
      renderHeaderActions: ({ usesExternalHeader }) => (
        <Tooltip content={tr("刷新", "Refresh")} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
            aria-label={tr("刷新伙伴记忆", "Refresh Partner memory")}
            onClick={() => setRefreshSeq((n) => n + 1)}
          >
            <SidebarRefreshGlyph />
          </button>
        )} />
      ),
      renderContent: () => (
        <div className="pp-ws-memory-wrap">
          <PartnerMemoryPanel
            agent={agent}
            compact
            sidebar
            refreshKey={refreshSeq}
          />
        </div>
      ),
    };
  }, [agent, refreshSeq, tr]);
}
