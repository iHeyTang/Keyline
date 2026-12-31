import { ScheduleRevision } from "./ScheduleRevision";
import { ChiefCommandPopover } from "./ChiefCommandPopover";
import { findChiefOfStaffAgent } from "../shared/partner-squad";
import type { MemoryScopeFilter } from "./PartnerMemoryPanel";
import { isLegacyMigratableChannel } from "../shared/matter-review-learning";
import "./styles/unified-workstation-v2.css";
import { resolveShortcutReuse } from "../shared/proactive-revision";
import { ProactiveActions, ProactiveHelp } from "./ProactiveHelp";
import { ProactiveTool } from "./ProactiveTool";
import { useProviderUis } from "../plugins/provider-ui";
import { initialToolDraft, priorScheduleBindings, scheduleDestinations, scheduleEditText, scheduleEditorState, toolScheduleOptions } from "../shared/schedule-editor";
import { scheduleBrief } from "../../packages/agent/schedule-config";
import { SchedulePreview, ScheduleSetupNote, ScheduleSteps } from "./ScheduleSteps";
import { useRepositoryWatcher } from "../plugins/RepositoryWatcher";
import { getPlatformShortLabels } from "../plugins/connector-catalog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Button, CapsuleSelect, ConfirmModal, Modal, Switch, TextField, Tooltip,
} from "../../packages/ui/index.js";
import { isRepositoryMaintenanceApproval, normalizeReasoningEffort } from "../../packages/agent/protocol.ts";
import type {
  AbnormalExitRecoveryItem, AbnormalExitRecoveryResumeResult,
  ActivityFeedItem, AgentProfile, ApprovalRequest, Artifact, AutomationToolGateMode,
  BackgroundTask, BrowserWorkspaceSnapshot, Channel, ExecutionSafetyMode, ExtensionHandoff, FolderWatcher, InboxItem,
  MailboxMessage, MatterDisposition, MatterDocument, MatterInstructionDeliveryMode, MatterSummary, MatterWaitingMeta, MatterXray, Organization, PlatformEndpoint,
  PartnerCreationAction, QuickAction, QuickActionRunMode, ReasoningEffortLevel, Run, RunTrace, RuntimePreset, RuntimeProviderRecord, Snapshot, TaskProject, TaskProjectInput, TaskSchedule, TaskScheduleCadence,
  ToolRegistryRecord, WorkspaceFileEntry, WorkspaceFileSearchResult,
} from "../../packages/agent/protocol.ts";
import type { ConnectorPlatform, ExternalChannelLink, PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import {
  AccountAuthModal,
  subscribeKeylineAccountAuthModal,
  type AccountAuthModalProps,
  type OAuthResult,
} from "../shared/AccountAuthModal";
import type { HumanAnswer } from "../../packages/agent/human-verification.ts";
import { SidebarAccountDock } from "./SidebarAccountDock";
import { shouldShowSidebarAccountDock } from "./sidebar-account-presentation";
import {
  formatExternalChannelBadge,
  type ExternalOriginScopeKind,
} from "../shared/external-message-origin";
import { useNotice } from "../shared/FloatingNotice";
import { WorkspaceLoading } from "../shared/WorkspaceLoading";
import { reconcileValue } from "../shared/structural-share";
import { getIntlLocale, tr as trNow, useI18n } from "../shared/i18n";
import {
  computeStartsAtFromDraft,
  defaultScheduleDraftTiming,
  formatLocalDateInput,
  formatNextRunLabel,
  scheduleToDraftTiming,
  type ScheduleDraftTiming,
} from "../shared/schedule-helpers";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import { formatSecretGuidanceMarkdown } from "../../packages/agent/approval-links.ts";
import { extractLeadingMentionTokens, extractMentionTokens, matchAgentMentionQuery, resolveMentionToken } from "../../packages/agent/agent-mention.ts";
import {
  BUILTIN_SLASH_COMMANDS,
  SUGGESTED_SLASH_COMMANDS,
  applyPlaybookVariables,
  composeComposerPrompt,
  extractPlaybookVariables,
  parseLeadingSlashInput,
  type ComposerDocumentItem,
  type ComposerSkillItem,
  type ComposerSlashCommand,
} from "../../packages/agent/composer-commands.ts";
import { isActiveMatterPhase } from "../shared/matter-thread-order";
import { mergeMatterThreadPage, mergeMatterThreadRefresh } from "../shared/matter-thread-page";
import { ConversationPagesContext } from "./conversation-pages";
import { withPendingApprovals } from "../shared/matter-attention";
import {
  computeProjectNavActivityMap,
  computeTasksNavBadgeSummary,
  formatTasksAttentionCounts,
  formatProjectNavStatusSummary,
  isActionableUrgentInboxItem,
  resolveMatterInteractionState,
} from "../shared/matter-disposition";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { buildDirectChatResumePrompt } from "../shared/runtime-recovery";
import { incomingDraftAttachments, rememberToolHandoff, validToolReturn } from "../shared/tool-return";
import { applyPrefillFocusToComposer, mergePrefillIntoDraft } from "../shared/composer-prefill";
import { prependDraftQuotesToText } from "../shared/conversation-selection-quote";
import {
  addAgentDraftInput,
  addAgentDraftQuote,
  draftWorkRelations,
  emptyAgentDraft,
  type AgentDraft,
  type AgentDraftAttachment,
} from "./agent-draft";
import {
  composerDraftCache,
  workspaceStorageKey,
  matterDraftKey,
  newTaskDraftKey,
  partnerDraftKey,
} from "./draft-cache";
import {
  reconcileTaskFiltersForMatter,
  upsertMatterSummary,
} from "./task-create-navigation";
import { AgentArtifactPreview, ToolImagePreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import { shouldPreviewArtifactInSidebar } from "./artifact-preview-model";
import type { ToolImageTarget } from "./agent-image";
import {
  IsolatedAgentComposer,
  useIsolatedAgentDraft,
  type DraftUpdate,
} from "./AgentComposer";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown } from "./AgentMarkdown";
import { ChatTurnRow, type ExternalSendRequestPayload } from "./ChatTurnRow";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import { ConversationShareSelectBar } from "./ConversationShareSelectBar";
import { stripProactiveHints } from "../../packages/agent/text-sanitize.ts";
import { CopyActionIcon } from "./RunExecutionTrace";
import {
  KeylineMarkdownWorkspaceProvider,
  MatterReplyInteractionProvider,
  type InlineToolSidebarRequest,
} from "./AgentSnippetCard";
import { BrowserLinkMenu } from "./BrowserLinkMenu";
import { agentInternalLink, type WikiLinkHighlightDiff } from "./agent-links";
import { resolveAgentRef } from "./agent-snippets";
import {
  SettingsView, TasksView, UnifiedSidebarTasksTree,
  type CliLogEntry, type SettingsPageId,
} from "./PaperclipViews";
import {
  clearPartnerConfigModeOnSettingsNavigate,
  resolvePartnerSettingsNavigation,
  resolveSettingsLocation,
  type SettingsLocation,
} from "../settings/settings-navigation";
import { PartnerSettingsView, type PartnerSavePayload, type PartnerSettingSectionId } from "./PartnerSettingsView";
import { MatterXrayView, type MatterCompanionToolRequest } from "./MatterXrayView";
import { derivePartnerCompanionScene } from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import { usePartnerListDragReorder } from "./usePartnerListDragReorder";
import { useTaskProjectDrag } from "./useTaskProjectDrag";
import { isSameTaskProject, normalizeTaskProjectId } from "./task-project-move-model";
import { KeylineAiAccess, keylineAiDisclosure } from "./KeylineAiAccess";
import { isExternalRuntimeProvider, isKeylineRuntime, providerDisplayLabel } from "./runtime-provider-picker";
import { newestPartnerTask } from "./partner-creation-navigation";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import { ComposerRuntimePicker, RuntimeSelectionPicker } from "./ComposerRuntimePicker";
import { ExecutionSafetyModePicker } from "./ExecutionSafetyModePicker";
import { resolveRuntimeInheritance, type RuntimeSelectionValue } from "../shared/runtime-inheritance";
import {
  countPendingChatApprovalsByChannel,
  formatApprovalDisplayTitle,
  isSideChatChannelId,
  normalizeApprovalRequests,
  pickRemoteApproveOptionId,
  pickRemoteRejectOptionId,
  resolveApprovalSideChatParentTaskId,
  selectChannelPendingApprovals,
  type ApprovalResolveExtra,
  type ApprovalResolveOutcome,
} from "../shared/approval-presentation";
import type { PartnerArchitectDraft } from "../../packages/agent/partner-architect.ts";
import { CommandPaletteModal } from "./CommandPaletteModal";
import {
  QuickStartGuideCard,
  QuickStartGuideModal,
  SidebarExploreStrip,
  useLiveLauncherCombo,
} from "./QuickStartGuideCard";
import { WorkspaceSpotlightTour } from "./WorkspaceSpotlightTour";
import {
  computeQuickStartProgress,
  dismissWorkspaceExploreStrip,
  loadQuickStartState,
  loadWorkspaceExploreState,
  markQuickStartStepDone,
  markWorkspaceExploreStepDone,
  markWorkspaceTourCompleted,
  reopenQuickStartGuide,
  reopenWorkspaceExploreStrip,
  resolveWorkspaceExploreProgress,
  saveQuickStartState,
  saveWorkspaceExploreState,
  type GuideModalTab,
  type QuickStartGuideState,
  type QuickStartStepId,
  type WorkspaceExploreState,
  type WorkspaceExploreStepId,
} from "../shared/quick-start-guide";
import { setInstalledToolsCache } from "../shared/installed-tools-store";
import { openPinnedToolWindow } from "../shared/tool-launcher";
import {
  checkContinuationSource, checkInstallRequest, includeReturnTask, partnerContinuationAttachments, toolContinuationLaunch,
  type ContinuationDestination, type InstallContinuation,
} from "../shared/install-continuation";
import { MicroToolRunnerModal } from "./MicroToolModals";
import {
  PlaybookEditorModal,
  PlaybookRunParamsModal,
  type PlaybookInitialDraft,
} from "./PlaybookModal";
import { ChatConversationStage } from "./CompanionStageTransition";
import { PresenceCueBar } from "./PresenceCueBar";
import type { PresenceCue, PresenceQuickReply } from "../../packages/agent/protocol.ts";
import { runtimeInstallManager } from "../settings/runtime-install-manager";
import { RuntimeBackgroundUpdateCard, RuntimeInstallModal } from "../settings/RuntimeInstallModal";
import {
  ConversationSidebar,
  ConversationSidebarDrawer,
  ConversationSidebarToggle,
  type ConversationSidebarExtension,
  type SidebarLauncherRecommendation,
} from "./ConversationSidebar";
import {
  activateSidebarTab,
  bindBrowserTabToSidebarTab,
  bindFilesStateToSidebarTab,
  bindToolToSidebarTab,
  closeSidebarTab,
  createInitialSidebarTabGroup,
  getActiveSidebarExtensionId,
  getActiveSidebarTab,
  openExtensionInSidebarTabs,
  openNewBlankSidebarTab,
  reconcileSidebarTabs,
  type SidebarTabFilesState,
  type SidebarTabGroupState,
} from "./conversation-sidebar-tabs";
import { resolveActiveSidebarSharedSelection, shouldUseFilesSplitView } from "./conversation-files-model";
import { clearFilePreviewState, pruneFilePreviewStateByTabId } from "./file-preview-scroll-store";
import { buildPluginSidebarExtensions } from "./sidebar-plugin-extensions";
import { useWorkspacePluginContributions } from "./WorkspaceBottomDrawer";
import { BrowserWorkspaceView } from "./BrowserWorkspaceView";
import { useConversationFilesExtension, type SharedArtifactItem } from "./ConversationFilesExtension";
import {
  createAndOpenSidebarBrowserUrl,
  maybeCloseRecycledBrowserTab,
  useConversationBrowserExtension,
} from "./ConversationBrowserExtension";
import { CapabilityDock, useCapabilityWorkspace } from "./CapabilityWorkspace";
import { useConversationToolsExtension, type ConversationSidebarToolHandoff } from "./ConversationToolsExtension";
import { resolveToolInternalLinkDestination } from "./conversation-tool-routing";
import { usePartnerTasksExtension } from "./PartnerTasksExtension";
import { usePartnerMemoryExtension } from "./PartnerMemoryExtension";
import {
  chatPhaseToAvatarScene,
  formatLiveChatPhaseLabel,
  reconcileEffectiveActiveAsyncCommands,
  reconcileEffectiveActiveAsyncSubagents,
  reconcileEffectiveActiveWakeupWatches,
  reconcileEffectiveLiveRuns,
  resolveChannelLiveChatRun,
  resolvePartnerRowLiveStatus,
  summarizePartnersNavActivity,
} from "./partner-sidebar-status";
import { ActiveAsyncCommandDock } from "./ActiveAsyncCommandDock";
import { ActiveAsyncSubagentDock } from "./ActiveAsyncSubagentDock";
import { ActiveWakeupWatchDock } from "./ActiveWakeupWatchDock";
import {
  deviceDisplayName,
  deviceNameForId,
  evaluateLocalEngineConsistencyClient,
  isRemoteAccessBlocked,
  pickOnlinePeerWorkstations,
  otherComputers,
  type CloudDeviceView,
  type CloudRemoteApprovalView,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation";
import type { AsyncCommandInspectSnapshot } from "../shared/async-command-presentation";
import type { AsyncSubagentInspectSnapshot } from "../shared/async-subagent-presentation";
import type { WakeupWatchCheckNowResponse } from "../shared/wakeup-watch-presentation";
import { conversationLinkAction, resolveConversationPage, type LinkOpenAction } from "./browser-links";
import { preferredLinkBrowser } from "../shared/browser-link-preferences";
import { resolveBrowserTabConversationTarget } from "../shared/browser-library";
import { WaitMatterModal } from "./WaitMatterModal";
import {
  AbnormalExitRecoveryModal,
  type AbnormalExitRecoveryFailure,
} from "./AbnormalExitRecoveryModal";
import { formatAbnormalExitResumeWhisper } from "../shared/abnormal-exit-recovery";
import {
  StagedUpdateBanner,
  formatPlannedRestartResumeWhisper,
} from "./StagedUpdateBanner";
import { SpacePeerActiveBanner } from "./SpacePeerActiveBanner";
import { useStartupAppUpdate } from "../app/StartupUpdateNotice";
import type { PlannedRestartResumeSummary, UpdateStateSnapshot } from "../../packages/agent/protocol.ts";
import { createWorkbenchNavigation, defaultTaskSidebar, navigateWorkbench, type ToolView } from "./workbench-navigation";
import { useToolWorkbenchSession } from "./ToolWorkbenchSidebar";
import { ToolWorkbenchProvider } from "../a2ui/WorkbenchToolPanel";
import type { ToolContextCapture, ToolViewContext } from "../shared/tool-view-context";
import { MainWorkbenchSource, toolSource, useWorkbenchContext, type WorkbenchSource } from "./workbench-context";
import { ToolsWorkspaceView, type ToolsWorkspaceLaunchRequest } from "./ToolsWorkspaceView";
import { formatToolTaskReference } from "../shared/tool-task-reference";
import { MarketplaceWorkspaceView, teamResourceManager, useMarketplaceInventory } from "./MarketplaceWorkspaceView";
import { sharingChanged } from "./PersonalResources";
import { TeamHub, useTeamDirectory } from "./TeamHub";
import { consumeTeamInvite } from "../web/services-link";
import { JoinSpaceModal, type JoinedTeam } from "./SpaceCollaborationModal";
import type { ResourceTarget } from "./marketplace-resources";
import { TemplateRemixModal, type TemplateInspectTarget } from "./TemplateRemixModal";
import { TemplateShareModal, type TemplateShareInitialSelection } from "./TemplateShareModal";
import { ShareViewModal, type ShareViewModalTarget } from "./ShareViewModal";
import type { KeylinePluginRecord } from "../../packages/agent/plugins/types.ts";
import type { AgentSkill } from "../../packages/agent/skills.ts";
import { AutomationsWorkspaceView, type AutomationsLaunchRequest } from "./AutomationsWorkspaceView";
import { DeskHeader, DeskHeaderProvider } from "./DeskHeader";
import { useWindowsCategories, useWindowsNavigation } from "./windows-workspace";
import { DeskListSidebar, DeskListSidebarToggle, DeskRailSectionHeader, useDeskListSidebar } from "./DeskListSidebar";
import {
  formatExternalChannelShortTime,
  isExternalChannelUnread,
  partitionExternalChannelsForRail,
  resolveExternalChannelPreviewText,
  type ExternalPlatformFilter,
} from "./external-messages-model";
import {
  ExternalMessagesReaderBar,
  type ExternalLocalComposerOverrides,
  type ExternalReaderInputMode,
} from "./ExternalMessagesReaderBar";
import { useConversationStreamScroll } from "./conversation-stream-scroll";
import { ConversationHistoryTop, ConversationNavigator, type LoadEarlierConversation } from "./ConversationNavigator";
import { chatNavigationTurns, withChatHistory, type ChatPage } from "./conversation-navigation";
import { ScrollToBottomButton } from "./ScrollToBottomButton";
import { CONVERSATION_STREAM_MIN_WIDTH, solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import { useMobileWebViewport } from "../shared/mobile-web";
import {
  clampUnifiedSidebarWidth,
  computeUnifiedSidebarWidthBudget,
  readUnifiedSidebarOpen,
  readUnifiedSidebarWidth,
  UNIFIED_SIDEBAR_DEFAULT_WIDTH,
  UNIFIED_SIDEBAR_MIN_WIDTH,
  useResolvedSidebarLayoutMode,
  useSidebarLayoutMode,
  writeUnifiedSidebarOpen,
  writeUnifiedSidebarWidth,
} from "./sidebar-layout-mode";
import { nativeComputerMenu } from "../shared/workstation-presentation";
import { RemoteWorkbench } from "./RemoteWorkbench";
import type { RemoteWorkspaceEvent } from "./remote-session";
import { useDesktopPeerBundles } from "./use-desktop-peer-bundles";
import {
  invokeDesktopMatterRpc,
  mergePeerAgents,
  mergePeerProjects,
  mergePeerProviders,
  resolveRemoteCommandMethod,
  resolveRemoteMatterTarget,
  type RemoteMatterTarget,
} from "./desktop-matter-router";
import type { DeviceScopedMatter } from "../shared/device-bundle-cache";
import { FirstUseStage } from "./FirstUseStage";
import { FirstChatStarters } from "./FirstChatStarters";
import {
  OrgEditModal,
  OrgSwitcher,
} from "./OnboardingFlow";
import { ProjectEditorModal } from "./ProjectEditorModal";
import {
  WATCHER_EXTENSION_PRESETS,
  countWatcherAdvancedOptions,
  deriveScheduleTitle,
  deriveWatcherTitle,
  formatAutomationRuleKey,
  isPresetWatcherExtensions,
  normalizeExtensionListKey,
  summarizeAutomationsNavActivity,
  type AutomationStageViewMode,
} from "./automation-view-model";
import type { ProjectWikiRevealRequest } from "./ProjectWikiView";
import {
  findCanonicalDirectChannel,
  isExternalChannel,
  isExternalChannelSelected,
  isTopicChannel,
  isTopicSelected,
  resolveActiveDirectChannel,
  selectExternalChannels,
  selectTopicChannels,
} from "./chat-channel-model";
import {
  buildApprovalNotificationPayload,
  buildMatterTransitionNotification,
  type DesktopPetDismissCriteria,
  type TrackedMatterNotificationState,
} from "./desktop-pet-bubble";
import "./agent-workspace.css";
import "./paperclip-desk.css";

import { resolveWorkspaceShellVisibility } from "./workspace-shell-visibility";
import {
  DEFAULT_CHANNEL,
  DEFAULT_SECRETARY_CHANNEL_ID,
  LAST_CHANNEL_KEY,
  LAST_SECTION_KEY,
  workspaceRpc,
  errorText,
  toBase64,
  encodeDraftAttachments,
  readStoredChannel,
  deriveTaskTitleFromText,
  normalizeSection,
  readStoredSection,
  starterPromptsFor,
  ExternalPlatformIcon,
  ExternalOriginGlyph,
  NavIcon,
  type AgentWorkspaceProps,
  type DeskSection,
  type WorkspaceBundle,
  type WorkspaceOpenTarget,
} from "./workspace-window-helpers";
export type { AgentWorkspaceProps, DeskSection } from "./workspace-window-helpers";

const EMPTY_RUN_MESSAGES: Snapshot["messages"] = [];
const EMPTY_RUN_MATTERS: readonly MatterSummary[] = [];
const EMPTY_RUN_DOCS: readonly MatterDocument[] = [];
const EMPTY_SENT_EXTERNAL_MAP: Record<string, boolean> = {};

function stabilizeGroupedMap<T>(
  prevMap: Map<string, T[]>,
  nextMap: Map<string, T[]>,
): Map<string, T[]> {
  for (const [key, nextList] of nextMap) {
    const prevList = prevMap.get(key);
    if (prevList && prevList.length === nextList.length) {
      let same = true;
      for (let i = 0; i < nextList.length; i += 1) {
        if (prevList[i] !== nextList[i]) {
          same = false;
          break;
        }
      }
      if (same) nextMap.set(key, prevList);
    }
  }
  return nextMap;
}


type ScopedSkillSummary = Pick<AgentSkill, "id" | "name" | "description" | "enabled"> & {
  source?: "builtin" | "custom" | "plugin";
  pluginName?: string;
  summary?: string;
};

function composerSkills(catalog: ScopedSkillSummary[], boundIds?: string[]): ComposerSkillItem[] {
  const bound = new Set(boundIds);
  return catalog
    .filter(skill => skill.enabled || bound.has(skill.id))
    .map(skill => ({
      id: skill.id,
      name: skill.name || skill.id,
      description: skill.description || "",
      summary: skill.summary,
      pluginName: skill.pluginName,
      enabled: skill.enabled,
      bound: bound.has(skill.id) || skill.source === "builtin" || skill.source === "plugin",
    }))
    .sort((a, b) => Number(b.bound) - Number(a.bound) || a.name.localeCompare(b.name, getIntlLocale()));
}

function useComposerSkillCatalog(enabled: boolean, agentId: string | undefined, channelId: string,
  executionSafetyMode?: ExecutionSafetyMode | null, draftProjectId?: string) {
  const key = JSON.stringify([agentId, channelId, executionSafetyMode, draftProjectId]);
  const [catalog, setCatalog] = useState<{key: string; items: ScopedSkillSummary[]}>();
  useEffect(() => {
    if (!enabled || !agentId) return;
    let generation = 0;
    let active = true;
    const refresh = () => {
      const request = ++generation;
      void workspaceRpc<ScopedSkillSummary[]>("skills_list", {
        forComposer: true, agentId, channelId, executionSafetyMode, draftProjectId,
      }).then(items => {
        if (active && request === generation && Array.isArray(items)) setCatalog({key, items});
      }).catch(() => {
        if (active && request === generation) setCatalog(undefined);
      });
    };
    refresh();
    const unlisten = listen("plugin-capabilities-changed", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      void unlisten.then(off => off()).catch(() => {});
    };
  }, [enabled, agentId, channelId, executionSafetyMode, draftProjectId, key]);
  return enabled && catalog?.key === key ? catalog.items : [];
}

async function readReturnTask(taskId: string) {
  return (await workspaceRpc<MatterXray>("matter_xray", { taskId, threadPage: {} }))?.matter;
}

function appendToolReference(reference: string) {
  return (draft: AgentDraft): AgentDraft => {
    const merged = mergePrefillIntoDraft(draft.text, reference);
    return !merged || merged.mode === "already_present" ? draft
      : { ...draft, text: merged.text, requestId: crypto.randomUUID() };
  };
}

export function AgentWorkspaceWindow({
  computerMenu,
  workstationOffline,
  workstationNotice,
  initialChannelId,
  initialAgentId,
  initialTaskId,
  initialSettingsPage,
  draft: controlledDraft,
  onDraftChange,
}: AgentWorkspaceProps = {}) {
  const cloudConversationPages = useContext(ConversationPagesContext);
  const providerEntries = useProviderUis();
  const { tr, locale } = useI18n();
  const [section, setSectionState] = useState<DeskSection>(() => (
    initialTaskId ? "tasks" : (initialChannelId || initialAgentId ? "chat" : initialSettingsPage ? "settings" : readStoredSection())
  ));
  const [toolsLaunchRequest, setToolsLaunchRequest] = useState<ToolsWorkspaceLaunchRequest | null>(null);
  const [pendingToolsShortcuts, setPendingToolsShortcuts] = useState(false);
  const [headerSlotEl, setHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [sideColumnSlotEl, setSideColumnSlotEl] = useState<HTMLDivElement | null>(null);
  const [pinnedHeaderSlotEl, setPinnedHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [contentColumnRef, contentColumnWidth] = useContainerWidth<HTMLDivElement>();
  const [selectedExternalTaskItemId, setSelectedExternalTaskItemId] = useState<string | null>(null);
  const winNav = useWindowsNavigation(section);
  const isMobileWeb = useMobileWebViewport();
  const { mode: sidebarLayoutMode, setMode: setSidebarLayoutMode, toggleMode: toggleSidebarLayoutMode } = useSidebarLayoutMode();
  const [unifiedSidebarWidth, setUnifiedSidebarWidthState] = useState<number>(() => readUnifiedSidebarWidth());
  const [unifiedSidebarOpen, setUnifiedSidebarOpenState] = useState<boolean>(() => readUnifiedSidebarOpen());
  const unifiedSidebarOpenRef = useRef<boolean>(unifiedSidebarOpen);
  unifiedSidebarOpenRef.current = unifiedSidebarOpen;
  const [unifiedSidebarResizing, setUnifiedSidebarResizing] = useState(false);
  const [deskContainerRef, deskContainerWidth] = useContainerWidth<HTMLDivElement>();
  const deskElRef = useRef<HTMLDivElement | null>(null);
  const bindDeskRef = useCallback((node: HTMLDivElement | null) => {
    deskElRef.current = node;
    deskContainerRef(node);
  }, [deskContainerRef]);
  const unifiedResizeDragRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
    rafId: number;
  } | null>(null);
  const [settingsLocation, setSettingsLocation] = useState<SettingsLocation>({ page: initialSettingsPage ?? "general" });
  const [settingsNavSeq, setSettingsNavSeq] = useState(0);
  const resolvedSettingsLocation = useMemo(() => resolveSettingsLocation(settingsLocation), [settingsLocation]);
  const settingsPage = resolvedSettingsLocation.page;
  const [settingsResource, setSettingsResource] = useState<{ kind: "plugin" | "skill"; id: string } | null>(null);
  const setSettingsPage = useCallback((page: SettingsPageId, target?: string) => {
    setSettingsLocation({ page, target });
    setSettingsNavSeq((seq) => seq + 1);
    setSettingsResource(null);
  }, []);
  const [pendingRuntimeLoginRequest, setPendingRuntimeLoginRequest] = useState<{ preset: RuntimePreset; nonce: number } | null>(null);
  const [pendingConnectorConnectRequest, setPendingConnectorConnectRequest] = useState<{ platform: ConnectorPlatform; nonce: number } | null>(null);
  const runtimeInstallState = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const runtimeInstallModalOpen = Boolean(
    runtimeInstallState.modalOpen
    && runtimeInstallState.activeJob
    && (runtimeInstallState.activeEntry || runtimeInstallState.activeSidecar),
  );
  const runtimeInstallCompletionSeqRef = useRef(runtimeInstallState.completionSeq);
  const convSearchRef = useRef<HTMLInputElement | null>(null);
  const [convQuery, setConvQuery] = useState("");
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [selectedChannelId, setChannelIdState] = useState<string>(() => initialChannelId || readStoredChannel());
  const [firstChatId, setFirstChatId] = useState<string>();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskAgentFilter, setTaskAgentFilter] = useState<string>("all");
  const [taskProjectFilter, setTaskProjectFilter] = useState<string>("all");
  const [projectWikiActive, setProjectWikiActive] = useState(false);
  const [projectShortcutsActive, setProjectShortcutsActive] = useState(false);
  const [projectSkillsActive, setProjectSkillsActive] = useState(false);
  const [spaceSkillCountByProject, setSpaceSkillCountByProject] = useState<Record<string, number>>({});
  const [companionToolRequest, setCompanionToolRequest] = useState<MatterCompanionToolRequest | null>(null);
  const [mountedMatterId, setMountedMatterId] = useState<string | null>(null);
  const mountedMatterIdRef = useRef<string | null>(null);
  mountedMatterIdRef.current = mountedMatterId;
  const sectionRef = useRef<DeskSection>(section);
  sectionRef.current = section;
  const [wikiRevealRequest, setWikiRevealRequest] = useState<ProjectWikiRevealRequest | null>(null);
  const [taskWikiRevealRequest, setTaskWikiRevealRequest] = useState<(ProjectWikiRevealRequest & { matterId: string }) | null>(null);
  const [archivedProjectsOpen, setArchivedProjectsOpen] = useState(false);
  const [tasksRailRevealSeq, setTasksRailRevealSeq] = useState(0);
  const [toolsRailRevealSeq, setToolsRailRevealSeq] = useState(0);
  const [automationsRailRevealSeq, setAutomationsRailRevealSeq] = useState(0);
  const [automationsLaunchRequest, setAutomationsLaunchRequest] = useState<AutomationsLaunchRequest | null>(null);
  const projectReorderSeqRef = useRef(0);
  const [waitModalRequest, setWaitModalRequest] = useState<{ matter: MatterSummary; initialReason?: string } | null>(null);
  const [waitModalBusy, setWaitModalBusy] = useState(false);
  const [abnormalExitRecoveryBusy, setAbnormalExitRecoveryBusy] = useState(false);
  const [abnormalExitRecoveryFailures, setAbnormalExitRecoveryFailures] = useState<AbnormalExitRecoveryFailure[]>([]);
  const [locallyHiddenRecoveryId, setLocallyHiddenRecoveryId] = useState<string | null>(null);
  const [liveUpdateState, setLiveUpdateState] = useState<UpdateStateSnapshot | null>(null);
  const [updateBannerBusy, setUpdateBannerBusy] = useState<"drain" | "apply" | "dismiss" | null>(null);
  const [spacePeerStopBusy, setSpacePeerStopBusy] = useState(false);
  const openTasksNavRef = useRef<() => void>(() => {});
  const openAutomationsNavRef = useRef<(opts?: { ruleKey?: string | null; viewMode?: AutomationStageViewMode }) => void>(() => {});
  const openExternalMessagesNavRef = useRef<() => void>(() => {});
  const hasExternalChannelsRef = useRef<boolean>(false);
  const [projectModal, setProjectModal] = useState<{ mode: "create"; assignMatterId?: string } | { mode: "edit"; project: TaskProject } | null>(null);
  const [xrayMatterId, setXrayMatterId] = useState<string | null>(null);
  const activeOrgId = bundle?.activeOrgId ?? null;
  const toolWorkbenchSession = useToolWorkbenchSession(activeOrgId);
  const [workbench, navigate] = useReducer(navigateWorkbench, activeOrgId, createWorkbenchNavigation);
  if (workbench.orgId !== activeOrgId) {
    navigate({ type: "workspace", orgId: activeOrgId });
    setCompanionToolRequest(null);
    if (workbench.orgId) setToolsLaunchRequest(null);
  }
  const handleToolViewChange = useCallback((
    tool: ToolRegistryRecord | null, viewKey: string, initialInput?: Record<string, unknown>,
  ) => {
    navigate({ type: "view", view: tool ? { toolId: tool.id, toolTitle: tool.title, viewKey, initialInput } : null });
  }, []);
  useLayoutEffect(() => {
    if (section !== "tools") navigate({ type: "view", view: null });
  }, [section]);
  const toolView = section === "tools" ? workbench.view : null;
  const resolvedSidebarLayoutMode = useResolvedSidebarLayoutMode(sidebarLayoutMode, deskContainerWidth);
  const isUnifiedDesktopShell = resolvedSidebarLayoutMode === "single" && !isMobileWeb && !winNav.compact;
  const activeTaskIdForBudget = xrayMatterId ?? selectedTaskId;
  const activeTaskRightSidebarOpen = section === "tasks"
    && Boolean(activeTaskIdForBudget && workbench.taskSidebars.get(activeTaskIdForBudget)?.open);
  const unifiedSidebarBudget = useMemo(
    () => computeUnifiedSidebarWidthBudget({
      containerWidth: deskContainerWidth,
      desiredWidth: unifiedSidebarWidth,
      rightSidebarOpen: activeTaskRightSidebarOpen,
    }),
    [deskContainerWidth, unifiedSidebarWidth, activeTaskRightSidebarOpen],
  );
  const effectivePrimarySidebarOpen = !isUnifiedDesktopShell || (unifiedSidebarOpen && !unifiedSidebarBudget.shouldAutoYield);

  const setUnifiedSidebarWidth = useCallback((next: number) => {
    const clamped = clampUnifiedSidebarWidth(next, UNIFIED_SIDEBAR_MIN_WIDTH, unifiedSidebarBudget.maxWidth);
    setUnifiedSidebarWidthState(clamped);
    writeUnifiedSidebarWidth(clamped);
  }, [unifiedSidebarBudget.maxWidth]);

  const resetUnifiedSidebarWidth = useCallback(() => {
    setUnifiedSidebarWidth(UNIFIED_SIDEBAR_DEFAULT_WIDTH);
  }, [setUnifiedSidebarWidth]);

  const handleToggleUnifiedSidebar = useCallback(() => {
    if (!isUnifiedDesktopShell) return;
    if (unifiedSidebarBudget.shouldAutoYield && activeTaskIdForBudget) {
      navigate({ type: "sidebar", matterId: activeTaskIdForBudget, patch: { open: false } });
      unifiedSidebarOpenRef.current = true;
      setUnifiedSidebarOpenState(true);
      writeUnifiedSidebarOpen(true);
      return;
    }
    const next = !unifiedSidebarOpenRef.current;
    unifiedSidebarOpenRef.current = next;
    setUnifiedSidebarOpenState(next);
    writeUnifiedSidebarOpen(next);
  }, [isUnifiedDesktopShell, unifiedSidebarBudget.shouldAutoYield, activeTaskIdForBudget]);

  const cancelUnifiedSidebarResize = useCallback(() => {
    const drag = unifiedResizeDragRef.current;
    if (!drag) return;
    if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
    unifiedResizeDragRef.current = null;
    setUnifiedSidebarResizing(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  const handleUnifiedSidebarResizeDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const current = unifiedSidebarBudget.width;
    unifiedResizeDragRef.current = { startX: e.clientX, startWidth: current, currentWidth: current, rafId: 0 };
    setUnifiedSidebarResizing(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [unifiedSidebarBudget.width]);

  const handleUnifiedSidebarResizeMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = unifiedResizeDragRef.current;
    if (!drag) return;
    const ceiling = Math.max(UNIFIED_SIDEBAR_MIN_WIDTH, unifiedSidebarBudget.maxWidth);
    const next = Math.round(Math.max(UNIFIED_SIDEBAR_MIN_WIDTH, Math.min(ceiling, drag.startWidth + (e.clientX - drag.startX))));
    if (next === drag.currentWidth) return;
    drag.currentWidth = next;
    if (drag.rafId === 0) {
      drag.rafId = requestAnimationFrame(() => {
        if (!unifiedResizeDragRef.current) return;
        unifiedResizeDragRef.current.rafId = 0;
        deskElRef.current?.style.setProperty("--pp-unified-sidebar-width", `${unifiedResizeDragRef.current.currentWidth}px`);
      });
    }
  }, [unifiedSidebarBudget.maxWidth]);

  const finishUnifiedSidebarResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = unifiedResizeDragRef.current;
    if (!drag) return;
    if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
    const finalWidth = drag.currentWidth;
    unifiedResizeDragRef.current = null;
    deskElRef.current?.style.setProperty("--pp-unified-sidebar-width", `${finalWidth}px`);
    setUnifiedSidebarWidth(finalWidth);
    setUnifiedSidebarResizing(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, [setUnifiedSidebarWidth]);

  useEffect(() => {
    if (!unifiedSidebarResizing) return;
    const onBlur = () => cancelUnifiedSidebarResize();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [unifiedSidebarResizing, cancelUnifiedSidebarResize]);

  useEffect(() => {
    if (!isUnifiedDesktopShell || !effectivePrimarySidebarOpen) {
      cancelUnifiedSidebarResize();
    }
  }, [isUnifiedDesktopShell, effectivePrimarySidebarOpen, cancelUnifiedSidebarResize]);

  useEffect(() => () => {
    cancelUnifiedSidebarResize();
  }, [cancelUnifiedSidebarResize]);
  const toolCaptureRef = useRef<ToolContextCapture>(null);
  const toolSurface = useMemo(() => toolView
    ? toolSource(toolView.toolId, toolView.toolTitle, toolView.viewKey, toolCaptureRef) : null, [toolView]);
  const toolViewRef = useRef(toolView);
  toolViewRef.current = toolView;
  const toolSide = toolView ? toolWorkbenchSession.getSide(toolView.toolId) : undefined;
  const toolPartnerId = toolView ? workbench.toolPartnerIds.get(toolView.toolId) : undefined;
  const toolPartner = toolPartnerId ? bundle?.agents.find(agent => agent.id === toolPartnerId
    && !agent.archived && (!agent.orgId || agent.orgId === activeOrgId)) : undefined;
  const partnerInTool = toolSide?.tab === "partners" && toolSide.open !== false ? toolPartner : undefined;
  const [browserSidebarMatterId, setBrowserSidebarMatterId] = useState<string | null>(null);
  const [browserSidebarPartnerId, setBrowserSidebarPartnerId] = useState<string | null>(null);
  const [browserSidebarPartnerVisible, setBrowserSidebarPartnerVisible] = useState(false);
  const [browserMainSurface, setBrowserMainSurface] = useState<WorkbenchSource | null>(null);
  const browserPartner = section === "browser" && browserSidebarPartnerId
    ? bundle?.agents.find(agent => agent.id === browserSidebarPartnerId
      && !agent.archived && (!agent.orgId || agent.orgId === activeOrgId))
    : undefined;
  const partnerInBrowser = browserSidebarPartnerVisible ? browserPartner : undefined;
  const embeddedPartner = partnerInTool ?? partnerInBrowser;
  const embeddedChannel = embeddedPartner
    ? findCanonicalDirectChannel(bundle?.channels ?? [], embeddedPartner.id) : undefined;
  // The tool uses the normal channel store, history and composer without changing
  // which channel the main Partners page opens until explicitly promoted.
  const channelId = embeddedChannel?.id ?? selectedChannelId;
  const toolChatId = embeddedChannel && embeddedChannel.id === bundle?.snapshot.channelId
    && (!embeddedChannel.orgId || embeddedChannel.orgId === activeOrgId) ? embeddedChannel.id : undefined;
  const toolChatIdRef = useRef(toolChatId);
  toolChatIdRef.current = toolChatId;
  const activeChatChannelIdForDraft = (
    bundle ? resolveActiveDirectChannel(bundle.channels, channelId, bundle.agents)?.id : null
  ) ?? channelId;
  const chatDraftPersistenceKey = controlledDraft === undefined && onDraftChange === undefined && activeChatChannelIdForDraft
    ? partnerDraftKey(activeChatChannelIdForDraft)
    : null;
  const {
    store: chatDraftStore,
    updateDraft,
    hasText: composerHasText,
  } = useIsolatedAgentDraft(controlledDraft, onDraftChange, chatDraftPersistenceKey);

  const updateChatDraftForChannel = useCallback((
    targetChannelId: string | null | undefined,
    updater: AgentDraft | ((prev: AgentDraft) => AgentDraft),
  ) => {
    if (controlledDraft !== undefined || onDraftChange !== undefined || !targetChannelId?.trim()) {
      updateDraft(updater);
      return;
    }
    composerDraftCache.update(partnerDraftKey(targetChannelId), updater, { immediate: true });
  }, [controlledDraft, onDraftChange, updateDraft]);

  const clearChatDraftIfMatches = useCallback((targetChannelId: string, submission: AgentDraft) => {
    if (controlledDraft !== undefined || onDraftChange !== undefined) {
      updateDraft((current) => (current === submission ? emptyAgentDraft() : current));
      return;
    }
    composerDraftCache.clearIfRequestMatches(partnerDraftKey(targetChannelId), submission.requestId);
  }, [controlledDraft, onDraftChange, updateDraft]);

  const setSection = useCallback((next: DeskSection) => {
    setSectionState(next);
    if (next !== "tools") setToolsLaunchRequest(null);
    if (next !== "chat") setPartnerConfigMode(null);
    if (next !== "settings") {
      setSettingsResource(null);
    }
    try { localStorage.setItem(workspaceStorageKey(LAST_SECTION_KEY), next); } catch { /* ignore */ }
  }, []);

  const setChannelId = useCallback((id: string) => {
    setChannelIdState(id);
    try { localStorage.setItem(workspaceStorageKey(LAST_CHANNEL_KEY), id); } catch { /* ignore */ }
  }, []);

  const composerRef = useRef<HTMLTextAreaElement>(null);
  const lastPrefilledTextRef = useRef<string | undefined>(undefined);
  const taskComposerRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    lastPrefilledTextRef.current = undefined;
  }, [channelId]);
  const taskModalBackdropDownRef = useRef(false);
  const taskModalCloseTimerRef = useRef<number | null>(null);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [externalSpacePopoverOpen, setExternalSpacePopoverOpen] = useState(false);
  const [savingExternalSpaceLinks, setSavingExternalSpaceLinks] = useState(false);

  const [sending, setSending] = useState(false);
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);
  const isCloudSignedIn = Boolean(cloudStatus?.signedIn && cloudStatus.user);
  const showSidebarAccountDock = shouldShowSidebarAccountDock(cloudStatus) && (isCloudSignedIn || isTauri());
  const isCloudSessionExpired = Boolean(cloudStatus && !cloudStatus.signedIn && cloudStatus.sessionEndedReason?.trim());
  const [accountAuthModal, setAccountAuthModal] = useState<Omit<AccountAuthModalProps, "onClose">>({ open: false });
  const openRemoteAccessSignIn = useCallback((customHint?: string) => {
    const expiredReason = cloudStatus?.sessionEndedReason?.trim();
    setAccountAuthModal({
      open: true,
      contextHint: customHint
        || (expiredReason
          ? tr(
              "上次登录已失效（{reason}），重新登录后恢复远程访问与异机审批。",
              "Previous sign-in ended ({reason}). Sign in again to restore remote access and approvals.",
              { reason: expiredReason },
            )
          : tr(
              "登录后可从手机或其他电脑远程访问本机、处理异机审批，并体验内置 AI。",
              "Sign in to access this computer remotely from mobile or another device, handle approvals, and use built-in AI.",
            )),
      onSuccess: setCloudStatus,
    });
  }, [cloudStatus?.sessionEndedReason, tr]);
  const accountAuthRef = useRef(accountAuthModal);
  accountAuthRef.current = accountAuthModal;
  const [marketplaceInspectTarget, setMarketplaceInspectTarget] = useState<TemplateInspectTarget | null>(null);
  const currentContinuation = useRef<InstallContinuation | undefined>(undefined);
  currentContinuation.current = marketplaceInspectTarget?.continuation;
  const continuationChannel = useRef(activeChatChannelIdForDraft);
  continuationChannel.current = activeChatChannelIdForDraft;
  const continuationOrg = useRef(bundle?.activeOrgId);
  continuationOrg.current = bundle?.activeOrgId;
  const suspendedContext = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    // Retire a hidden context if a different package/deep link replaces this preview.
    const previous = suspendedContext.current;
    const next = marketplaceInspectTarget?.contextHandoffId;
    if (previous && previous !== next) {
      void invoke("finish_context_installation", { handoffId: previous, resume: false }).catch(() => {});
    }
    suspendedContext.current = next;
    if (marketplaceInspectTarget?.continuation && marketplaceInspectTarget.continuation.returnOrgId !== bundle?.activeOrgId) {
      setMarketplaceInspectTarget(null);
      setError(tr("工作区已变化，未带入其他工作区的内容。", "Workspace changed. No data was brought into this workspace."));
    }
  }, [marketplaceInspectTarget, bundle?.activeOrgId]);
  const [marketplaceShareOpen, setMarketplaceShareOpen] = useState(false);
  const [marketplaceShareInitial, setMarketplaceShareInitial] = useState<TemplateShareInitialSelection | null>(null);
  const [shareViewTarget, setShareViewTarget] = useState<ShareViewModalTarget | null>(null);
  const openShareViewModal = useCallback((target: ShareViewModalTarget) => {
    setShareViewTarget(target);
  }, []);
  const [marketplaceRefreshSeq, setMarketplaceRefreshSeq] = useState(0);
  const [marketplaceInitialKind, setMarketplaceInitialKind] = useState<string | null>(null);
  const [marketplaceSkills, setMarketplaceSkills] = useState<AgentSkill[]>([]);
  const [marketplacePlugins, setMarketplacePlugins] = useState<KeylinePluginRecord[]>([]);

  const openMarketplace = (kind?: string) => {
    setXrayMatterId(null);
    setMarketplaceInitialKind(kind ?? null);
    setSection("marketplace");
  };

  const openTemplateShareModal = useCallback((initial?: TemplateShareInitialSelection) => {
    setMarketplaceShareInitial(initial ?? null);
    setMarketplaceShareOpen(true);
    void invoke<AgentSkill[]>("agent_skills_list")
      .then((rows) => setMarketplaceSkills(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    void invoke<KeylinePluginRecord[]>("agent_workspace_rpc", { method: "plugins_list", args: {} })
      .then((rows) => setMarketplacePlugins(Array.isArray(rows) ? rows : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const onShareEvent = (event: Event) => {
      const detail = (event as CustomEvent<TemplateShareInitialSelection | undefined>).detail;
      openTemplateShareModal(detail);
    };
    window.addEventListener("keyline:open-template-share", onShareEvent);
    return () => window.removeEventListener("keyline:open-template-share", onShareEvent);
  }, [openTemplateShareModal]);

  useEffect(() => {
    return subscribeKeylineAccountAuthModal((options) => {
      setAccountAuthModal({ ...options, open: true });
    });
  }, []);
  const [singleTurnRuntimeOverride, setSingleTurnRuntimeOverride] = useState<{
    channelId: string;
    providerId: string;
    providerName: string;
  } | null>(null);
  const [resolvingRemoteApprovalId, setResolvingRemoteApprovalId] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState("");
  const showWorkspaceNotice = useNotice();
  const showWorkspaceError = useNotice("error");
  const workspaceError = bundle && error && section !== "chat" ? error : "";
  useEffect(() => {
    showWorkspaceError(workspaceError, { onDismiss: () => setError("") });
  }, [showWorkspaceError, workspaceError]);
  const [probing, setProbing] = useState(false);
  const autoDiscoveredRef = useRef(false);
  const [logsByRun, setLogsByRun] = useState<Record<string, CliLogEntry[]>>({});
  const [xrayByMatter, setXrayByMatter] = useState<Record<string, MatterXray>>({});
  const expandedMatterThreads = useRef(new Set<string>());
  const [failedXrayIds, setFailedXrayIds] = useState<ReadonlySet<string>>(() => new Set());
  const [chatPreviewArtifact, setChatPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [chatPreviewToolImage, setChatPreviewToolImage] = useState<ToolImageTarget | null>(null);
  const [chatComposerPreviewOpen, setChatComposerPreviewOpen] = useState(false);
  const [modal, setModal] = useState<"task" | "schedule" | "watcher" | "repository_watcher" | "create-partner" | null>(null);
  const taskModalToolView = useRef<ToolView | null>(null);
  const [taskModalIntent, setTaskModalIntent] = useState<"task" | "micro_tool">("task");
  const [taskModalSourceContext, setTaskModalSourceContext] = useState("");
  const [pendingSplitCleanup, setPendingSplitCleanup] = useState<{ matterId: string; driftId: string } | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [guideModalTab, setGuideModalTab] = useState<GuideModalTab | null>(null);
  const [guideInitialStep, setGuideInitialStep] = useState<QuickStartStepId>("flash_launcher");
  const [spotlightTourOpen, setSpotlightTourOpen] = useState(false);
  const [quickStartState, setQuickStartState] = useState<QuickStartGuideState>(() =>
    loadQuickStartState(typeof window !== "undefined" ? window.localStorage : null),
  );
  const [workspaceExploreState, setWorkspaceExploreState] = useState<WorkspaceExploreState>(() =>
    loadWorkspaceExploreState(typeof window !== "undefined" ? window.localStorage : null),
  );
  const quickStartProgress = useMemo(() => computeQuickStartProgress(quickStartState), [quickStartState]);
  const liveLauncherCombo = useLiveLauncherCombo(spotlightTourOpen);

  const updateQuickStartState = useCallback((updater: (prev: QuickStartGuideState) => QuickStartGuideState) => {
    setQuickStartState((prev) => {
      const next = updater(prev);
      saveQuickStartState(typeof window !== "undefined" ? window.localStorage : null, next);
      return next;
    });
  }, []);

  const updateWorkspaceExploreState = useCallback((updater: (prev: WorkspaceExploreState) => WorkspaceExploreState) => {
    setWorkspaceExploreState((prev) => {
      const next = updater(prev);
      saveWorkspaceExploreState(typeof window !== "undefined" ? window.localStorage : null, next);
      return next;
    });
  }, []);

  useEffect(() => {
    const onNavigateCapability = (event: Event) => {
      const surface = (event as CustomEvent<{ surface?: string }>).detail?.surface;
      if (surface === "shortcut") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setPendingToolsShortcuts(true);
        setSection("tools");
      } else if (surface === "micro_tool") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setPendingToolsShortcuts(false);
        const firstTool = (bundle?.tools ?? []).find((t) => t.enabled);
        if (firstTool) {
          setToolsLaunchRequest({ toolId: firstTool.id, nonce: Date.now() });
        }
        setSection("tools");
      } else if (surface === "automation") {
        openAutomationsNavRef.current({ ruleKey: null });
      } else if (surface === "skill") {
        setSettingsPage("skills");
        setSection("settings");
      }
    };
    window.addEventListener("keyline:navigate-capability", onNavigateCapability);
    return () => window.removeEventListener("keyline:navigate-capability", onNavigateCapability);
  }, [bundle?.tools]);

  useEffect(() => {
    let active = true;
    const sub = listen<string>("quickstart-signal", ({ payload }) => {
      if (!active) return;
      if (payload === "launcher") {
        updateQuickStartState((prev) => markQuickStartStepDone(prev, "flash_launcher"));
        updateWorkspaceExploreState((prev) => markWorkspaceExploreStepDone(prev, "desktop_entry"));
      } else if (payload === "screenshot") {
        updateQuickStartState((prev) => markQuickStartStepDone(prev, "screenshot_ask"));
        updateWorkspaceExploreState((prev) => markWorkspaceExploreStepDone(prev, "desktop_entry"));
      } else if (payload === "context") {
        updateQuickStartState((prev) => markQuickStartStepDone(prev, "context_menu"));
        updateWorkspaceExploreState((prev) => markWorkspaceExploreStepDone(prev, "desktop_entry"));
      }
    });
    return () => {
      active = false;
      void sub.then((fn) => fn()).catch(() => {});
    };
  }, [updateQuickStartState, updateWorkspaceExploreState]);
  const [playbookEditorDraft, setPlaybookEditorDraft] = useState<PlaybookInitialDraft | null>(null);
  const [pendingPlaybookRun, setPendingPlaybookRun] = useState<{ playbook: QuickAction; trailingBody: string; destination?: { orgId: string; agent: string; project?: string } } | null>(null);
  const [activeMicroToolId, setActiveMicroToolId] = useState<string | null>(null);
  const [focusedApprovalId, setFocusedApprovalId] = useState<string | null>(null);
  const [focusedMatterFile, setFocusedMatterFile] = useState<{
    matterId: string; documentId?: string; artifactId?: string;
  } | null>(null);
  const [newTaskSafetyOverride, setNewTaskSafetyOverride] = useState<ExecutionSafetyMode | null>(null);
  const [newTaskRuntimeOverride, setNewTaskRuntimeOverride] = useState<RuntimeSelectionValue | null>(null);
  const [chatRuntimeOverride, setChatRuntimeOverride] = useState<RuntimeSelectionValue | null>(null);
  const [optimisticTaskSafetyOverrides, setOptimisticTaskSafetyOverrides] = useState<
    Record<string, ExecutionSafetyMode | null>
  >({});
  const [optimisticTaskRuntimeOverrides, setOptimisticTaskRuntimeOverrides] = useState<
    Record<string, RuntimeSelectionValue | null>
  >({});

  const resolveTaskSafetyOverride = useCallback((
    targetTaskId: string,
    matter?: MatterSummary,
  ): ExecutionSafetyMode | null => {
    if (Object.prototype.hasOwnProperty.call(optimisticTaskSafetyOverrides, targetTaskId)) {
      return optimisticTaskSafetyOverrides[targetTaskId] ?? null;
    }
    return matter?.task.executionSafetyMode ?? null;
  }, [optimisticTaskSafetyOverrides]);

  const resolveTaskRuntimeOverride = useCallback((
    targetTaskId: string,
    matter?: MatterSummary,
  ): RuntimeSelectionValue | null => {
    if (Object.prototype.hasOwnProperty.call(optimisticTaskRuntimeOverrides, targetTaskId)) {
      return optimisticTaskRuntimeOverrides[targetTaskId] ?? null;
    }
    if (!matter) return null;
    if (!matter.task.runtimeProviderId && !matter.task.runtimeModel && !matter.task.reasoningEffort) {
      return null;
    }
    return {
      runtimeProviderId: matter.task.runtimeProviderId ?? null,
      runtimeModel: matter.task.runtimeModel ?? null,
      reasoningEffort: matter.task.reasoningEffort ?? null,
    };
  }, [optimisticTaskRuntimeOverrides]);

  // Partner configuration panel (edit active partner or create new partner) + Top-Level Chief Popover
  const [chiefPopoverOpen, setChiefPopoverOpen] = useState(false);
  const [legacyNoticeDismissed, setLegacyNoticeDismissed] = useState(false);
  const chiefCrownAnchorRef = useRef<HTMLButtonElement>(null);
  const partnerConfigReturnSectionRef = useRef<DeskSection>("tasks");
  const [partnerConfigMode, setPartnerConfigMode] = useState<
    | null
    | {
        mode: "edit";
        agentId: string;
        initialSection?: PartnerSettingSectionId;
        sectionRequestSeq?: number;
        focusTarget?: "memory";
        initialMemoryFilter?: MemoryScopeFilter;
      }
    | { mode: "create"; initialDraft?: PartnerArchitectDraft; initialProviderId?: string; initialModelId?: string }
  >(() => (initialAgentId ? { mode: "edit", agentId: initialAgentId } : null));
  const partnerCategories = useWindowsCategories(partnerConfigMode);
  const partnerConfigOpenRef = useRef(false);
  partnerConfigOpenRef.current = Boolean(partnerConfigMode);

  const capturePartnerConfigReturnSection = useCallback(() => {
    if (partnerConfigOpenRef.current) return;
    const current = sectionRef.current;
    partnerConfigReturnSectionRef.current =
      current === "chat" && !hasExternalChannelsRef.current ? "tasks" : current;
  }, []);

  const openPartnerConfig = useCallback((
    agentId: string,
    opts?: {
      initialSection?: PartnerSettingSectionId;
      focusTarget?: "memory";
      initialMemoryFilter?: MemoryScopeFilter;
    },
  ) => {
    setChiefPopoverOpen(false);
    capturePartnerConfigReturnSection();
    setPartnerConfigMode({
      mode: "edit",
      agentId,
      initialSection: opts?.initialSection,
      sectionRequestSeq: Date.now(),
      focusTarget: opts?.focusTarget,
      initialMemoryFilter: opts?.initialMemoryFilter,
    });
    setSettingsPage("partner", opts?.initialSection);
    setSection("settings");
  }, [capturePartnerConfigReturnSection, setSection, setSettingsPage]);

  const openPartnerCreateConfig = useCallback((
    opts?: {
      initialDraft?: PartnerArchitectDraft;
      initialProviderId?: string;
      initialModelId?: string;
    },
  ) => {
    setChiefPopoverOpen(false);
    capturePartnerConfigReturnSection();
    setPartnerConfigMode({
      mode: "create",
      ...(opts?.initialDraft ? { initialDraft: opts.initialDraft } : {}),
      ...(opts?.initialProviderId ? { initialProviderId: opts.initialProviderId } : {}),
      ...(opts?.initialModelId ? { initialModelId: opts.initialModelId } : {}),
    });
    setSettingsPage("partner");
    setSection("settings");
  }, [capturePartnerConfigReturnSection, setSection, setSettingsPage]);

  const closePartnerConfig = useCallback(() => {
    setPartnerConfigMode(null);
    const target = partnerConfigReturnSectionRef.current;
    if (target === "chat" && !hasExternalChannelsRef.current) {
      setSection("tasks");
      return;
    }
    setSection(target || "tasks");
  }, [setSection]);

  useEffect(() => {
    if (!partnerConfigMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (modal || commandPaletteOpen || chiefPopoverOpen) return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [aria-modal="true"], [role="menu"]')) {
        return;
      }
      event.preventDefault();
      closePartnerConfig();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chiefPopoverOpen, closePartnerConfig, commandPaletteOpen, modal, partnerConfigMode]);

  const [chatHistory, setChatHistory] = useState<ChatPage>();
  const historyRequest = useRef(0);
  useEffect(() => {
    historyRequest.current++;
    setChatHistory(undefined);
  }, [bundle?.snapshot.channelId, computerMenu?.activeId]);
  const chatPage = useMemo(
    () => bundle && withChatHistory(bundle.snapshot, chatHistory),
    [bundle?.snapshot, chatHistory],
  );
  const loadEarlierTurns: LoadEarlierConversation = async (beforeCommit) => {
    const beforeRunId = chatPage?.runs[0]?.id;
    if (!chatPage?.channelId || !beforeRunId) return;
    const request = ++historyRequest.current;
    try {
      const older = cloudConversationPages
        ? await cloudConversationPages.readConversationPage(chatPage.channelId, beforeRunId)
        : (await workspaceRpc<WorkspaceBundle>("channel_workspace_bundle", {
            channelId: chatPage.channelId, orgId: bundle?.activeOrgId, beforeRunId,
          })).snapshot;
      if (request !== historyRequest.current || older.channelId !== chatPage.channelId) return;
      beforeCommit?.();
      setChatHistory({
        channelId: chatPage.channelId,
        runs: [...older.runs, ...chatPage.runs],
        messages: [...older.messages, ...chatPage.messages],
        hasEarlier: older.hasEarlier,
        tasks: [...(older.tasks ?? []), ...(chatPage.tasks ?? [])],
        historyLimited: older.historyLimited,
      });
    } catch (failure) {
      if (cloudConversationPages) throw failure;
      if (request === historyRequest.current) setError(errorText(failure));
    }
  };
  const snapshotRuns = chatPage?.runs;
  const snapshotMessages = chatPage?.messages;
  const lastSnapshotRun = snapshotRuns && snapshotRuns.length > 0 ? snapshotRuns[snapshotRuns.length - 1] : undefined;
  const lastSnapshotMsg = snapshotMessages && snapshotMessages.length > 0 ? snapshotMessages[snapshotMessages.length - 1] : undefined;
  const awaitingChatHistory = Boolean(
    channelId && bundle && bundle.snapshot.channelId !== channelId && bundle.channels.some((channel) => channel.id === channelId),
  );
  const chatContentVersion = [
    bundle?.snapshot.channelId ?? "",
    snapshotRuns?.length ?? 0,
    snapshotMessages?.length ?? 0,
    lastSnapshotRun?.id ?? "",
    lastSnapshotRun?.status ?? "",
    lastSnapshotRun?.updatedAt ?? 0,
    lastSnapshotRun?.tools.length ?? 0,
    lastSnapshotRun?.thinking?.length ?? 0,
    lastSnapshotMsg?.id ?? "",
    lastSnapshotMsg?.text.length ?? 0,
  ].join(":");
  const chatScroll = useConversationStreamScroll({
    resetKey: `${section}:${channelId}:${bundle?.snapshot.channelId ?? ""}:${Boolean(partnerConfigMode)}:${toolChatId ? toolView?.viewKey : ""}`,
    contentVersion: chatContentVersion,
    initialContentReady: Boolean(bundle) && !awaitingChatHistory,
  });

  // Task form state (uses unified AgentDraft + local draft cache so task modal shares the exact same composer experience)
  const taskDraftPersistenceKey = newTaskDraftKey(taskModalIntent);
  const {
    store: taskDraftStore,
    updateDraft: setTaskDraft,
    hasContent: taskDraftHasContent,
  } = useIsolatedAgentDraft(undefined, undefined, taskDraftPersistenceKey);
  const [taskProjectId, setTaskProjectId] = useState("");
  const [schedProjectId, setSchedProjectId] = useState("");
  const [schedRuntimeProviderId, setSchedRuntimeProviderId] = useState("");
  const [schedRuntimeModel, setSchedRuntimeModel] = useState("");
  const [schedReasoningEffort, setSchedReasoningEffort] = useState<ReasoningEffortLevel | "">("");
  const [watchProjectId, setWatchProjectId] = useState("");
  const [watchRuntimeProviderId, setWatchRuntimeProviderId] = useState("");
  const [watchRuntimeModel, setWatchRuntimeModel] = useState("");
  const [watchReasoningEffort, setWatchReasoningEffort] = useState<ReasoningEffortLevel | "">("");
  const [submittingTask, setSubmittingTask] = useState(false);
  const [taskModalClosing, setTaskModalClosing] = useState(false);
  const newTaskContext = useWorkbenchContext(
    modal === "task" && taskModalIntent === "task" ? toolSurface : null,
    activeOrgId, "new",
  );

  useEffect(() => {
    if (modal !== "task" || taskModalIntent !== "task") return;
    if (taskDraftHasContent) {
      composerDraftCache.saveNewTaskMeta({
        assigneeId: "",
        projectId: taskProjectId,
        safetyOverride: newTaskSafetyOverride,
      });
    } else {
      composerDraftCache.clearNewTaskMeta();
    }
  }, [modal, taskModalIntent, taskDraftHasContent, taskProjectId, newTaskSafetyOverride]);

  // Schedule form state (supports both create & edit with exact time/weekday/cadence + playbook + connector push)
  const [scheduleBase, setScheduleBase] = useState<TaskSchedule>();
  const [initialScheduleFields, setInitialScheduleFields] = useState({ text:"", agentId:"", tool:"" });
  const [viewScheduleHistory, setViewScheduleHistory] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [schedTitle, setSchedTitle] = useState("");
  const [schedText, setSchedText] = useState("");
  const [schedTiming, setSchedTiming] = useState<ScheduleDraftTiming>(() => defaultScheduleDraftTiming());
  const [schedAgentId, setSchedAgentId] = useState("");
  const [schedPlaybookId, setSchedPlaybookId] = useState("");
  const [toolScheduleDraft, setToolScheduleDraft] = useState<{ orgId?: string | null; revision?: number } | null>(null);
  const [scheduleChoice, setScheduleChoice] = useState<{ target: WorkspaceOpenTarget; rules: TaskSchedule[] } | null>(null);
  const [schedToolId, setSchedToolId] = useState("");
  const [schedToolDraft, setSchedToolDraft] = useState(() => initialToolDraft());
  const schedDrafts = useRef(new Map<string, typeof schedToolDraft>());
  const [schedVariables, setSchedVariables] = useState<Record<string, string>>({});
  const [schedToolGateMode, setSchedToolGateMode] = useState<AutomationToolGateMode>("always");
  const [schedNotifyBindingId, setSchedNotifyBindingId] = useState("");
  const [schedNotifyChatId, setSchedNotifyChatId] = useState("");
  const [schedOnlyOnChange, setSchedOnlyOnChange] = useState(false);
  const [schedShowMore, setSchedShowMore] = useState(false);
  const [submittingSchedule, setSubmittingSchedule] = useState(false);

  // Folder watcher form state
  const [originalWatchAgent,setOriginalWatchAgent]=useState("");
  const [watchBase,setWatchBase]=useState<FolderWatcher>();
  const [editingWatcherId, setEditingWatcherId] = useState<string | null>(null);
  const [watchTitle, setWatchTitle] = useState("");
  const [watchFolderPath, setWatchFolderPath] = useState("");
  const [watchExtensionsText, setWatchExtensionsText] = useState("");
  const [watchRecursive, setWatchRecursive] = useState(false);
  const [watchGlobPattern, setWatchGlobPattern] = useState("");
  const [watchPrompt, setWatchPrompt] = useState("");
  const [watchPlaybookId, setWatchPlaybookId] = useState("");
  const [watchToolId, setWatchToolId] = useState("");
  const [watchToolGateMode, setWatchToolGateMode] = useState<AutomationToolGateMode>("always");
  const [watchAgentId, setWatchAgentId] = useState("");
  const [watchNotifyBindingId, setWatchNotifyBindingId] = useState("");
  const [watchNotifyChatId, setWatchNotifyChatId] = useState("");
  const [watchShowMore, setWatchShowMore] = useState(false);
  const [submittingWatcher, setSubmittingWatcher] = useState(false);
  const [pickingWatchDir, setPickingWatchDir] = useState(false);

  const [pendingTarget, setPendingTarget] = useState<{ target: WorkspaceOpenTarget; merge?: boolean } | null>(null);
  const [pendingToolMerge, setPendingToolMerge] = useState<WorkspaceOpenTarget | null>(null);
  const recentToolHandoffs = useRef<string[]>([]);
  const [pendingDeleteMatter, setPendingDeleteMatter] = useState<MatterSummary | null>(null);
  const [deletingMatter, setDeletingMatter] = useState(false);
  const partnerListRail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.partnerRailOpen",
  });
  const [docSidebarOpen, setDocSidebarOpen] = useState<boolean>(false);
  const [workspaceSidebarWidth, setWorkspaceSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("keyline.paperclip.wsSidebarWidth"));
      if (Number.isFinite(saved) && saved >= 280) return Math.round(saved);
    } catch { /* ignore */ }
    return 360;
  });
  const [workspaceSidebarFullscreen, setWorkspaceSidebarFullscreen] = useState(false);
  const [workspaceSidebarResizing, setWorkspaceSidebarResizing] = useState(false);
  const [wsHeaderSlotEl, setWsHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [partnerSidebarTabsByChannel, setPartnerSidebarTabsByChannel] = useState<Record<string, SidebarTabGroupState>>({});
  const [partnerLauncherFocusNonce, setPartnerLauncherFocusNonce] = useState(0);
  const partnerPluginCapture = useRef<ToolContextCapture>(null);
  const partnerTabChannelKey = channelId || DEFAULT_SECRETARY_CHANNEL_ID;
  const partnerSidebarTabGroup = useMemo<SidebarTabGroupState>(
    () => partnerSidebarTabsByChannel[partnerTabChannelKey] ?? createInitialSidebarTabGroup("blank"),
    [partnerSidebarTabsByChannel, partnerTabChannelKey],
  );
  const partnerSidebarTabGroupRef = useRef(partnerSidebarTabGroup);
  partnerSidebarTabGroupRef.current = partnerSidebarTabGroup;
  const workspaceSidebarTab = getActiveSidebarExtensionId(partnerSidebarTabGroup);
  const partnerTabChannelKeyRef = useRef(partnerTabChannelKey);
  partnerTabChannelKeyRef.current = partnerTabChannelKey;
  const commitPartnerSidebarTabGroup = useCallback((
    updater: (prev: SidebarTabGroupState) => SidebarTabGroupState,
    explicitChannelKey?: string,
  ) => {
    const key = explicitChannelKey ?? partnerTabChannelKeyRef.current;
    setPartnerSidebarTabsByChannel((all) => {
      const prev = all[key] ?? createInitialSidebarTabGroup("blank");
      const next = updater(prev);
      if (next === prev) return all;
      return { ...all, [key]: next };
    });
  }, []);
  const setWorkspaceSidebarTab = useCallback((extId: string) => {
    commitPartnerSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, { extensionId: extId }));
  }, [commitPartnerSidebarTabGroup]);
  const [sidebarTaskId, setSidebarTaskId] = useState<string | null>(null);
  const [sidebarTaskOpenSeq, setSidebarTaskOpenSeq] = useState(0);
  const [partnerSidebarToolId, setPartnerSidebarToolId] = useState<string | null>(null);
  const [partnerSidebarToolHandoff, setPartnerSidebarToolHandoff] = useState<ConversationSidebarToolHandoff | null>(null);
  const [partnerSidebarToolReloadSeq, setPartnerSidebarToolReloadSeq] = useState(0);
  const [activeDocState, setActiveDocState] = useState<{ channelKey?: string; docId: string | null; openSeq: number }>({
    docId: null,
    openSeq: 0,
  });
  const [activeArtifactState, setActiveArtifactState] = useState<{ channelKey?: string; artifact: AgentArtifactFile | null; openSeq: number }>({
    artifact: null,
    openSeq: 0,
  });
  const activeDocId = activeDocState.channelKey === partnerTabChannelKey ? activeDocState.docId : null;
  const sidebarDocOpenSeq = activeDocState.channelKey === partnerTabChannelKey ? activeDocState.openSeq : 0;
  const activeSidebarArtifact = activeArtifactState.channelKey === partnerTabChannelKey ? activeArtifactState.artifact : null;
  const sidebarArtifactOpenSeq = activeArtifactState.channelKey === partnerTabChannelKey ? activeArtifactState.openSeq : 0;
  const setActiveDocId = useCallback((docId: string | null, explicitChannelKey?: string) => {
    const key = explicitChannelKey ?? partnerTabChannelKeyRef.current;
    setActiveDocState((prev) => ({
      channelKey: key,
      docId,
      openSeq: prev.channelKey === key ? prev.openSeq : 0,
    }));
  }, []);
  const setSidebarDocOpenSeq = useCallback((updater: number | ((n: number) => number), explicitChannelKey?: string) => {
    const key = explicitChannelKey ?? partnerTabChannelKeyRef.current;
    setActiveDocState((prev) => {
      const base = prev.channelKey === key ? prev.openSeq : 0;
      const next = typeof updater === "function" ? updater(base) : updater;
      return {
        channelKey: key,
        docId: prev.channelKey === key ? prev.docId : null,
        openSeq: next,
      };
    });
  }, []);
  const setActiveSidebarArtifact = useCallback((artifact: AgentArtifactFile | null, explicitChannelKey?: string) => {
    const key = explicitChannelKey ?? partnerTabChannelKeyRef.current;
    setActiveArtifactState((prev) => ({
      channelKey: key,
      artifact,
      openSeq: prev.channelKey === key ? prev.openSeq : 0,
    }));
  }, []);
  const setSidebarArtifactOpenSeq = useCallback((updater: number | ((n: number) => number), explicitChannelKey?: string) => {
    const key = explicitChannelKey ?? partnerTabChannelKeyRef.current;
    setActiveArtifactState((prev) => {
      const base = prev.channelKey === key ? prev.openSeq : 0;
      const next = typeof updater === "function" ? updater(base) : updater;
      return {
        channelKey: key,
        artifact: prev.channelKey === key ? prev.artifact : null,
        openSeq: next,
      };
    });
  }, []);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [sentExternalMsgIds, setSentExternalMsgIds] = useState<Record<string, boolean>>({});
  const [pendingExternalSend, setPendingExternalSend] = useState<{
    messageId: string;
    channelId: string;
    platformLabel: string;
    chatTitle: string;
    botLabel: string;
    text: string;
  } | null>(null);
  const [sendingExternalMessage, setSendingExternalMessage] = useState(false);
  const [externalSendError, setExternalSendError] = useState("");
  const [orgSwitcherOpen, setOrgSwitcherOpen] = useState(computerMenu?.openInitially ?? false);
  const [joinSpaceModal, setJoinSpaceModal] = useState<{ open: boolean; initialCode?: string }>({ open: false });
  const [teamHub, setTeamHub] = useState<{ id: string } | null>(null);
  const cloudInactive = cloudStatus?.personalCloudEnabled === false;
  const remoteBlocked = isRemoteAccessBlocked(cloudStatus);
  const teamAccount = cloudStatus?.signedIn && cloudStatus.user ? cloudStatus.serverUrl + "/" + cloudStatus.user.id : undefined;
  const [desktopDeviceScope, setDesktopDeviceScope] = useState<"all" | "local">("all");
  const [remoteAccess, setRemoteAccess] = useState<{ deviceId: string; account: string; taskId?: string } | null>(null);
  const remoteDevice = remoteAccess && !remoteBlocked && remoteAccess.account === teamAccount && cloudStatus
    ? otherComputers(cloudStatus).find(d => d.deviceId === remoteAccess.deviceId)
    : undefined;
  const openRemoteDevice = useCallback((device: CloudDeviceView, taskId?: string) => {
    if (remoteBlocked) {
      setSettingsPage("services");
      setSection("settings");
      return;
    }
    if (teamAccount && isTauri()) setRemoteAccess({ deviceId: device.deviceId, account: teamAccount, ...(taskId ? { taskId } : {}) });
  }, [teamAccount, remoteBlocked, setSettingsPage, setSection]);
  useEffect(() => {
    if (remoteAccess && !remoteDevice) {
      setRemoteAccess(null);
      if (remoteAccess.account === teamAccount && !remoteBlocked) {
        setError(trNow("所选电脑已不可用，已返回本机。", "The selected computer is unavailable. Returned to this computer."));
      }
    }
  }, [remoteAccess, remoteDevice, teamAccount, remoteBlocked]);
  useEffect(() => {
    if (!isTauri() || !cloudStatus?.signedIn) return;
    const handleOpen = (event: Event) => {
      const id = (event as CustomEvent<{ deviceId: string }>).detail?.deviceId;
      const target = otherComputers(cloudStatus).find(d => d.deviceId === id);
      if (target) openRemoteDevice(target);
      else setError(trNow("请刷新设备列表，重新选择电脑。", "Refresh and select a computer again."));
    };
    window.addEventListener("keyline:open-remote-workspace", handleOpen);
    return () => window.removeEventListener("keyline:open-remote-workspace", handleOpen);
  }, [cloudStatus, openRemoteDevice]);
  const directory = useTeamDirectory(teamAccount);
  const openTeams = useCallback(() => {
    if (teamAccount) setTeamHub({ id: "" });
    else setAccountAuthModal({ open: true, onSuccess: () => setTeamHub({ id: "" }) });
  }, [teamAccount]);
  const teamOpen = teamHub !== null;
  const refreshTeams = directory.refresh;
  useEffect(() => {
    if (teamOpen && teamAccount) refreshTeams();
  }, [teamOpen, teamAccount, refreshTeams]);
  useEffect(() => {
    if (cloudStatus && !cloudStatus.signedIn) setTeamHub(null);
  }, [cloudStatus?.signedIn]);
  useEffect(() => {
    if (isTauri()) return;
    const initialCode = consumeTeamInvite();
    if (initialCode) setJoinSpaceModal({ open: true, initialCode });
  }, []);

  const [editingOrg, setEditingOrg] = useState<Organization | null>(null);
  useEffect(() => {
    setEditingOrg(null);
  }, [computerMenu?.activeId, workstationOffline]);
  const [extPlatformFilter, setExtPlatformFilter] = useState<ExternalPlatformFilter>("all");
  const [extInputMode, setExtInputMode] = useState<ExternalReaderInputMode>("collapsed");
  const [chatLayoutRef, chatLayoutWidth] = useContainerWidth<HTMLDivElement>();
  const platformCaps = usePlatformCapabilities();
  const { compact: winNavCompact, setExpanded: setWinNavExpanded } = winNav;
  useEffect(() => {
    if (winNavCompact && orgSwitcherOpen) setWinNavExpanded(true);
  }, [orgSwitcherOpen, winNavCompact, setWinNavExpanded]);

  const chatPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: chatLayoutWidth,
      centerMin: CONVERSATION_STREAM_MIN_WIDTH,
      left: {
        open: partnerListRail.open && !partnerConfigMode && !workspaceSidebarFullscreen,
        desired: partnerListRail.width,
        min: 200,
        max: 420,
      },
      right: {
        open: false,
        desired: workspaceSidebarWidth,
        min: 280,
      },
    }),
    [
      chatLayoutWidth,
      partnerListRail.open,
      partnerListRail.width,
      docSidebarOpen,
      workspaceSidebarWidth,
      partnerConfigMode,
      workspaceSidebarFullscreen,
    ],
  );
  const [measureToolChat, toolChatWidth] = useContainerWidth<HTMLDivElement>();
  const isCompactChatStream = toolChatId ? toolChatWidth <= 420
    : chatLayoutWidth > 0 && chatPaneLayout.centerWidth <= 420;

  const updateWorkspaceSidebarWidth = useCallback((nextWidth: number) => {
    const clamped = Math.round(Math.max(280, Math.min(chatPaneLayout.maxRight, nextWidth)));
    setWorkspaceSidebarWidth(clamped);
    try { localStorage.setItem("keyline.paperclip.wsSidebarWidth", String(clamped)); } catch { /* ignore */ }
  }, [chatPaneLayout.maxRight]);

  const {
    open: partnerRailOpen,
    setOpen: setPartnerRailOpen,
    width: partnerRailWidth,
    setWidth: setPartnerRailWidth,
    setResizing: setPartnerRailResizing,
  } = partnerListRail;

  const setDocSidebarVisible = useCallback((open: boolean) => {
    if (open && !chatPaneLayout.canFitBoth && partnerRailOpen) {
      setPartnerRailOpen(false);
    }
    setDocSidebarOpen(open);
    if (!open) setWorkspaceSidebarFullscreen(false);
  }, [chatPaneLayout.canFitBoth, partnerRailOpen, setPartnerRailOpen]);

  const openPartnerListRail = useCallback(() => {
    if (!chatPaneLayout.canFitBoth && docSidebarOpen) {
      setDocSidebarOpen(false);
      setWorkspaceSidebarFullscreen(false);
    }
    setPartnerRailOpen(true);
  }, [chatPaneLayout.canFitBoth, docSidebarOpen, setPartnerRailOpen]);

  const togglePartnerListRail = useCallback(() => {
    if (partnerRailOpen) {
      setPartnerRailOpen(false);
    } else {
      openPartnerListRail();
    }
  }, [openPartnerListRail, partnerRailOpen, setPartnerRailOpen]);

  const handlePartnerRailResizingChange = useCallback((resizing: boolean) => {
    if (resizing && docSidebarOpen && chatPaneLayout.rightWidth < workspaceSidebarWidth) {
      setWorkspaceSidebarWidth(chatPaneLayout.rightWidth);
      try { localStorage.setItem("keyline.paperclip.wsSidebarWidth", String(chatPaneLayout.rightWidth)); } catch { /* ignore */ }
    }
    setPartnerRailResizing(resizing);
  }, [docSidebarOpen, chatPaneLayout.rightWidth, workspaceSidebarWidth, setPartnerRailResizing]);

  const handleWorkspaceSidebarResizingChange = useCallback((resizing: boolean) => {
    if (resizing && partnerRailOpen && chatPaneLayout.leftWidth < partnerRailWidth) {
      setPartnerRailWidth(chatPaneLayout.leftWidth);
    }
    setWorkspaceSidebarResizing(resizing);
  }, [partnerRailOpen, partnerRailWidth, setPartnerRailWidth, chatPaneLayout.leftWidth]);

  useEffect(() => {
    if (
      section === "chat"
      && !partnerConfigMode
      && !workspaceSidebarFullscreen
      && chatLayoutWidth > 0
      && !chatPaneLayout.canFitBoth
      && partnerListRail.open
      && docSidebarOpen
    ) {
      setDocSidebarOpen(false);
    }
  }, [
    section,
    partnerConfigMode,
    workspaceSidebarFullscreen,
    chatLayoutWidth,
    chatPaneLayout.canFitBoth,
    partnerListRail.open,
    docSidebarOpen,
  ]);

  useEffect(() => {
    if (section !== "chat" || partnerConfigMode) {
      setWorkspaceSidebarFullscreen(false);
    }
    if (section !== "chat") {
      setDocSidebarOpen(false);
      setSidebarDocOpenSeq(0);
      setActiveSidebarArtifact(null);
      setSidebarArtifactOpenSeq(0);
    }
  }, [section, partnerConfigMode]);

  const openDocumentInSidebar = useCallback((doc: MatterDocument) => {
    setActiveDocId(doc.id);
    setActiveSidebarArtifact(null);
    setWorkspaceSidebarTab("files");
    setSidebarDocOpenSeq((n) => n + 1);
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

  const openChatArtifactPreview = useCallback((artifact: AgentArtifactFile) => {
    if (
      sectionRef.current === "chat"
      && !partnerConfigOpenRef.current
      && shouldPreviewArtifactInSidebar(artifact)
    ) {
      setActiveDocId(null);
      setActiveSidebarArtifact(artifact);
      setWorkspaceSidebarTab("files");
      setSidebarArtifactOpenSeq((n) => n + 1);
      setDocSidebarVisible(true);
      return;
    }
    setChatPreviewArtifact(artifact);
  }, [setDocSidebarVisible]);

  const bundleSyncEpochRef = useRef(0);
  const bundleInFlightRef = useRef<Promise<WorkspaceBundle | null> | null>(null);
  const bundleQueuedSyncRef = useRef<{ channel?: string; orgId?: string; silent: boolean } | null>(null);
  const silentBundleFailCountRef = useRef(0);
  const bundleErrorRef = useRef("");
  const silentBundleRetryTimerRef = useRef<number | null>(null);
  const xrayInFlightRef = useRef<Map<string, Promise<MatterXray | null>>>(new Map());
  const xrayQueuedRefreshRef = useRef<Map<string, { silent: boolean }>>(new Map());
  const xraySilentFailCountRef = useRef<Map<string, number>>(new Map());
  const xrayRetryTimerRef = useRef<Map<string, number>>(new Map());
  const workspaceMountedRef = useRef(true);
  const lastSnapshotStructSigRef = useRef("");

  useEffect(() => {
    workspaceMountedRef.current = true;
    return () => {
      workspaceMountedRef.current = false;
      if (silentBundleRetryTimerRef.current !== null) {
        window.clearTimeout(silentBundleRetryTimerRef.current);
        silentBundleRetryTimerRef.current = null;
      }
      for (const timer of xrayRetryTimerRef.current.values()) {
        window.clearTimeout(timer);
      }
      xrayRetryTimerRef.current.clear();
      xrayQueuedRefreshRef.current.clear();
    };
  }, []);

  const loadBundle = useCallback(async (
    targetChannel?: string,
    targetOrgId?: string,
    options?: { silent?: boolean },
  ): Promise<WorkspaceBundle | null> => {
    const silent = options?.silent === true;
    const cid = targetChannel ?? channelId;
    // An explicit channel switch supersedes any queued refresh for the old chat.
    if (!silent) {
      bundleQueuedSyncRef.current = null;
      if (silentBundleRetryTimerRef.current !== null) {
        window.clearTimeout(silentBundleRetryTimerRef.current);
        silentBundleRetryTimerRef.current = null;
      }
    }
    if (silent && bundleInFlightRef.current) {
      bundleQueuedSyncRef.current = { channel: cid, orgId: targetOrgId, silent: true };
      return bundleInFlightRef.current;
    }
    if (!silent && bundleErrorRef.current) {
      const priorError = bundleErrorRef.current;
      bundleErrorRef.current = "";
      setError((current) => current === priorError ? "" : current);
    }
    const epoch = ++bundleSyncEpochRef.current;
    let requestPromise: Promise<WorkspaceBundle | null> | null = null;
    requestPromise = (async (): Promise<WorkspaceBundle | null> => {
      try {
        const next = await workspaceRpc<WorkspaceBundle>("channel_workspace_bundle", {
          channelId: cid,
          ...(targetOrgId ? { orgId: targetOrgId } : {}),
          ...(cloudConversationPages ? { conversationPage: true } : {}),
        });
        if (workspaceMountedRef.current && epoch === bundleSyncEpochRef.current) {
          silentBundleFailCountRef.current = 0;
          if (silentBundleRetryTimerRef.current !== null) {
            window.clearTimeout(silentBundleRetryTimerRef.current);
            silentBundleRetryTimerRef.current = null;
          }
          setBundle((prev) => (prev ? reconcileValue(prev, next) : next));
          if (Array.isArray(next.tools)) {
            setInstalledToolsCache(next.tools);
          }
          if (next.matters?.length) {
            setXrayByMatter((prev) => {
              let changed = false;
              let updated: Record<string, MatterXray> | null = null;
              for (const fresh of next.matters!) {
                const existing = prev[fresh.task.id];
                if (!existing) continue;
                const ownerChanged = existing.matter.ownerAgentId !== fresh.ownerAgentId
                  && fresh.task.updatedAt >= existing.matter.task.updatedAt;
                if (ownerChanged || existing.matter.task.title !== fresh.task.title) {
                  if (!updated) updated = { ...prev };
                  updated[fresh.task.id] = {
                    ...existing,
                    matter: {
                      ...existing.matter,
                      ...(ownerChanged ? {
                        ownerAgentId: fresh.ownerAgentId,
                        collaboratorIds: fresh.collaboratorIds,
                      } : {}),
                      task: {
                        ...existing.matter.task,
                        title: fresh.task.title,
                        ...(fresh.task.titleSource ? { titleSource: fresh.task.titleSource } : {}),
                        ...(ownerChanged ? {
                          assigneeAgentId: fresh.task.assigneeAgentId,
                          updatedAt: fresh.task.updatedAt,
                        } : {}),
                      },
                    },
                  };
                  changed = true;
                }
              }
              return changed && updated ? updated : prev;
            });
          }
          // A passive reconnect may only dismiss its own error. Keep unrelated
          // action failures (including a failed send) available for retry.
          const recovered = bundleErrorRef.current;
          bundleErrorRef.current = "";
          if (!silent) setError("");
          else if (recovered) setError(current => current === recovered ? "" : current);
        }
        return next;
      } catch (failure) {
        if (workspaceMountedRef.current && epoch === bundleSyncEpochRef.current) {
          if (silent) {
            silentBundleFailCountRef.current += 1;
            console.warn("[workspace] silent bundle refresh failed:", failure);
            if (silentBundleFailCountRef.current < 3) {
              if (silentBundleRetryTimerRef.current === null) {
                silentBundleRetryTimerRef.current = window.setTimeout(() => {
                  silentBundleRetryTimerRef.current = null;
                  if (!workspaceMountedRef.current) return;
                  void loadBundle(cid, targetOrgId, { silent: true });
                }, 2_500);
              }
              return null;
            }
          }
          const message = errorText(failure);
          const previous = bundleErrorRef.current;
          bundleErrorRef.current = message;
          setError(current => silent && current && current !== previous ? current : message);
        }
        return null;
      } finally {
        if (bundleInFlightRef.current === requestPromise) {
          bundleInFlightRef.current = null;
          const queued = bundleQueuedSyncRef.current;
          bundleQueuedSyncRef.current = null;
          if (queued && workspaceMountedRef.current) {
            void loadBundle(queued.channel, queued.orgId, { silent: queued.silent });
          }
        }
      }
    })();
    bundleInFlightRef.current = requestPromise;
    return requestPromise;
  }, [channelId, cloudConversationPages]);

  // Built-in 0-Token A2UI tools are seeded natively by WorkspaceStore on boot.

  const dismissPetBubbles = useCallback((criteria: DesktopPetDismissCriteria) => {
    void invoke("desktop_pet_dismiss_bubbles", { criteria }).catch(() => {});
  }, []);

  useEffect(() => {
    void loadBundle(channelId);
  }, [channelId, loadBundle]);

  // Re-attach to any still-running background runtime install/upgrade job in sidecar on startup
  useEffect(() => {
    if (!bundle) return;
    void runtimeInstallManager.hydrateFromBackend();
  }, [bundle]);

  // Keep workspace providers fresh whenever a background runtime install/upgrade finishes
  useEffect(() => {
    if (runtimeInstallState.completionSeq === runtimeInstallCompletionSeqRef.current) return;
    runtimeInstallCompletionSeqRef.current = runtimeInstallState.completionSeq;
    void loadBundle();
  }, [runtimeInstallState.completionSeq, loadBundle]);

  useEffect(() => {
    let mounted = true;
    const receive = (target: WorkspaceOpenTarget | null) => {
      if (!target || !mounted) return;
      if (target.toolHandoffId) {
        if (!rememberToolHandoff(recentToolHandoffs.current, target.toolHandoffId)) return;
        void invoke("agent_workspace_take_target", { ackToolHandoffId: target.toolHandoffId }).catch(() => {});
      }
      setPendingTarget({ target });
    };
    // Subscribe before draining the native cold-start slot. Keep this listener stable
    // when switching chats so a route change cannot replay a delivered draft.
    const sub = listen<WorkspaceOpenTarget>("agent-workspace-open", event => receive(event.payload));
    const drain = () => {
      if (mounted) void invoke<WorkspaceOpenTarget | null>("agent_workspace_take_target").then(receive).catch(() => {});
    };
    void sub.then(drain, drain);
    return () => {
      mounted = false;
      void sub.then(fn => fn()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    const unlisteners: (() => void)[] = [];
    let eventBundleTimer: number | null = null;
    let eventBundleTimerDueAt = 0;
    let lastEventBundleSyncAt = 0;
    let conversationTimer: number | null = null;
    let conversationInFlight = false;
    let conversationDirty = false;
    lastSnapshotStructSigRef.current = "";
    let pendingSnapshot: Snapshot | null = null;
    let pendingDeltas: Map<string, { channelId?: string; runId: string; assistantId: string; text: string }> | null = null;
    let snapshotRafId = 0;
    let needsRefreshOnVisible = false;

    const flushPendingSnapshot = () => {
      snapshotRafId = 0;
      const incoming = pendingSnapshot;
      const deltas = pendingDeltas;
      pendingSnapshot = null;
      pendingDeltas = null;
      if (!mounted || (!incoming && !deltas)) return;
      let missingAssistant = false;
      setBundle((current) => {
        if (!current) return current;
        let nextSnapshot = current.snapshot;
        if (incoming && (!incoming.channelId || incoming.channelId === channelId)) {
          nextSnapshot = reconcileValue(nextSnapshot, incoming);
        }
        if (deltas && deltas.size > 0) {
          let nextMessages = nextSnapshot.messages;
          let copiedMessages = false;
          for (const delta of deltas.values()) {
            if (delta.channelId && delta.channelId !== channelId) continue;
            const idx = nextMessages.findIndex((m) => m.id === delta.assistantId);
            if (idx >= 0) {
              const existing = nextMessages[idx]!;
              if (existing.text !== delta.text) {
                if (!copiedMessages) {
                  nextMessages = nextMessages.slice();
                  copiedMessages = true;
                }
                nextMessages[idx] = { ...existing, text: delta.text };
              }
            } else {
              missingAssistant = true;
            }
          }
          if (copiedMessages) {
            nextSnapshot = { ...nextSnapshot, messages: nextMessages };
          }
        }
        if (nextSnapshot === current.snapshot) return current;
        return { ...current, snapshot: nextSnapshot };
      });
      if (missingAssistant) {
        scheduleEventBundleSync(320);
      }
    };

    const snapshotStructuralSignature = (snapshot: Snapshot): string => {
      const runsSig = (snapshot.runs ?? [])
        .map((r) => `${r.id}:${r.status}:${r.phase ?? ""}:${r.tools?.length ?? 0}:${r.artifacts?.length ?? 0}:${r.backgroundTaskId ?? ""}:${r.error ? 1 : 0}`)
        .join(",");
      const topicSig = snapshot.activeTopicRun
        ? `${snapshot.activeTopicRun.id}:${snapshot.activeTopicRun.status}:${snapshot.activeTopicRun.phase ?? ""}`
        : "";
      const tasksSig = (snapshot.tasks ?? [])
        .slice(0, 12)
        .map((t) => `${t.id}:${t.status}:${t.title}`)
        .join(",");
      const asyncSig = (snapshot.activeAsyncCommands ?? [])
        .map((c) => `${c.jobId}:${c.startedAt}:${c.wakeOnComplete ? 1 : 0}`)
        .join(",");
      const asyncSubagentSig = (snapshot.activeAsyncSubagents ?? [])
        .map((s) => `${s.jobId}:${s.stepCount}:${s.activeLabel ?? ""}:${s.detachedFromSync ? 1 : 0}`)
        .join(",");
      const watchSig = (snapshot.activeWakeupWatches ?? [])
        .map((w) => `${w.watchId}:${w.status}:${w.checkCount}:${w.updatedAt}`)
        .join(",");
      return `${snapshot.channelId ?? ""}|m:${snapshot.messages?.length ?? 0}|mem:${snapshot.memory?.length ?? 0}|r:${runsSig}|t:${topicSig}|bg:${tasksSig}|ac:${asyncSig}|as:${asyncSubagentSig}|aw:${watchSig}`;
    };
    const scheduleEventBundleSync = (minIntervalMs = 320) => {
      const now = Date.now();
      const elapsed = now - lastEventBundleSyncAt;
      if (elapsed >= minIntervalMs && eventBundleTimer === null) {
        lastEventBundleSyncAt = now;
        void loadBundle(channelId, undefined, { silent: true });
        return;
      }
      const delay = Math.max(120, minIntervalMs - elapsed);
      const dueAt = now + delay;
      if (eventBundleTimer !== null) {
        if (dueAt >= eventBundleTimerDueAt) return;
        window.clearTimeout(eventBundleTimer);
        eventBundleTimer = null;
      }
      eventBundleTimerDueAt = dueAt;
      eventBundleTimer = window.setTimeout(() => {
        eventBundleTimer = null;
        eventBundleTimerDueAt = 0;
        if (!mounted || document.hidden) {
          if (mounted && document.hidden) needsRefreshOnVisible = true;
          return;
        }
        lastEventBundleSyncAt = Date.now();
        void loadBundle(channelId, undefined, { silent: true });
      }, delay);
    };
    const scheduleConversationSync = () => {
      if (!cloudConversationPages || !mounted || (sectionRef.current !== "chat" && toolChatIdRef.current !== channelId) || partnerConfigOpenRef.current) return;
      if (document.hidden) {
        needsRefreshOnVisible = true;
        return;
      }
      if (conversationInFlight) {
        conversationDirty = true;
        return;
      }
      if (conversationTimer !== null) return;
      conversationTimer = window.setTimeout(async () => {
        conversationTimer = null;
        if (!mounted) return;
        conversationInFlight = true;
        try {
          const next = await cloudConversationPages.readConversationPage(channelId);
          if (mounted && next.channelId === channelId) {
            pendingSnapshot = next;
            if (snapshotRafId === 0) snapshotRafId = requestAnimationFrame(flushPendingSnapshot);
          }
        } catch (failure) {
          if (mounted) scheduleEventBundleSync(600);
        } finally {
          conversationInFlight = false;
          if (conversationDirty) {
            conversationDirty = false;
            scheduleConversationSync();
          }
        }
      }, 180);
    };

    let wasHidden = document.hidden;
    const onVisibilityOrFocus = () => {
      if (!mounted) return;
      if (document.hidden) {
        wasHidden = true;
        return;
      }
      const returnedFromHidden = wasHidden;
      wasHidden = false;
      if (!needsRefreshOnVisible && !returnedFromHidden) return;
      needsRefreshOnVisible = false;
      lastEventBundleSyncAt = Date.now();
      void loadBundle(channelId, undefined, { silent: true });
    };
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("focus", onVisibilityOrFocus);

    void Promise.all([
      listen<{ channelId?: string; runId: string; assistantId: string; text: string }>("agent-delta", (event) => {
        if (!mounted) return;
        if (document.hidden) {
          needsRefreshOnVisible = true;
          return;
        }
        const delta = event.payload;
        if (!delta || !delta.assistantId) return;
        if (delta.channelId && delta.channelId !== channelId) return;
        if (!pendingDeltas) pendingDeltas = new Map();
        pendingDeltas.set(delta.assistantId, delta);
        if (snapshotRafId === 0) {
          snapshotRafId = requestAnimationFrame(flushPendingSnapshot);
        }
      }),
      listen<Snapshot>("agent-event", (event) => {
        if (!mounted) return;
        if (document.hidden) {
          needsRefreshOnVisible = true;
          return;
        }
        const incoming = event.payload;
        const isCurrentChannel = !incoming.channelId || incoming.channelId === channelId;
        if (cloudConversationPages) {
          if (isCurrentChannel) scheduleConversationSync();
          return;
        }
        if (isCurrentChannel) {
          pendingSnapshot = incoming;
          if (snapshotRafId === 0) {
            snapshotRafId = requestAnimationFrame(flushPendingSnapshot);
          }
          const sig = snapshotStructuralSignature(incoming);
          const isPureTextDelta = Boolean(lastSnapshotStructSigRef.current) && sig === lastSnapshotStructSigRef.current;
          lastSnapshotStructSigRef.current = sig;
          scheduleEventBundleSync(isPureTextDelta ? 3_000 : 320);
        } else {
          scheduleEventBundleSync(320);
        }
      }),
      listen<string>("agent-runtime-error", (event) => {
        if (!mounted) return;
        // A worker can turn over during an update. Verify the connection
        // through the normal read-only refresh before requesting a restart.
        bundleErrorRef.current ||= event.payload;
        scheduleEventBundleSync(600);
      }),
      listen<UpdateStateSnapshot>("agent-update-state", (event) => {
        if (!mounted) return;
        setLiveUpdateState(event.payload ?? null);
      }),
      listen<PlannedRestartResumeSummary>("agent-update-resumed", (event) => {
        if (!mounted || !event.payload) return;
        showDotWhisper(formatPlannedRestartResumeWhisper(event.payload), 4200);
        scheduleEventBundleSync(250);
      }),
      listen<CloudStatusSnapshotView>("cloud-state-update", (event) => {
        if (!mounted || !event.payload) return;
        setCloudStatus(event.payload);
      }),
      listen<{ changedTypes?: string[]; matterIds?: string[]; channelIds?: string[] }>("cloud-workspace-updated", () => {
        if (!mounted || document.hidden) {
          needsRefreshOnVisible = true;
          return;
        }
        scheduleEventBundleSync(220);
      }),
      ...(cloudConversationPages ? [
        listen<{ channelId?: string }>("conversation-updated", (event) => {
          if (!event.payload?.channelId || event.payload.channelId === channelId) scheduleConversationSync();
          // WSS relay folds snapshot broadcasts (including project wikiRevision / wikiCurating)
          // into `conversation-updated`; trigger a debounced bundle sync when viewing tasks or on global events.
          if (sectionRef.current === "tasks" || !event.payload?.channelId) {
            scheduleEventBundleSync(600);
          }
        }),
      ] : []),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });
    return () => {
      mounted = false;
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      window.removeEventListener("focus", onVisibilityOrFocus);
      if (snapshotRafId !== 0) {
        cancelAnimationFrame(snapshotRafId);
        snapshotRafId = 0;
      }
      if (eventBundleTimer !== null) {
        window.clearTimeout(eventBundleTimer);
        eventBundleTimer = null;
      }
      if (conversationTimer !== null) window.clearTimeout(conversationTimer);
      unlisteners.forEach((fn) => fn());
    };
  }, [channelId, cloudConversationPages, loadBundle]);

  const currentChannel = useMemo(
    () => resolveActiveDirectChannel(bundle?.channels ?? [], channelId, bundle?.agents ?? []),
    [bundle?.channels, bundle?.agents, channelId],
  );
  const directPartnerChat = currentChannel?.kind === "direct" && !isExternalChannel(currentChannel);

  useEffect(() => {
    if (bundle && currentChannel && currentChannel.id !== channelId) {
      setChannelId(currentChannel.id);
    }
  }, [bundle, currentChannel, channelId, setChannelId]);
  const agentsById = useMemo(
    () => new Map((bundle?.agents ?? []).map((a) => [a.id, a])),
    [bundle?.agents],
  );
  const agentsByIdRef = useRef(agentsById);
  agentsByIdRef.current = agentsById;
  const providersById = useMemo(
    () => new Map((bundle?.providers ?? []).map((p) => [p.id, p])),
    [bundle?.providers],
  );
  const primaryAgent = currentChannel?.primaryAgentId ? agentsById.get(currentChannel.primaryAgentId) : undefined;
  const primaryProvider = primaryAgent ? providersById.get(primaryAgent.runtimeProviderId) : undefined;
  const secretaryAgent = useMemo(
    () => (bundle?.secretaryAgentId ? agentsById.get(bundle.secretaryAgentId) : undefined)
      ?? bundle?.agents.find((a) => !a.archived)
      ?? bundle?.agents[0],
    [bundle?.secretaryAgentId, bundle?.agents, agentsById],
  );
  const prevMessagesByRunRef = useRef<Map<string, Snapshot["messages"]>>(new Map());
  const messagesByRun = useMemo(() => {
    const grouped = new Map<string, Snapshot["messages"]>();
    const list = snapshotMessages;
    if (!list) {
      prevMessagesByRunRef.current = grouped;
      return grouped;
    }
    for (let i = 0; i < list.length; i += 1) {
      const msg = list[i]!;
      const bucket = grouped.get(msg.runId);
      if (bucket) bucket.push(msg);
      else grouped.set(msg.runId, [msg]);
    }
    const stabilized = stabilizeGroupedMap(prevMessagesByRunRef.current, grouped);
    prevMessagesByRunRef.current = stabilized;
    return stabilized;
  }, [snapshotMessages]);
  useEffect(() => {
    let active = true;
    void workspaceRpc<CloudStatusSnapshotView>("cloud_status_get")
      .then((st) => {
        if (active && st) setCloudStatus(st);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const onlinePeerWorkstations = useMemo(
    () => isTauri() && teamAccount && !remoteBlocked ? pickOnlinePeerWorkstations(cloudStatus?.devices ?? []) : [],
    [cloudStatus?.devices, teamAccount, remoteBlocked],
  );

  const primaryAgentEngineConsistency = useMemo(() => {
    if (!primaryAgent) return null;
    return evaluateLocalEngineConsistencyClient({
      agent: primaryAgent,
      localProviders: bundle?.providers ?? [],
      remoteDevices: onlinePeerWorkstations,
    });
  }, [primaryAgent, bundle?.providers, onlinePeerWorkstations]);

  const activeSingleTurnOverride =
    currentChannel && singleTurnRuntimeOverride?.channelId === currentChannel.id
      ? singleTurnRuntimeOverride
      : null;

  const runningRun = bundle?.snapshot.runs.find((r) => r.status === "running");
  const hasRuns = Boolean(bundle?.snapshot.runs.length);
  const canRestart = Boolean(currentChannel && hasRuns && !sending && !restarting && !runningRun);

  // Track transient celebration / terminal reaction right after an active run finishes
  const [celebratingRunId, setCelebratingRunId] = useState<string | null>(null);
  const [recentTerminalRunId, setRecentTerminalRunId] = useState<string | null>(null);
  const trackedRunningIdRef = useRef<string | null>(null);
  const trackedChannelIdRef = useRef<string>(channelId);
  const chatMainRef = useRef<HTMLDivElement>(null);
  const toolChatRef = useCallback((node: HTMLDivElement | null) => {
    chatMainRef.current = node;
    measureToolChat(node);
  }, [measureToolChat]);
  const [dotWhisper, setDotWhisper] = useState<string | null>(null);
  const dotWhisperTimerRef = useRef<number | null>(null);
  const [presenceRespondBusy, setPresenceRespondBusy] = useState(false);

  // Report real OS-level idle time (macOS CGEventSource) + window focus to the 0-Token RhythmSensor
  // even while the user works in external apps (IDE, browser, Feishu).
  useEffect(() => {
    const report = async (focused: boolean) => {
      let idleSeconds = focused ? 0 : 15;
      try {
        const osIdle = await invoke<number | null>("system_idle_seconds");
        if (typeof osIdle === "number" && Number.isFinite(osIdle) && osIdle >= 0) {
          idleSeconds = Math.floor(osIdle);
        }
      } catch {
        // Fallback for non-Tauri or unsupported platforms
      }
      void workspaceRpc("presence_report_activity", {
        isWindowFocused: focused,
        idleSeconds,
      }).catch(() => {});
    };
    void report(typeof document !== "undefined" ? document.hasFocus() : true);
    const onFocus = () => { void report(true); };
    const onBlur = () => { void report(false); };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    const timer = window.setInterval(() => {
      void report(typeof document !== "undefined" ? document.hasFocus() : false);
    }, 60_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.clearInterval(timer);
    };
  }, []);
  const dotPokeCountRef = useRef(0);
  const [desktopPetVisible, setDesktopPetVisible] = useState(false);
  const [workspaceWindowFocused, setWorkspaceWindowFocused] = useState<boolean>(
    () => (typeof document !== "undefined" ? !document.hidden && document.hasFocus() : false),
  );
  useEffect(() => {
    const syncFocus = () => {
      setWorkspaceWindowFocused(!document.hidden && document.hasFocus());
    };
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
    };
  }, []);
  const [browserSnapshot, setBrowserSnapshot] = useState<BrowserWorkspaceSnapshot | null>(null);
  const [preferredBrowserTabId, setPreferredBrowserTabId] = useState<string | null>(null);
  const browserRevealNonceRef = useRef(0);
  const [matterBrowserReveal, setMatterBrowserReveal] = useState<{
    matterId: string;
    tabId?: string;
    nonce: number;
  } | null>(null);
  const sideChatRevealNonceRef = useRef(0);
  const [matterSideChatReveal, setMatterSideChatReveal] = useState<{
    matterId: string;
    channelId: string;
    approvalId?: string;
    nonce: number;
  } | null>(null);

  const openBrowserSettings = useCallback(() => {
    setPartnerConfigMode(null);
    setXrayMatterId(null);
    setSettingsPage("browser");
    setSection("settings");
  }, [setSection]);

  const openCapabilitySettings = useCallback((page: "connections" | "plugins") => {
    setSettingsPage(page);
    setSection("settings");
  }, [setSection]);

  const openEmbeddedBrowserRef = useRef<(opts?: {
    tabId?: string;
    taskId?: string;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  }) => void>(() => {});
  const focusCreatedMatterRef = useRef<(created: MatterSummary) => Promise<void>>(async () => {});
  const focusMatterByIdRef = useRef<(taskId: string) => Promise<void>>(async () => {});

  useEffect(() => {
    let mounted = true;
    void invoke<boolean>("desktop_pet_is_visible").then((visible) => {
      if (mounted) setDesktopPetVisible(Boolean(visible));
    }).catch(() => {});
    void workspaceRpc<BrowserWorkspaceSnapshot>("browser_status", {}).then((snap) => {
      if (mounted && snap && "tabs" in snap) setBrowserSnapshot(snap);
    }).catch(() => {});
    let unlisten: (() => void) | undefined;
    let unlistenBrowser: (() => void) | undefined;
    let unlistenReveal: (() => void) | undefined;
    let unlistenShortcut: (() => void) | undefined;
    void listen<{ visible: boolean }>("desktop-pet-state", (event) => {
      if (mounted) setDesktopPetVisible(Boolean(event.payload?.visible));
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    }).catch(() => {});
    void listen<BrowserWorkspaceSnapshot>("browser-state", (event) => {
      if (mounted && event.payload && "tabs" in event.payload) {
        setBrowserSnapshot(event.payload);
      }
    }).then((fn) => {
      if (mounted) unlistenBrowser = fn;
      else fn();
    }).catch(() => {});
    void listen<{
      tabId?: string;
      taskId?: string;
      rootTaskId?: string;
      channelId?: string;
      agentId?: string;
    }>("browser-reveal-tab", (event) => {
      if (!mounted) return;
      openEmbeddedBrowserRef.current(event.payload ?? {});
    }).then((fn) => {
      if (mounted) unlistenReveal = fn;
      else fn();
    }).catch(() => {});
    void listen<{ key?: string }>("browser-shortcut", (event) => {
      if (!mounted) return;
      const key = event.payload?.key;
      if (key === "k") {
        setCommandPaletteOpen((open) => !open);
      } else if (key === "1") {
        openTasksNavRef.current();
      } else if (key === "2") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setToolsRailRevealSeq((n) => n + 1);
        setSection("tools");
      } else if (key === "3") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("browser");
      } else if (key === "4") {
        openAutomationsNavRef.current();
      } else if (key === "5") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("marketplace");
      } else if (key === "6" && hasExternalChannelsRef.current) {
        openExternalMessagesNavRef.current();
      }
    }).then((fn) => {
      if (mounted) unlistenShortcut = fn;
      else fn();
    }).catch(() => {});

    const onCustomOpenBrowser = (event: Event) => {
      const detail = (event as CustomEvent<{
        tabId?: string;
        taskId?: string;
        rootTaskId?: string;
        channelId?: string;
        agentId?: string;
      }>).detail;
      openEmbeddedBrowserRef.current(detail);
    };
    window.addEventListener("keyline:open-browser-tab", onCustomOpenBrowser);

    return () => {
      mounted = false;
      unlisten?.();
      unlistenBrowser?.();
      unlistenReveal?.();
      unlistenShortcut?.();
      window.removeEventListener("keyline:open-browser-tab", onCustomOpenBrowser);
    };
  }, [setSection]);

  useEffect(() => {
    const onWorkspaceRefresh = () => {
      void loadBundle();
    };
    window.addEventListener("keyline:workspace-refresh", onWorkspaceRefresh);
    return () => window.removeEventListener("keyline:workspace-refresh", onWorkspaceRefresh);
  }, [loadBundle]);

  useEffect(() => () => {
    if (dotWhisperTimerRef.current !== null) {
      window.clearTimeout(dotWhisperTimerRef.current);
    }
  }, []);

  const showDotWhisper = useCallback((text: string, durationMs = 2800) => {
    setDotWhisper(text);
    if (dotWhisperTimerRef.current !== null) {
      window.clearTimeout(dotWhisperTimerRef.current);
    }
    dotWhisperTimerRef.current = window.setTimeout(() => {
      setDotWhisper(null);
      dotWhisperTimerRef.current = null;
    }, durationMs);
  }, []);

  const handleToggleDesktopPet = useCallback(async () => {
    try {
      const nextVisible = await invoke<boolean>("desktop_pet_toggle");
      setDesktopPetVisible(Boolean(nextVisible));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => {
    if (trackedChannelIdRef.current !== channelId) {
      trackedChannelIdRef.current = channelId;
      trackedRunningIdRef.current = runningRun?.id ?? null;
      setCelebratingRunId(null);
      setRecentTerminalRunId(null);
      setDotWhisper(null);
      if (dotWhisperTimerRef.current !== null) {
        window.clearTimeout(dotWhisperTimerRef.current);
        dotWhisperTimerRef.current = null;
      }
      return;
    }
    const prevRunningId = trackedRunningIdRef.current;
    if (runningRun) {
      trackedRunningIdRef.current = runningRun.id;
      setCelebratingRunId(null);
      setRecentTerminalRunId(null);
      return;
    }
    if (prevRunningId) {
      trackedRunningIdRef.current = null;
      const finished = bundle?.snapshot.runs.find((r) => r.id === prevRunningId);
      if (finished?.status === "completed") {
        setCelebratingRunId(finished.id);
        const timer = window.setTimeout(() => {
          setCelebratingRunId((curr) => (curr === finished.id ? null : curr));
        }, 5200);
        return () => window.clearTimeout(timer);
      }
      if (finished && (finished.status === "failed" || finished.status === "stopped" || finished.status === "interrupted")) {
        setRecentTerminalRunId(finished.id);
        const timer = window.setTimeout(() => {
          setRecentTerminalRunId((curr) => (curr === finished.id ? null : curr));
        }, 9000);
        return () => window.clearTimeout(timer);
      }
    }
  }, [bundle?.snapshot.runs, channelId, runningRun]);

  const desktopPeerBundles = useDesktopPeerBundles(
    cloudStatus,
    isTauri() && !computerMenu && desktopDeviceScope === "all",
  );
  const localDeviceLabel = useMemo(() => {
    if (!cloudStatus?.signedIn) return "";
    const self = cloudStatus.devices.find(d => d.deviceId === cloudStatus.deviceId);
    return self ? deviceDisplayName(self) : (cloudStatus.deviceName?.trim() || tr("本机", "This computer"));
  }, [cloudStatus, tr]);
  const pendingApprovals = useMemo(() => {
    const local = normalizeApprovalRequests(bundle?.approvals);
    if (!isTauri() || desktopDeviceScope !== "all" || desktopPeerBundles.approvals.length === 0) return local;
    const seen = new Set(local.map(a => a.id));
    return [...local, ...desktopPeerBundles.approvals.filter(a => !seen.has(a.id))];
  }, [bundle?.approvals, desktopDeviceScope, desktopPeerBundles.approvals]);
  const sideChatChannelsById = useMemo(
    () => new Map((bundle?.sideChatChannels ?? []).map((c) => [c.id, c])),
    [bundle?.sideChatChannels],
  );
  const matters = useMemo<DeviceScopedMatter[]>(() => {
    const local = withPendingApprovals(bundle?.matters ?? [], pendingApprovals) as DeviceScopedMatter[];
    if (!isTauri() || desktopDeviceScope !== "all" || desktopPeerBundles.matters.length === 0) return local;
    const taggedLocal: DeviceScopedMatter[] = local.map(m => ({
      ...m,
      sourceDeviceId: cloudStatus?.deviceId || "local",
      sourceDeviceName: localDeviceLabel || tr("本机", "This computer"),
    }));
    const merged = [...taggedLocal, ...desktopPeerBundles.matters];
    merged.sort((a, b) => (b.lastDeliveredAt ?? b.task.updatedAt ?? b.task.createdAt ?? 0)
      - (a.lastDeliveredAt ?? a.task.updatedAt ?? a.task.createdAt ?? 0));
    return merged;
  }, [bundle?.matters, pendingApprovals, desktopDeviceScope, desktopPeerBundles.matters, cloudStatus?.deviceId, localDeviceLabel, tr]);

  const [ensuredGlobalLobbyId, setEnsuredGlobalLobbyId] = useState<string | null>(null);
  const globalLobbyMatter = useMemo(
    () => (bundle?.matters ?? []).find(
      (m) => m.task.matterRole === "global_lobby" && (!activeOrgId || !m.task.orgId || m.task.orgId === activeOrgId),
    ) ?? null,
    [bundle?.matters, activeOrgId],
  );
  const standardMatters = useMemo(
    () => matters.filter((m) => m.task.matterRole !== "global_lobby"),
    [matters],
  );
  const activeLobbyMatterId = globalLobbyMatter?.task.id ?? ensuredGlobalLobbyId;
  const globalLobbyAgent = useMemo(() => {
    const candidates = (bundle?.agents ?? []).filter((a) => !a.archived);
    const preferredId = globalLobbyMatter?.ownerAgentId;
    if (preferredId) {
      const matched = candidates.find((a) => a.id === preferredId);
      if (matched) return matched;
    }
    return candidates[0] ?? null;
  }, [bundle?.agents, globalLobbyMatter?.ownerAgentId]);
  const globalLobbyLabel = globalLobbyAgent?.name?.trim() || tr("我的伙伴", "My Partner");
  const globalLobbyRunning = Boolean(
    globalLobbyMatter
    && (globalLobbyMatter.task.status === "running" || globalLobbyMatter.matterPhase === "running"),
  );

  useEffect(() => {
    setEnsuredGlobalLobbyId(null);
  }, [activeOrgId]);

  const mattersRef = useRef<DeviceScopedMatter[]>(matters);
  mattersRef.current = matters;
  const pendingApprovalsRef = useRef(pendingApprovals);
  pendingApprovalsRef.current = pendingApprovals;
  const cloudStatusRef = useRef(cloudStatus);
  cloudStatusRef.current = cloudStatus;
  const desktopDeviceScopeRef = useRef(desktopDeviceScope);
  desktopDeviceScopeRef.current = desktopDeviceScope;
  const desktopPeerRefreshRef = useRef(desktopPeerBundles.refresh);
  desktopPeerRefreshRef.current = desktopPeerBundles.refresh;
  const activeMatterIdRef = useRef<string | null>(null);
  activeMatterIdRef.current = xrayMatterId ?? selectedTaskId ?? sidebarTaskId ?? null;

  const resolveTaskRemoteTarget = useCallback((
    taskId?: string | null,
    approvalId?: string | null,
  ): RemoteMatterTarget | null => (
    resolveRemoteMatterTarget({
      taskId,
      approvalId,
      matters: mattersRef.current,
      approvals: pendingApprovalsRef.current,
      cloudStatus: cloudStatusRef.current,
      enabled: isTauri() && !computerMenu && desktopDeviceScopeRef.current === "all",
    })
  ), [computerMenu]);

  const matterRpcForTask = useCallback(<T = unknown>(
    taskId: string | null | undefined,
    method: string,
    args: Record<string, unknown> = {},
  ): Promise<T> => {
    const target = resolveTaskRemoteTarget(taskId);
    return invokeDesktopMatterRpc<T>(method, args, target, workspaceRpc);
  }, [resolveTaskRemoteTarget]);

  const matterRpcForApproval = useCallback(<T = unknown>(
    approvalId: string,
    method: string,
    args: Record<string, unknown> = {},
  ): Promise<T> => {
    const target = resolveTaskRemoteTarget(undefined, approvalId)
      ?? resolveTaskRemoteTarget(activeMatterIdRef.current);
    return invokeDesktopMatterRpc<T>(method, args, target, workspaceRpc);
  }, [resolveTaskRemoteTarget]);

  const refreshAfterMatterMutation = useCallback(async (
    taskId?: string | null,
    options?: { silent?: boolean },
  ) => {
    const target = resolveTaskRemoteTarget(taskId);
    if (target) {
      await desktopPeerRefreshRef.current();
    } else {
      await loadBundle(undefined, undefined, options);
    }
  }, [loadBundle, resolveTaskRemoteTarget]);

  const handleConfirmDeleteMatter = useCallback(async () => {
    if (!pendingDeleteMatter || deletingMatter) return;
    const targetId = pendingDeleteMatter.task.id;
    setDeletingMatter(true);
    try {
      await matterRpcForTask(targetId, "matter_delete", { taskId: targetId });
      dismissPetBubbles({ taskId: targetId });
      setPendingDeleteMatter(null);
      setXrayMatterId((curr) => (curr === targetId ? null : curr));
      setSidebarTaskId((curr) => (curr === targetId ? null : curr));
      setSelectedTaskId((curr) => (curr === targetId ? null : curr));
      expandedMatterThreads.current.delete(targetId);
      setXrayByMatter((prev) => {
        if (!(targetId in prev)) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      await refreshAfterMatterMutation(targetId);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setDeletingMatter(false);
    }
  }, [pendingDeleteMatter, deletingMatter, dismissPetBubbles, matterRpcForTask, refreshAfterMatterMutation]);
  const initialTaskAppliedRef = useRef(false);
  useEffect(() => {
    if (!initialTaskId || initialTaskAppliedRef.current || !bundle) return;
    initialTaskAppliedRef.current = true;
    setSection("tasks");
    setSelectedTaskId(initialTaskId);
    setXrayMatterId(initialTaskId);
    void loadMatterXray(initialTaskId);
  }, [initialTaskId, bundle]);
  const prevMattersBySourceRunRef = useRef<Map<string, MatterSummary[]>>(new Map());
  const mattersBySourceRun = useMemo(() => {
    const map = new Map<string, MatterSummary[]>();
    for (const m of matters) {
      if (!m.task.sourceRunId) continue;
      const list = map.get(m.task.sourceRunId) ?? [];
      list.push(m);
      map.set(m.task.sourceRunId, list);
    }
    const stabilized = stabilizeGroupedMap(prevMattersBySourceRunRef.current, map);
    prevMattersBySourceRunRef.current = stabilized;
    return stabilized;
  }, [matters]);

  const organizations = useMemo(() => bundle?.organizations?.filter(org => !org.archived) ?? [], [bundle?.organizations]);
  const workbenchTransfer = useRef<number | null>(null);
  const requestWorkbenchSwap = () => {
    const nonce = Date.now();
    workbenchTransfer.current = nonce;
    return nonce;
  };
  const toolMatterId = toolView ? workbench.toolMatterIds.get(toolView.toolId) : undefined;
  // An explicitly opened automation task may not be included in the task rail.
  const toolMatters = useMemo(() => {
    if (!toolMatterId || matters.some(m => m.task.id === toolMatterId)) return matters;
    const extra = xrayByMatter[toolMatterId]?.matter;
    return extra && extra.task.orgId === activeOrgId ? [extra, ...matters] : matters;
  }, [toolMatterId, matters, xrayByMatter, activeOrgId]);
  const toolMatter = toolMatterId
    ? toolMatters.find(m => m.task.id === toolMatterId && (!m.task.orgId || m.task.orgId === activeOrgId))
    : undefined;
  const toolTaskDetail = toolView && toolMatter && activeOrgId
    ? { ...toolView, orgId: activeOrgId, matter: toolMatter } : null;
  const visibleToolTask = toolSide?.tab === "partners" ? null : toolTaskDetail;
  const toolTaskDetailRef = useRef(visibleToolTask);
  toolTaskDetailRef.current = visibleToolTask;
  const activeOrg = useMemo(
    () => organizations.find((o) => o.id === activeOrgId) ?? organizations[0],
    [organizations, activeOrgId],
  );
  const activeAgents = useMemo(
    () => (bundle?.agents ?? []).filter((a) => !a.archived),
    [bundle?.agents],
  );
  const needsFirstOrg = Boolean(bundle && organizations.length === 0);
  const needsFirstAgent = Boolean(bundle && !needsFirstOrg && activeOrg && activeAgents.length === 0);
  const firstPartnerTask = undefined;
  const viewingPartnerTask = false;
  const showOrgOnboarding = Boolean(bundle && needsFirstOrg && section !== "settings");
  const canReviewSchedules = Boolean(bundle?.schedules?.length);
  const showFirstAgentOnboarding = Boolean(
    bundle && !showOrgOnboarding && needsFirstAgent && !viewingPartnerTask
    && section !== "settings" && section !== "tools" && section !== "marketplace"
    && !(section === "automations" && canReviewSchedules),
  );
  const firstUseActive = useRef(false);
  firstUseActive.current = showOrgOnboarding || showFirstAgentOnboarding;

  const handleSelectOrg = useCallback(async (orgId: string) => {
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setSidebarTaskId(null);
    setTaskAgentFilter("all");
    setTaskProjectFilter("all");
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    setWikiRevealRequest(null);
    setProjectModal(null);
    setActiveDocId(null);
    setDocSidebarVisible(false);
    setPartnerConfigMode(null);
    try {
      await workspaceRpc("organization_set_active", { orgId });
      const next = await loadBundle("", orgId);
      const nextCh = next ? resolveActiveDirectChannel(next.channels, "", next.agents) : undefined;
      if (nextCh) setChannelId(nextCh.id);
      if (section === "settings") setSection("tasks");
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, section, setChannelId, setDocSidebarVisible, setSection]);

  const handleSaveOrgEdit = useCallback(async (payload: { id: string; name: string; mission: string; color: string }) => {
    await workspaceRpc<Organization>("organization_upsert", {
      id: payload.id,
      name: payload.name,
      mission: payload.mission,
      color: payload.color,
      activate: false,
    });
    await loadBundle();
  }, [loadBundle]);

  const handleDeleteOrg = useCallback(async (id: string) => {
    const res = await workspaceRpc<{ deleted: boolean; nextActiveOrgId: string | null }>("organization_delete", { id });
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setSidebarTaskId(null);
    setTaskAgentFilter("all");
    setTaskProjectFilter("all");
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    setWikiRevealRequest(null);
    setProjectModal(null);
    setActiveDocId(null);
    setDocSidebarVisible(false);
    setPartnerConfigMode(null);
    const next = await loadBundle("", res.nextActiveOrgId ?? undefined);
    const nextCh = next ? resolveActiveDirectChannel(next.channels, "", next.agents) : undefined;
    setChannelId(nextCh?.id ?? "");
    if (!res.nextActiveOrgId && section === "settings") {
      setSection("chat");
    }
  }, [loadBundle, section, setChannelId, setDocSidebarVisible, setSection]);

  // Both partner entry points share the same canonical direct channel, including
  // the first open when the channel has not yet been provisioned.
  const pendingDirectChannels = useRef(new Map<string, Promise<Channel>>());
  const createDirectChannel = useCallback((agent: AgentProfile) => {
    const key = JSON.stringify([activeOrgId, agent.id]);
    const pending = pendingDirectChannels.current.get(key);
    if (pending) return pending;
    const request = workspaceRpc<Channel>("channel_create", {
      ...(activeOrgId ? { orgId: activeOrgId } : {}),
      kind: "direct",
      title: agent.name,
      description: agent.description,
      primaryAgentId: agent.id,
      defaultCwd: agent.defaultCwd,
    }).finally(() => pendingDirectChannels.current.delete(key));
    pendingDirectChannels.current.set(key, request);
    return request;
  }, [activeOrgId]);

  const ensureDirectChannel = useCallback(async (agent: AgentProfile): Promise<string> => {
    const existing = findCanonicalDirectChannel(bundle?.channels ?? [], agent.id);
    if (existing) {
      setChannelId(existing.id);
      return existing.id;
    }
    const created = await createDirectChannel(agent);
    if (workspaceMountedRef.current && continuationOrg.current === activeOrgId) {
      setChannelId(created.id);
      await loadBundle(created.id);
    }
    return created.id;
  }, [activeOrgId, bundle?.channels, createDirectChannel, loadBundle, setChannelId]);

  const [toolChannelError, setToolChannelError] = useState("");
  useEffect(() => {
    setBrowserSidebarMatterId(null);
    setBrowserSidebarPartnerId(null);
    setBrowserSidebarPartnerVisible(false);
    setPartnerSidebarTabsByChannel({});
    clearFilePreviewState();
  }, [activeOrgId]);
  useEffect(() => {
    setToolChannelError("");
  }, [activeOrgId, embeddedPartner?.id]);
  useEffect(() => {
    if (!embeddedPartner || embeddedChannel || toolChannelError) return;
    let cancelled = false;
    void createDirectChannel(embeddedPartner).then(created => {
      // Remember a provisioned channel even if the user has already gone back.
      // The selection alone decides which channel supplies the visible chat.
      if (!workspaceMountedRef.current || continuationOrg.current !== activeOrgId) return;
      setBundle(prev => {
        if (!prev || prev.activeOrgId !== activeOrgId || findCanonicalDirectChannel(prev.channels, embeddedPartner.id)) return prev;
        return { ...prev, channels: [...prev.channels, created] };
      });
    }).catch(failure => {
      if (!cancelled) setToolChannelError(errorText(failure));
    });
    return () => { cancelled = true; };
  }, [activeOrgId, embeddedPartner, embeddedChannel, createDirectChannel, toolChannelError]);

  const [partnerPanel, setPartnerPanel] = useState<WorkbenchSource | null>(null);
  const partnerSurface = toolChatId
    ? (section === "browser" ? browserMainSurface : toolSurface)
    : section === "chat" && !partnerConfigMode && docSidebarOpen ? partnerPanel : null;
  const chatContext = useWorkbenchContext(
    currentChannel && !isExternalChannel(currentChannel) ? partnerSurface : null,
    activeOrgId, currentChannel ? "channel:" + currentChannel.id : undefined,
  );

  const sendPayload = useCallback(async (
    payload: AgentDraft, targetChannelId: string, prepare?: (text: string) => Promise<string>,
  ) => {
    const text = payload.text.trim();
    if (!text && payload.attachments.length === 0) return false;
    setSending(true);
    setError("");
    const knownAgents = bundle?.agents ?? [];
    const rawMentions = extractMentionTokens(text, knownAgents);
    const mentions = knownAgents.length > 0
      ? rawMentions.filter((token) => Boolean(resolveMentionToken(knownAgents, token)))
      : rawMentions;
    const runtimeOverrideForTurn =
      (singleTurnRuntimeOverride?.channelId === targetChannelId
        ? singleTurnRuntimeOverride.providerId
        : undefined)
      || chatRuntimeOverride?.runtimeProviderId
      || undefined;
    const runtimeModelForTurn = chatRuntimeOverride?.runtimeModel?.trim() || undefined;
    const reasoningEffortForTurn = chatRuntimeOverride?.reasoningEffort || undefined;
    try {
      const [attachments, message] = await Promise.all([
        encodeDraftAttachments(payload.attachments),
        prepare ? prepare(text) : text,
      ]);
      await invoke("agent_send", {
        request: {
          requestId: payload.requestId || crypto.randomUUID(),
          text: message,
          attachments,
          channelId: targetChannelId,
          mentions,
          ...(runtimeOverrideForTurn ? { runtimeProviderId: runtimeOverrideForTurn } : {}),
          ...(runtimeModelForTurn ? { runtimeModel: runtimeModelForTurn } : {}),
          ...(reasoningEffortForTurn ? { reasoningEffort: reasoningEffortForTurn } : {}),
        },
      });
      if (singleTurnRuntimeOverride?.channelId === targetChannelId) {
        setSingleTurnRuntimeOverride(null);
      }
      if (continuationOrg.current === activeOrgId && continuationChannel.current === targetChannelId) {
        chatScroll.scrollToBottom("instant");
        await loadBundle(targetChannelId);
      }
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setSending(false);
    }
  }, [
    bundle?.agents,
    activeOrgId,
    chatScroll.scrollToBottom,
    loadBundle,
    primaryAgent?.id,
    singleTurnRuntimeOverride,
    chatRuntimeOverride,
  ]);

  // Process incoming handoff target from ContextPanel / Quick Dispatch Bar
  useEffect(() => {
    let mounted = true;
    type DeepLinkCmd = { action: "task" | "run" | "open" | "auth" | "template" | "join-space" | "space-template"; rawUrl: string; params: Record<string, string> };
    const handleDeepLink = async (cmd: DeepLinkCmd) => {
      if (!mounted || !cmd) return;
      const p = cmd.params ?? {};
      if (cmd.action === "auth") {
        const provider = p.provider === "google" ? "google" : "github";
        const grantCode = (p.code || "").trim();
        if (grantCode) {
          try {
            const exchange = (human?: HumanAnswer) => workspaceRpc<OAuthResult>("cloud_auth_oauth_complete", {
              provider,
              grantCode,
              ...(p.state ? { state: p.state } : {}),
              ...(human ? { human } : {}),
            });
            const result = await exchange();
            if (!mounted) return;
            const signIn = accountAuthRef.current;
            const finish = (status: CloudStatusSnapshotView) => {
              setCloudStatus(status);
              // Preserve the pending onboarding form or partner selection across OAuth.
              if (signIn.open && signIn.onSuccess) signIn.onSuccess(status);
              else if (!firstUseActive.current) {
                setSettingsPage("account");
                setSection("settings");
              }
              showDotWhisper(trNow("Keyline 官方云 OAuth 登录成功", "Signed in to Keyline Cloud via OAuth"));
            };
            if ("challenge" in result) {
              setAccountAuthModal({
                ...signIn, open: true,
                oauthVerification: { challenge: result.challenge, exchange, onComplete: finish },
              });
              return;
            }
            setAccountAuthModal({ open: false });
            finish(result);
          } catch (failure) {
            if (mounted) setError(errorText(failure));
          }
        }
        return;
      }
      if (cmd.action === "template") {
        const slug = (p.slug || "").trim();
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("marketplace");
        if (slug) {
          setMarketplaceInspectTarget({ slug });
        }
        return;
      }
      if (cmd.action === "join-space") {
        const code = (p.code || "").trim();
        setJoinSpaceModal({ open: true, ...(code ? { initialCode: code } : {}) });
        return;
      }
      if (cmd.action === "space-template") {
        const slug = (p.slug || "").trim();
        const spaceId = (p.spaceId || "").trim();
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("marketplace");
        if (slug && spaceId) {
          setMarketplaceInspectTarget({ slug, spaceId });
        }
        return;
      }
      if (cmd.action === "open") {
        if (p.taskId) {
          await focusMatterByIdRef.current(p.taskId);
          return;
        }
        if (p.settingsPage) {
          setSettingsPage(p.settingsPage as SettingsPageId);
          setSection("settings");
          return;
        }
        if (p.section) {
          const targetSec = normalizeSection(p.section);
          if (targetSec === "settings") setSettingsPage("general");
          setSection(targetSec);
          if (targetSec === "marketplace" && p.slug?.trim()) {
            setMarketplaceInspectTarget({ slug: p.slug.trim() });
          }
        }
        return;
      }
      if (cmd.action === "task") {
        const text = (p.text || "").trim();
        if (!text) return;
        try {
          const created = await workspaceRpc<MatterSummary>("matter_create", {
            ...(activeOrgId ? { orgId: activeOrgId } : {}),
            ...(p.project ? { projectId: p.project } : {}),
            ...(p.agent ? { ownerAgentId: p.agent } : {}),
            requestId: crypto.randomUUID(),
            title: (p.title || text.split(/\r?\n/)[0] || trNow("外部派发任务", "External Task")).slice(0, 80),
            autoTitle: !p.title?.trim(),
            text,
          });
          if (created?.task?.id) {
            await focusCreatedMatterRef.current(created);
          } else {
            await loadBundle();
            setSection("tasks");
          }
        } catch (failure) {
          setError(errorText(failure));
        }
        return;
      }
      if (cmd.action === "run") {
        const extraParams: Record<string, string> = {};
        for (const [k, v] of Object.entries(p)) {
          if (k.startsWith("param_")) extraParams[k.slice(6)] = v;
        }
        try {
          const res = await workspaceRpc<{ status: string; taskId?: string }>("automation_webhook_trigger", {
            ...(activeOrgId ? { orgId: activeOrgId } : {}),
            ...(p.project ? { projectId: p.project } : {}),
            ...(p.playbook ? { playbookSlug: p.playbook } : {}),
            ...(p.tool ? { toolSlug: p.tool } : {}),
            ...(p.text ? { text: p.text } : {}),
            params: extraParams,
          });
          if (res?.taskId) {
            await focusMatterByIdRef.current(res.taskId);
          } else {
            await loadBundle();
            if (p.tool) setSection("tools");
          }
        } catch (failure) {
          setError(errorText(failure));
        }
      }
    };

    let draining = false;
    let notified = false;
    const drainDeepLinks = async () => {
      notified = true;
      if (draining || !mounted) return;
      draining = true;
      try {
        while (mounted) {
          notified = false;
          const next = await invoke<DeepLinkCmd | null>("take_pending_deep_link");
          if (next) await handleDeepLink(next);
          else if (!notified) break;
        }
      } finally {
        draining = false;
      }
    };
    const wake = () => { void drainDeepLinks().catch(() => {}); };
    const sub = listen("keyline-deep-link", wake);
    // Subscribe first to close the gap between cold start and an activation.
    void sub.then(wake, wake);
    return () => {
      mounted = false;
      void sub.then((fn) => fn()).catch(() => {});
    };
  }, [activeOrgId, loadBundle]);

  // Process incoming handoff target from ContextPanel / Quick Dispatch Bar
  useEffect(() => {
    if (!pendingTarget || !bundle) return;
    const { target, merge } = pendingTarget;
    setPendingTarget(null);
    void (async () => {
      if (target.historySource) {
        const source = target.historySource;
        const task = await invoke<import("../../packages/agent/work-history-types").WorkDetail>("agent_workspace_rpc", {
          method: "work_history_get", args: {orgId:target.returnOrgId,taskId:source.taskId},
        });
        if (target.toolHandoffId && recentToolHandoffs.current.at(-1) !== target.toolHandoffId) return;
        const files = [...task.materials,...task.outputs,...task.snapshots.flatMap(s=>s.materials)];
        if (!target.returnOrgId || target.returnOrgId !== continuationOrg.current ||
            task.updatedAt !== source.updatedAt || task.id !== source.taskId ||
            (target.taskId && target.taskId !== task.id) ||
            target.attachments?.some(a=>a.artifactId && !files.some(m=>m.id===a.artifactId && !m.missing))) {
          throw new Error(tr("原任务或工作区已变化，请重新选择。","Task or workspace changed. Select again."));
        }
      }
      if (target.installContinuation) {
        const request = target.installContinuation;
        const contextHandoffId = request.origin === "context" ? target.toolHandoffId : undefined;
        try {
          const source = await includeReturnTask(request, bundle, readReturnTask);
          // A slower lookup must not replace a newer handoff.
          if (target.toolHandoffId && recentToolHandoffs.current.at(-1) !== target.toolHandoffId) {
            if (contextHandoffId) void invoke("finish_context_installation", { handoffId: contextHandoffId, resume: false }).catch(() => {});
            return;
          }
          checkInstallRequest(request, source);
          if (request.returnOrgId !== continuationOrg.current) {
            throw new Error(tr("请切回原工作区后重试。", "Switch back to the original workspace to retry."));
          }
        } catch (failure) {
          if (contextHandoffId) {
            void invoke("finish_context_installation", {
              handoffId: contextHandoffId, resume: request.returnOrgId === continuationOrg.current,
            }).catch(() => {});
          }
          throw failure;
        }
        const { slug, spaceId, expectedTemplateId, archiveBase64, filename } = request;
        // Keep the current conversation, task and unsent draft mounted underneath.
        setMarketplaceInspectTarget({ slug, spaceId, expectedTemplateId, archiveBase64, filename,
          continuation: request, contextHandoffId });
        return;
      }
      if (target.internalUrl) {
        openExternalLinkImplRef.current(target.internalUrl);
        return;
      }
      if (target.section === "browser" || target.browserTabId) {
        if (target.approvalId) setFocusedApprovalId(target.approvalId);
        openEmbeddedBrowserRef.current({
          tabId: target.browserTabId,
          taskId: target.taskId,
          channelId: target.channelId,
          agentId: target.agentId,
        });
        return;
      }
      if (target.toolId) {
        setActiveMicroToolId(target.toolId);
        return;
      }
      const incomingAttachments = incomingDraftAttachments(target.attachments);
      const draftText = target.draftText ?? "";
      if (target.toolSchedule) {
        prepareToolSchedule(target);
        return;
      }
      if (target.toolReturn) {
        const source = target.taskId && target.returnOrgId
          ? await includeReturnTask({ returnScope: "task:" + target.taskId, returnOrgId: target.returnOrgId }, bundle, readReturnTask)
          : bundle;
        if (!validToolReturn(target, source) || continuationOrg.current !== source.activeOrgId) {
          setError(tr("找不到原任务或对话。请切回原工作区后从工具重试。", "Return to the original workspace and try again from the tool."));
          return;
        }
        const key = target.taskId ? matterDraftKey(target.taskId) : partnerDraftKey(target.channelId!);
        if (composerDraftCache.get(key).attachments.length + incomingAttachments.length > 6) {
          setError(tr("原草稿最多保留 6 个附件。请移除部分附件后重试。", "The original draft supports six attachments. Remove some and try again."));
          return;
        }
        if (target.historySource && composerDraftCache.hasNonEmpty(key) && !merge) {
          setPendingToolMerge(target);
          return;
        }
        const append = (draft: AgentDraft) => addAgentDraftInput(draft, draftText, incomingAttachments);
        if (target.taskId) {
          composerDraftCache.update(key, append, { immediate: true });
          if (sectionRef.current !== "tools" || toolTaskDetailRef.current?.matter.task.id !== target.taskId) {
            await focusMatterByIdRef.current(target.taskId);
          }
        } else {
          updateChatDraftForChannel(target.channelId, append);
          if (toolChatIdRef.current !== target.channelId) {
            setPartnerConfigMode(null);
            setChannelId(target.channelId!);
            setSection("chat");
          }
          requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
        }
        showDotWhisper(target.historySource ? tr("已带入任务草稿，确认后发送","Added to the task draft. Review before sending.") :
          tr("工具结果已加入草稿，确认后发送", "Result added to draft. Review before sending."));
        return;
      }
      if (target.toolNewTask) {
        if (target.returnOrgId && target.returnOrgId !== bundle.activeOrgId) {
          setError(tr("请切回原工作区后从工具重试。", "Switch back to the original workspace and retry from the tool."));
          return;
        }
        const key = newTaskDraftKey("task");
        if (composerDraftCache.get(key).attachments.length + incomingAttachments.length > 6) {
          setError(tr("新任务草稿已有附件，请减少选中的文件后重试。", "The task draft already has attachments. Select fewer files and retry."));
          return;
        }
        const resume = composerDraftCache.hasNonEmpty(key);
        if (resume && !merge) {
          setPendingToolMerge(target);
          return;
        }
        if (!resume) composerDraftCache.clearNewTaskMeta();
        composerDraftCache.update(key, draft => addAgentDraftInput(draft, draftText, incomingAttachments), { immediate: true });
        openNewTaskModal(target.agentId, undefined, target.toolNewTask.projectId, { toolView: toolViewRef.current });
        return;
      }
      if (target.taskId) {
        await focusMatterByIdRef.current(target.taskId);
        if (target.sideChatChannelId) {
          setMatterSideChatReveal({
            matterId: target.taskId,
            channelId: target.sideChatChannelId,
            ...(target.approvalId ? { approvalId: target.approvalId } : {}),
            nonce: ++sideChatRevealNonceRef.current,
          });
        }
        if (target.approvalId) setFocusedApprovalId(target.approvalId);
        return;
      }
      if (target.channelId && isSideChatChannelId(target.channelId)) {
        const scParent = sideChatChannelsById.get(target.channelId)?.parentTaskId
          ?? (target.approvalId
            ? resolveApprovalSideChatParentTaskId(
                pendingApprovals.find((a) => a.id === target.approvalId),
                sideChatChannelsById,
              )
            : undefined)
          ?? resolveApprovalSideChatParentTaskId(
            pendingApprovals.find((a) => a.channelId === target.channelId),
            sideChatChannelsById,
          );
        if (scParent) {
          await focusMatterByIdRef.current(scParent);
          setMatterSideChatReveal({
            matterId: scParent,
            channelId: target.channelId,
            ...(target.approvalId ? { approvalId: target.approvalId } : {}),
            nonce: ++sideChatRevealNonceRef.current,
          });
          if (target.approvalId) setFocusedApprovalId(target.approvalId);
          return;
        }
      }
      if (target.section === "inbox" && target.approvalId) {
        const matchedAp = pendingApprovals.find((a) => a.id === target.approvalId);
        const scParent = resolveApprovalSideChatParentTaskId(matchedAp, sideChatChannelsById);
        if (scParent && matchedAp?.channelId) {
          await focusMatterByIdRef.current(scParent);
          setMatterSideChatReveal({
            matterId: scParent,
            channelId: matchedAp.channelId,
            approvalId: matchedAp.id,
            nonce: ++sideChatRevealNonceRef.current,
          });
          setFocusedApprovalId(matchedAp.id);
          return;
        }
      }
      if (target.settingsPage) {
        setSettingsPage(target.settingsPage);
        setSection("settings");
        if (target.openRuntimeInstallModal) {
          runtimeInstallManager.openModal();
        }
        return;
      }
      if (target.section) {
        const nextSection = normalizeSection(target.section);
        if (target.section === "inbox") {
          setXrayMatterId(null);
          setSelectedTaskId(null);
          setTasksRailRevealSeq((n) => n + 1);
        } else if (nextSection === "tasks") {
          setTasksRailRevealSeq((n) => n + 1);
        } else if (nextSection === "automations") {
          setXrayMatterId(null);
          setAutomationsRailRevealSeq((n) => n + 1);
        } else if (nextSection === "chat" && !target.channelId && !target.agentId) {
          setPartnerConfigMode(null);
          if (!hasExternalChannelsRef.current) {
            setSection("tasks");
            return;
          }
        }
        setSection(nextSection);
        if (nextSection === "settings") { setSettingsPage("general"); return; }
      }
      let resolvedChannelId = target.channelId;
      if (!resolvedChannelId && target.agentId) {
        const ag = bundle.agents.find((a) => a.id === target.agentId);
        if (ag && !target.approvalId && !draftText.trim() && incomingAttachments.length === 0 && !target.replyTo) {
          openPartnerConfig(ag.id, { initialSection: "general" });
          return;
        }
        if (ag) resolvedChannelId = await ensureDirectChannel(ag);
      }
      if (resolvedChannelId) {
        setPartnerConfigMode(null);
        if (!bundle.channels.some((c) => c.id === resolvedChannelId)) {
          await loadBundle(resolvedChannelId);
        }
        setChannelId(resolvedChannelId);
      } else if (target.replyTo) {
        setPartnerConfigMode(null);
      }
      if (target.approvalId) {
        setFocusedApprovalId(target.approvalId);
      }

      const effectiveTargetChannelId = resolvedChannelId ?? currentChannel?.id ?? channelId;
      if (target.sendImmediately && (draftText.trim() || incomingAttachments.length > 0)) {
        setSection("chat");
        await sendPayload(
          {
            requestId: crypto.randomUUID(),
            text: draftText,
            attachments: incomingAttachments,
            ...(target.replyTo ? { replyTo: target.replyTo } : {}),
          },
          effectiveTargetChannelId,
        );
      } else if (draftText.trim() || incomingAttachments.length > 0 || target.replyTo) {
        setSection("chat");
        updateChatDraftForChannel(effectiveTargetChannelId, (prev) => ({
          ...prev,
          requestId: prev.requestId || crypto.randomUUID(),
          text: draftText.trim()
            ? (prev.text.trim() ? `${prev.text.trimEnd()}\n\n${draftText}` : draftText)
            : prev.text,
          attachments: [...prev.attachments, ...incomingAttachments],
          ...(target.replyTo ? { replyTo: target.replyTo } : {}),
        }));
        requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
      }
    })().catch(failure => setError(errorText(failure)));
  }, [pendingTarget, bundle, channelId, currentChannel?.id, ensureDirectChannel, openPartnerConfig, sendPayload, setChannelId, setSection, updateChatDraftForChannel]);

  useEffect(() => {
    if (!bundle || autoDiscoveredRef.current) return;
    autoDiscoveredRef.current = true;
    // The welcome screen discovers local CLIs itself. Never run a browser probe on a remote desktop.
    if (needsFirstOrg || needsFirstAgent || document.documentElement.dataset.webShell === "true") return;
    void workspaceRpc("runtime_discover").then(() => loadBundle()).catch(() => {});
  }, [bundle, needsFirstOrg, needsFirstAgent, loadBundle]);

  useLayoutEffect(() => {
    if ((section === "chat" && extInputMode === "local_followup") || toolChatId) {
      composerRef.current?.focus({ preventScroll: true });
    }
  }, [section, channelId, toolChatId, extInputMode]);

  const catalogSkills = useComposerSkillCatalog((section === "chat" || !!toolChatId) && partnerConfigMode === null,
    primaryAgent?.id ?? secretaryAgent?.id, currentChannel?.id ?? DEFAULT_CHANNEL);
  const workspaceFileSearchCacheRef = useRef<Map<string, { at: number; entries: WorkspaceFileEntry[] }>>(
    new Map(),
  );

  useLayoutEffect(() => {
    if (modal === "task" && !taskModalClosing) {
      requestAnimationFrame(() => {
        const el = taskComposerRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    }
  }, [modal, taskModalClosing]);

  useEffect(() => () => {
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
  }, []);



  const taskSlashCommands = useMemo(
    () => BUILTIN_SLASH_COMMANDS.filter((cmd) => cmd.id === "plan"),
    [],
  );

  const availableComposerSkills = useMemo(() => composerSkills(catalogSkills, primaryAgent?.skillIds),
    [catalogSkills, primaryAgent?.skillIds, locale]);

  const searchAgentWorkspaceFiles = useCallback(
    async (agentId: string | undefined, query: string): Promise<WorkspaceFileEntry[]> => {
      if (!agentId) return [];
      const key = `${agentId}::${query.trim().toLowerCase()}`;
      const cached = workspaceFileSearchCacheRef.current.get(key);
      const now = Date.now();
      if (cached && now - cached.at < 4_000) {
        return cached.entries;
      }
      const res = await workspaceRpc<WorkspaceFileSearchResult>("workspace_files_search", {
        scope: "agent",
        agentId,
        query,
        limit: 20,
      });
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      if (workspaceFileSearchCacheRef.current.size > 60) {
        workspaceFileSearchCacheRef.current.clear();
      }
      workspaceFileSearchCacheRef.current.set(key, { at: now, entries });
      return entries;
    },
    [],
  );

  const handleSearchWorkspaceFiles = useCallback(
    (query: string) => searchAgentWorkspaceFiles(primaryAgent?.id, query),
    [searchAgentWorkspaceFiles, primaryAgent?.id],
  );

  const taskTargetAgent = useMemo(
    () => primaryAgent ?? secretaryAgent,
    [primaryAgent, secretaryAgent],
  );

  const taskCatalog = useComposerSkillCatalog(modal === "task", taskTargetAgent?.id,
    currentChannel?.id ?? DEFAULT_CHANNEL,
    taskTargetAgent?.executionSafetyMode === "readonly" ? "readonly" : (newTaskSafetyOverride ?? "auto_approve"),
    taskProjectId && taskProjectId !== "auto" ? taskProjectId : undefined);
  const taskComposerSkills = useMemo(() => composerSkills(taskCatalog, taskTargetAgent?.skillIds),
    [taskCatalog, taskTargetAgent?.skillIds, locale]);

  const handleSearchTaskWorkspaceFiles = useCallback(
    (query: string) => searchAgentWorkspaceFiles(taskTargetAgent?.id, query),
    [searchAgentWorkspaceFiles, taskTargetAgent?.id],
  );

  const executeSlashAction = async (command: ComposerSlashCommand, remainingText = "") => {
    const body = remainingText.trim();
    switch (command.id) {
      case "new":
        if (canRestart) {
          await handleRestartChannel();
        } else {
          showDotWhisper(tr("当前对话已经是全新上下文啦", "This conversation already has a fresh context"));
        }
        return;
      case "task":
        openNewTaskModal(primaryAgent?.id, body, undefined, { toolView });
        return;
      case "schedule":
        openNewScheduleModal(primaryAgent?.id, body);
        return;
      case "files":
        if (toolChatId) {
          setChannelId(toolChatId);
          setSection("chat");
        }
        setWorkspaceSidebarTab("files");
        setDocSidebarVisible(true);
        return;
      case "config":
        if (primaryAgent) {
          openPartnerConfig(primaryAgent.id, { initialSection: "general" });
        }
        return;
      default:
        return;
    }
  };

  const agentPlaybooks = useMemo(
    () => (bundle?.quickActions ?? []).filter((qa) => qa.kind === "agent_prompt" && Boolean(qa.promptTemplate?.trim())),
    [bundle?.quickActions],
  );

  const runRenderedPlaybook = async (
    renderedText: string,
    mode: QuickActionRunMode,
    playbook: QuickAction,
    reuseOrgId?: string,
  ) => {
    const cleanText = renderedText.trim();
    if (!cleanText) return;
    const pbProject = playbook.projectId ? projects.find((p) => p.id === playbook.projectId) : undefined;
    const targetAgent = primaryAgent ?? secretaryAgent ?? activeAgents[0];
    let targetChannelId = currentChannel?.id;
    if (reuseOrgId) {
      const latest = bundle?.quickActions?.find(item => item.id === playbook.id);
      if (reuseOrgId !== activeOrgId || !latest || latest.updatedAt !== playbook.updatedAt ||
        !targetAgent || targetAgent.archived || targetAgent.orgId !== reuseOrgId ||
        (playbook.projectId && (!pbProject || pbProject.archived || pbProject.orgId !== reuseOrgId))) {
        setError(tr("指令或目标已变化，请重新打开。", "Shortcut or destination changed. Reopen the shortcut."));
        return;
      }
      try {
        targetChannelId = await ensureDirectChannel(targetAgent);
      } catch (failure) {
        setError(errorText(failure));
        return;
      }
    }
    if (mode === "task") {
      try {
        const created = await workspaceRpc<MatterSummary>("matter_create", {
          ...(activeOrgId ? { orgId: activeOrgId } : {}),
          ...(pbProject ? { projectId: pbProject.id } : {}),
          requestId: crypto.randomUUID(),
          title: playbook.title.slice(0, 60),
          text: cleanText,
          ...(targetChannelId ? { channelId: targetChannelId } : {}),
          ...(targetAgent?.id ? { ownerAgentId: targetAgent.id } : {}),
        });
        await focusCreatedMatterRef.current(created);
      } catch (failure) {
        setError(errorText(failure));
      }
      return;
    }

    setSection("chat");
    setPartnerConfigMode(null);
    if (!reuseOrgId && targetAgent && targetAgent.id !== primaryAgent?.id) {
      try {
        const chId = await ensureDirectChannel(targetAgent);
        if (chId) targetChannelId = chId;
      } catch (failure) {
        setError(errorText(failure));
        return;
      }
    }
    if (!targetChannelId) return;
    await sendPayload({ ...emptyAgentDraft(), text: cleanText }, targetChannelId);
  };

  const triggerPlaybook = (playbook: QuickAction, trailingBody = "") => {
    const template = playbook.promptTemplate ?? "";
    const vars = extractPlaybookVariables(template);
    const trimmed = trailingBody.trim();
    if (vars.length > 1 || (vars.length === 1 && !trimmed)) {
      setPendingPlaybookRun({ playbook, trailingBody: trimmed });
      return;
    }
    const rendered = applyPlaybookVariables(template, {}, trimmed);
    void runRenderedPlaybook(rendered, playbook.defaultMode === "task" ? "task" : "chat", playbook);
  };

  const openSavePlaybookEditor = (title: string, promptTemplate: string, agentId?: string, defaultMode: QuickActionRunMode = "chat") => {
    setPlaybookEditorDraft({
      title: title.trim().slice(0, 40),
      promptTemplate: promptTemplate.trim(),
      agentId,
      defaultMode,
    });
  };

  const handleDistillMatterPlaybook = async (taskId: string, fallbackTitle: string, fallbackPrompt: string, fallbackAgentId?: string) => {
    try {
      const res = await workspaceRpc<{
        target: "playbook";
        draft: {
          title: string;
          slashSlug: string;
          description: string;
          promptTemplate: string;
          defaultMode: QuickActionRunMode;
          agentId?: string;
        };
      }>("matter_distill_draft", { taskId, target: "playbook" });
      setPlaybookEditorDraft({
        title: res.draft.title,
        slashSlug: res.draft.slashSlug,
        description: res.draft.description,
        promptTemplate: res.draft.promptTemplate,
        defaultMode: res.draft.defaultMode,
        agentId: res.draft.agentId ?? fallbackAgentId,
      });
    } catch {
      openSavePlaybookEditor(fallbackTitle, fallbackPrompt, fallbackAgentId, "task");
    }
  };

  const [toolPreview, setToolPreview] = useState<{ orgId: string; id: string; title: string; brief: string }>();

  const handleComposerSubmit = async (submission: AgentDraft) => {
    if (sending || !currentChannel) return;
    updateWorkspaceExploreState((prev) => markWorkspaceExploreStepDone(prev, "partner_chat"));
    const targetChannelId = currentChannel.id;

    let activeCommand = submission.command ?? null;
    let activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    // Support direct keyboard typing of `/command [body]`, `/<playbook-slug> [body]`, or `/<skill-id> [body]`
    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, availableComposerSkills, BUILTIN_SLASH_COMMANDS);
      if (!parsed) {
        const pbMatch = bodyText.trim().match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/u);
        if (pbMatch?.[1]) {
          const token = pbMatch[1].trim().toLowerCase();
          const matchedPb = agentPlaybooks.find(
            (pb) => pb.slashSlug?.trim().toLowerCase() === token || pb.title.trim().toLowerCase() === token,
          );
          if (matchedPb) {
            clearChatDraftIfMatches(targetChannelId, submission);
            triggerPlaybook(matchedPb, (pbMatch[2] ?? "").trim());
            return;
          }
        }
      }
      if (parsed?.kind === "builtin") {
        if (parsed.command.kind === "action") {
          clearChatDraftIfMatches(targetChannelId, submission);
          await executeSlashAction(parsed.command, parsed.body);
          return;
        }
        if (!parsed.body && !parsed.command.allowEmptyBody && submission.attachments.length === 0 && !(submission.quotes?.length)) {
          updateDraft((current) => ({
            ...current,
            text: "",
            command: {
              id: parsed.command.id,
              label: parsed.command.label,
              title: parsed.command.title,
              placeholderHint: parsed.command.placeholderHint,
              allowEmptyBody: parsed.command.allowEmptyBody,
            },
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        activeCommand = {
          id: parsed.command.id,
          label: parsed.command.label,
          title: parsed.command.title,
          placeholderHint: parsed.command.placeholderHint,
          allowEmptyBody: parsed.command.allowEmptyBody,
        };
        bodyText = parsed.body;
      } else if (parsed?.kind === "skill") {
        const already = activeSkills.some((s) => s.id === parsed.skill.id);
        if (!already) {
          activeSkills.push({
            id: parsed.skill.id,
            name: parsed.skill.name,
            description: parsed.skill.description,
          });
        }
        if (!parsed.body && submission.attachments.length === 0 && !(submission.quotes?.length)) {
          updateDraft((current) => ({
            ...current,
            text: "",
            skills: activeSkills,
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        bodyText = parsed.body;
      }
    }

    const composedText = composeComposerPrompt({
      text: prependDraftQuotesToText(bodyText, submission.quotes),
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
      browserSources: submission.attachments.map((item) => item.browserSource),
    });
    if (!composedText && submission.attachments.length === 0) return;

    const ok = await sendPayload({ ...submission, text: composedText }, targetChannelId, chatContext.prepare);
    if (ok) {
      chatContext.reset();
      clearChatDraftIfMatches(targetChannelId, submission);
    }
  };

  const handleStop = async (runId: string) => {
    setStopping(true);
    try {
      await invoke("agent_stop", { runId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setStopping(false);
    }
  };

  const handleRestartChannel = async () => {
    if (!currentChannel || restarting) return;
    setRestarting(true);
    try {
      await invoke("agent_restart", { channelId: currentChannel.id });
      await loadBundle(currentChannel.id);
      composerRef.current?.focus({ preventScroll: true });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setRestarting(false);
    }
  };

  useEffect(() => {
    setChatMenuOpen(false);
    setExternalSpacePopoverOpen(false);
  }, [currentChannel?.id, section]);

  useEffect(() => {
    if (!chatMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && chatMenuRef.current?.contains(target)) return;
      setChatMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setChatMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [chatMenuOpen]);

  const handleDiscoverCli = useCallback(async () => {
    setProbing(true);
    try {
      await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setProbing(false);
    }
  }, [loadBundle]);

  const loadingLogsRef = useRef<Set<string>>(new Set());
  const loadRunLogs = useCallback(async (runId: string, taskId?: string | null) => {
    if (loadingLogsRef.current.has(runId)) return;
    loadingLogsRef.current.add(runId);
    try {
      const entries = await matterRpcForTask<CliLogEntry[]>(
        taskId ?? activeMatterIdRef.current,
        "run_logs",
        { runId, limit: 250 },
      );
      setLogsByRun((prev) => ({ ...prev, [runId]: entries }));
    } catch {
      setLogsByRun((prev) => (prev[runId] ? prev : { ...prev, [runId]: [] }));
    } finally {
      loadingLogsRef.current.delete(runId);
    }
  }, [matterRpcForTask]);

  const applyMatterHead = useCallback((rootTaskId: string, xray: MatterXray) => {
    setXrayByMatter((prev) => {
      const existing = prev[xray.matter.task.id] ?? prev[rootTaskId];
      const next = existing && expandedMatterThreads.current.has(xray.matter.task.id)
        ? mergeMatterThreadRefresh(existing, xray) : xray;
      const shared = existing ? reconcileValue(existing, next) : next;
      if (prev[xray.matter.task.id] === shared && prev[rootTaskId] === shared) return prev;
      return { ...prev, [xray.matter.task.id]: shared, [rootTaskId]: shared };
    });
  }, []);

  const loadMatterXray = useCallback(async (
    rootTaskId: string,
    options?: { silent?: boolean },
  ): Promise<MatterXray | null> => {
    const silent = options?.silent === true;
    const existingInFlight = xrayInFlightRef.current.get(rootTaskId);
    if (existingInFlight) {
      const prevQueued = xrayQueuedRefreshRef.current.get(rootTaskId);
      xrayQueuedRefreshRef.current.set(rootTaskId, {
        silent: prevQueued ? (prevQueued.silent && silent) : silent,
      });
      return existingInFlight;
    }

    let requestPromise: Promise<MatterXray | null> | null = null;
    requestPromise = (async (): Promise<MatterXray | null> => {
      try {
        const remoteTarget = resolveTaskRemoteTarget(rootTaskId);
        if (remoteTarget && !remoteTarget.online) {
          return null;
        }
        const xray = await matterRpcForTask<MatterXray>(rootTaskId, "matter_xray", {
          taskId: rootTaskId,
          threadPage: {},
        });
        if (!workspaceMountedRef.current || xrayInFlightRef.current.get(rootTaskId) !== requestPromise) return null;
        xraySilentFailCountRef.current.delete(rootTaskId);
        xraySilentFailCountRef.current.delete(xray.matter.task.id);
        const existingTimer = xrayRetryTimerRef.current.get(rootTaskId);
        if (existingTimer !== undefined) {
          window.clearTimeout(existingTimer);
          xrayRetryTimerRef.current.delete(rootTaskId);
        }
        applyMatterHead(rootTaskId, xray);
        if (!silent) {
          setError("");
        }
        return xray;
      } catch (failure) {
        if (workspaceMountedRef.current && xrayInFlightRef.current.get(rootTaskId) === requestPromise) {
          setFailedXrayIds((prev) => prev.has(rootTaskId) ? prev : new Set(prev).add(rootTaskId));
          if (silent) {
            const failCount = (xraySilentFailCountRef.current.get(rootTaskId) ?? 0) + 1;
            xraySilentFailCountRef.current.set(rootTaskId, failCount);
            console.warn("[workspace] silent matter_xray refresh failed:", failure);
            if (failCount < 3) {
              if (!xrayRetryTimerRef.current.has(rootTaskId)) {
                const timer = window.setTimeout(() => {
                  xrayRetryTimerRef.current.delete(rootTaskId);
                  if (!workspaceMountedRef.current) return;
                  void loadMatterXray(rootTaskId, { silent: true });
                }, 2_500);
                xrayRetryTimerRef.current.set(rootTaskId, timer);
              }
            } else {
              setError(errorText(failure));
            }
          } else {
            setError(errorText(failure));
          }
        }
        return null;
      } finally {
        if (xrayInFlightRef.current.get(rootTaskId) === requestPromise) {
          xrayInFlightRef.current.delete(rootTaskId);
          const queued = xrayQueuedRefreshRef.current.get(rootTaskId);
          xrayQueuedRefreshRef.current.delete(rootTaskId);
          if (queued && workspaceMountedRef.current) {
            void loadMatterXray(rootTaskId, { silent: queued.silent });
          }
        }
      }
    })();

    xrayInFlightRef.current.set(rootTaskId, requestPromise);
    return requestPromise;
  }, [applyMatterHead, matterRpcForTask, resolveTaskRemoteTarget]);

  const applyMatterUpdate = useCallback((rootTaskId: string, xray: MatterXray) => {
    // A pre-send poll may finish after the acknowledgment. Do not let it
    // overwrite the new turn, or an older peer replace paged history.
    xrayInFlightRef.current.delete(rootTaskId);
    xrayQueuedRefreshRef.current.delete(rootTaskId);
    if (xray.threadPage) applyMatterHead(rootTaskId, xray);
    else void loadMatterXray(rootTaskId, { silent: true });
  }, [applyMatterHead, loadMatterXray]);

  const earlierMatterRequests = useRef(new Map<string, Promise<MatterXray>>());
  const loadEarlierMatter = useCallback(async (current: MatterXray, beforeCommit?: () => void) => {
    const taskId = current.matter.task.id;
    const cursor = current.threadPage?.nextCursor;
    if (!cursor) return;
    const key = JSON.stringify([taskId, cursor]);
    const pending = earlierMatterRequests.current;
    let request = pending.get(key);
    if (!request) {
      request = matterRpcForTask<MatterXray>(taskId, "matter_xray", { taskId, threadPage: { before: cursor } })
        .finally(() => pending.delete(key));
      pending.set(key, request);
    }
    const older = await request;
    if (!workspaceMountedRef.current || older.matter.task.id !== taskId) return;
    if (!older.threadPage || older.threadPage.nextCursor === cursor) throw new Error("Missing earlier task page");
    beforeCommit?.();
    expandedMatterThreads.current.add(taskId);
    setXrayByMatter((prev) => {
      const latest = prev[taskId];
      if (!latest?.threadPage?.nextCursor || latest.threadPage.nextCursor === older.threadPage?.nextCursor) return prev;
      const contiguous = latest.threadPage.nextCursor === cursor ? latest : mergeMatterThreadRefresh(current, latest);
      if (contiguous.threadPage?.nextCursor !== cursor) return prev;
      const next = mergeMatterThreadPage(older, contiguous);
      return { ...prev, [taskId]: next };
    });
  }, [matterRpcForTask]);

  const focusCreatedMatter = useCallback(async (created: MatterSummary) => {
    const nextFilters = reconcileTaskFiltersForMatter(
      { projectFilter: taskProjectFilter, agentFilter: taskAgentFilter },
      created,
    );
    setBundle((prev) => (prev ? { ...prev, matters: upsertMatterSummary(prev.matters, created) } : prev));
    if (nextFilters.projectFilter !== taskProjectFilter) {
      setTaskProjectFilter(nextFilters.projectFilter);
    }
    if (nextFilters.agentFilter !== taskAgentFilter) {
      setTaskAgentFilter(nextFilters.agentFilter);
    }
    setPartnerConfigMode(null);
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    setFocusedApprovalId(null);
    setFocusedMatterFile(null);
    setSelectedExternalTaskItemId(null);
    setSelectedTaskId(created.task.id);
    setXrayMatterId(created.task.id);
    setSection("tasks");
    await Promise.all([loadBundle(), loadMatterXray(created.task.id)]);
  }, [loadBundle, loadMatterXray, setSection, taskAgentFilter, taskProjectFilter]);

  const focusMatterById = useCallback(async (taskId: string) => {
    const freshBundle = await loadBundle();
    const matched = (freshBundle?.matters ?? bundle?.matters ?? []).find((m) => m.task.id === taskId);
    if (matched) {
      const nextFilters = reconcileTaskFiltersForMatter(
        { projectFilter: taskProjectFilter, agentFilter: taskAgentFilter },
        matched,
      );
      if (nextFilters.projectFilter !== taskProjectFilter) {
        setTaskProjectFilter(nextFilters.projectFilter);
      }
      if (nextFilters.agentFilter !== taskAgentFilter) {
        setTaskAgentFilter(nextFilters.agentFilter);
      }
    } else {
      if (taskProjectFilter !== "all") setTaskProjectFilter("all");
      if (taskAgentFilter !== "all") setTaskAgentFilter("all");
    }
    setPartnerConfigMode(null);
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    setFocusedApprovalId(null);
    setFocusedMatterFile(null);
    setSelectedExternalTaskItemId(null);
    setSelectedTaskId(taskId);
    setXrayMatterId(taskId);
    setSection("tasks");
    await loadMatterXray(taskId);
  }, [bundle?.matters, loadBundle, loadMatterXray, setSection, taskAgentFilter, taskProjectFilter]);

  focusCreatedMatterRef.current = focusCreatedMatter;
  focusMatterByIdRef.current = focusMatterById;

  const selectToolMatter = (tool: ToolRegistryRecord, viewKey: string, matter: MatterSummary | null) => {
    if (!toolView || toolView.toolId !== tool.id || toolView.viewKey !== viewKey) return;
    if (matter?.task.orgId && matter.task.orgId !== activeOrgId) return;
    navigate({ type: "task", view: toolView, matterId: matter?.task.id ?? null });
  };

  const selectToolPartner = (tool: ToolRegistryRecord, viewKey: string, agent: AgentProfile) => {
    if (!toolView || toolView.toolId !== tool.id || toolView.viewKey !== viewKey) return;
    if (agent.archived || (agent.orgId && agent.orgId !== activeOrgId)) return;
    navigate({ type: "partner", view: toolView, agentId: agent.id });
  };

  const handlePartnerCreationAction = useCallback(async (action: PartnerCreationAction) => {
    try {
      const updated = await workspaceRpc<MatterSummary>("partner_creation_action", { ...action });
      setBundle(prev => {
        if (!prev || prev.activeOrgId !== updated.task.orgId) return prev;
        const prior = prev.matters?.find(m => m.task.id === action.taskId);
        if (newestPartnerTask(prior, updated) !== updated.task) return prev;
        return { ...prev, matters: upsertMatterSummary(prev.matters, updated) };
      });
      return updated;
    } finally {
      // A second window may have already confirmed the draft. Reload even on a stale revision.
      await Promise.all([
        loadBundle(undefined, undefined, { silent: true }),
        loadMatterXray(action.taskId, { silent: true }),
      ]);
    }
  }, [loadBundle, loadMatterXray]);

  const openMatterXray = useCallback((
    rootTaskId: string,
    opts?: { approvalId?: string; documentId?: string; artifactId?: string; queueIds?: string[]; sideChatChannelId?: string },
  ) => {
    const matchedMatter = matters.find((m) => m.task.id === rootTaskId);
    if (matchedMatter) {
      const nextFilters = reconcileTaskFiltersForMatter(
        { projectFilter: taskProjectFilter, agentFilter: taskAgentFilter },
        matchedMatter,
      );
      if (nextFilters.projectFilter !== taskProjectFilter) {
        setTaskProjectFilter(nextFilters.projectFilter);
      }
      if (nextFilters.agentFilter !== taskAgentFilter) {
        setTaskAgentFilter(nextFilters.agentFilter);
      }
    }
    setPartnerConfigMode(null);
    if (matchedMatter?.task.matterRole === "global_lobby") {
      setEnsuredGlobalLobbyId(rootTaskId);
      setProjectWikiActive(false);
      setProjectShortcutsActive(false);
      setProjectSkillsActive(false);
      setFocusedApprovalId(opts?.approvalId ?? null);
      setFocusedMatterFile(opts?.documentId || opts?.artifactId
        ? { matterId: rootTaskId, documentId: opts.documentId, artifactId: opts.artifactId }
        : null);
      if (opts?.sideChatChannelId) {
        setMatterSideChatReveal({
          matterId: rootTaskId,
          channelId: opts.sideChatChannelId,
          ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
          nonce: ++sideChatRevealNonceRef.current,
        });
      }
      setSection("lobby");
    } else {
      setSelectedTaskId(rootTaskId);
      setXrayMatterId(rootTaskId);
      setSelectedExternalTaskItemId(null);
      setProjectWikiActive(false);
      setProjectShortcutsActive(false);
      setProjectSkillsActive(false);
      setFocusedApprovalId(opts?.approvalId ?? null);
      setFocusedMatterFile(opts?.documentId || opts?.artifactId
        ? { matterId: rootTaskId, documentId: opts.documentId, artifactId: opts.artifactId }
        : null);
      if (opts?.sideChatChannelId) {
        setMatterSideChatReveal({
          matterId: rootTaskId,
          channelId: opts.sideChatChannelId,
          ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
          nonce: ++sideChatRevealNonceRef.current,
        });
      }
      setSection("tasks");
    }
    const remoteTarget = resolveTaskRemoteTarget(rootTaskId);
    if (remoteTarget && !remoteTarget.online) {
      showDotWhisper(tr(
        "「{name}」离线，当前为本地只读缓存摘要，打开该电脑端 Keyline 后可查看完整详情。",
        "“{name}” is offline. Showing cached summary only — open Keyline on that computer for full details.",
        { name: remoteTarget.deviceName },
      ));
      return;
    }
    void loadMatterXray(rootTaskId);
  }, [loadMatterXray, matters, resolveTaskRemoteTarget, setSection, showDotWhisper, taskAgentFilter, taskProjectFilter, tr]);

  const openChannelTarget = useCallback((target: {
    channelId?: string;
    agentId?: string;
    approvalId?: string;
    documentId?: string;
  }) => {
    if (target.channelId && isSideChatChannelId(target.channelId)) {
      const sideChatParentTaskId = sideChatChannelsById.get(target.channelId)?.parentTaskId
        ?? (target.approvalId
          ? resolveApprovalSideChatParentTaskId(
              pendingApprovals.find((a) => a.id === target.approvalId),
              sideChatChannelsById,
            )
          : undefined)
        ?? resolveApprovalSideChatParentTaskId(
          pendingApprovals.find((a) => a.channelId === target.channelId),
          sideChatChannelsById,
        );
      if (sideChatParentTaskId) {
        openMatterXray(sideChatParentTaskId, {
          sideChatChannelId: target.channelId,
          ...(target.approvalId ? { approvalId: target.approvalId } : {}),
          ...(target.documentId ? { documentId: target.documentId } : {}),
        });
        return;
      }
    }
    setPartnerConfigMode(null);
    setFocusedApprovalId(target.approvalId ?? null);
    setSection("chat");
    const openDocIfNeeded = (explicitChannelKey?: string) => {
      if (!target.documentId) return;
      const targetChannelKey = explicitChannelKey ?? partnerTabChannelKeyRef.current;
      setActiveDocId(target.documentId, targetChannelKey);
      setActiveSidebarArtifact(null, targetChannelKey);
      commitPartnerSidebarTabGroup(
        (prev) => openExtensionInSidebarTabs(prev, { extensionId: "files" }),
        targetChannelKey,
      );
      setSidebarDocOpenSeq((n) => n + 1, targetChannelKey);
      setDocSidebarVisible(true);
    };
    if (target.channelId) {
      setChannelId(target.channelId);
      openDocIfNeeded(target.channelId);
      return;
    }
    if (target.agentId) {
      const ag = agentsById.get(target.agentId);
      if (ag) {
        void ensureDirectChannel(ag).then(() => {
          openDocIfNeeded();
        });
        return;
      }
    }
    openDocIfNeeded();
  }, [agentsById, bundle?.channels, ensureDirectChannel, openMatterXray, pendingApprovals, setChannelId, setDocSidebarVisible, setSection, sideChatChannelsById]);

  const openMatterInSidebar = useCallback((rootTaskId: string) => {
    setSidebarTaskId(rootTaskId);
    setSidebarTaskOpenSeq((n) => n + 1);
    setWorkspaceSidebarTab("tasks");
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

  const openToolInPartnerSidebar = useCallback((
    toolId: string,
    opts?: Omit<ConversationSidebarToolHandoff, "toolId">,
  ) => {
    setPartnerSidebarToolId(toolId);
    const hasInitialInput = Boolean(opts?.initialInput && Object.keys(opts.initialInput).length > 0);
    const nextHandoff: ConversationSidebarToolHandoff = {
      toolId,
      ...(hasInitialInput ? { initialInput: opts?.initialInput } : {}),
      returnScope: opts?.returnScope,
      returnOrgId: opts?.returnOrgId,
      nonce: opts?.nonce ?? Date.now(),
    };
    setPartnerSidebarToolHandoff(hasInitialInput ? nextHandoff : null);
    setPartnerSidebarToolReloadSeq((n) => n + 1);
    const matchedTitle = (bundle?.tools ?? []).find((t) => t.id === toolId || t.slug === toolId)?.title;
    commitPartnerSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
      extensionId: "tools",
      tool: nextHandoff,
      title: matchedTitle,
    }));
    setDocSidebarVisible(true);
  }, [bundle?.tools, commitPartnerSidebarTabGroup, setDocSidebarVisible]);

  const handleSelectPartnerSidebarTool = useCallback((
    toolId: string,
    handoff?: Omit<ConversationSidebarToolHandoff, "toolId">,
  ) => {
    setPartnerSidebarToolId(toolId);
    const hasInitialInput = Boolean(handoff?.initialInput && Object.keys(handoff.initialInput).length > 0);
    setPartnerSidebarToolHandoff(
      hasInitialInput
        ? {
            toolId,
            ...(hasInitialInput ? { initialInput: handoff?.initialInput } : {}),
            nonce: handoff?.nonce ?? Date.now(),
          }
        : null,
    );
    if (hasInitialInput) {
      setPartnerSidebarToolReloadSeq((n) => n + 1);
    }
  }, []);

  const handleBindPartnerToolTab = useCallback((
    tabId: string,
    tool: ConversationSidebarToolHandoff,
    title?: string,
  ) => {
    setPartnerSidebarToolId(tool.toolId);
    setPartnerSidebarToolHandoff(tool);
    commitPartnerSidebarTabGroup((prev) => bindToolToSidebarTab(prev, tabId, tool, title));
  }, [commitPartnerSidebarTabGroup]);

  const openEmbeddedBrowser = useCallback((opts?: {
    tabId?: string;
    taskId?: string;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  }) => {
    const targetTabId = opts?.tabId?.trim() || undefined;
    if (targetTabId) {
      setPreferredBrowserTabId(targetTabId);
      void workspaceRpc<BrowserWorkspaceSnapshot>("browser_tab_activate", { tabId: targetTabId })
        .then((snap) => { if (snap && "tabs" in snap) setBrowserSnapshot(snap); })
        .catch(() => {})
        .finally(() => setPreferredBrowserTabId((id) => id === targetTabId ? null : id));
    }
    const target = resolveBrowserTabConversationTarget(opts ?? {}, browserSnapshot?.tabs ?? []);
    if (target?.kind === "matter") {
      setPartnerConfigMode(null);
      browserRevealNonceRef.current += 1;
      setMatterBrowserReveal({
        matterId: target.taskId,
        ...(targetTabId ? { tabId: targetTabId } : {}),
        nonce: browserRevealNonceRef.current,
      });
      openMatterXray(target.taskId);
      return;
    }
    if (target?.kind === "agent") {
      setXrayMatterId(null);
      setPartnerConfigMode(null);
      setSection("chat");
      if (target.channelId) {
        setChannelId(target.channelId);
      } else if (target.agentId) {
        const ag = agentsById.get(target.agentId);
        if (ag) void ensureDirectChannel(ag);
      }
      commitPartnerSidebarTabGroup(
        (prev) => openExtensionInSidebarTabs(prev, {
          extensionId: "browser",
          ...(targetTabId ? { browserTabId: targetTabId } : {}),
        }),
        target.channelId,
      );
      setDocSidebarVisible(true);
      return;
    }
    if (section === "browser") {
      return;
    }
    if ((section === "tasks" || section === "lobby") && (section === "lobby" ? activeLobbyMatterId : xrayMatterId)) {
      const targetMatterId = section === "lobby" ? activeLobbyMatterId! : xrayMatterId!;
      browserRevealNonceRef.current += 1;
      setMatterBrowserReveal({
        matterId: targetMatterId,
        ...(targetTabId ? { tabId: targetTabId } : {}),
        nonce: browserRevealNonceRef.current,
      });
      return;
    }
    setXrayMatterId(null);
    setPartnerConfigMode(null);
    setSection("browser");
  }, [
    activeLobbyMatterId,
    agentsById,
    browserSnapshot?.tabs,
    commitPartnerSidebarTabGroup,
    ensureDirectChannel,
    openMatterXray,
    section,
    setChannelId,
    setDocSidebarVisible,
    setSection,
    xrayMatterId,
  ]);
  openEmbeddedBrowserRef.current = openEmbeddedBrowser;

  const prevSidebarAgentIdRef = useRef<string | undefined>(primaryAgent?.id);
  useEffect(() => {
    if (prevSidebarAgentIdRef.current !== primaryAgent?.id) {
      if (prevSidebarAgentIdRef.current !== undefined) {
        setSidebarTaskId(null);
        setPartnerSidebarToolId(null);
        setPartnerSidebarToolHandoff(null);
      }
      prevSidebarAgentIdRef.current = primaryAgent?.id;
    }
  }, [primaryAgent?.id]);

  const prevSidebarChannelKeyRef = useRef<string>(partnerTabChannelKey);
  useEffect(() => {
    const prevKey = prevSidebarChannelKeyRef.current;
    if (prevKey !== partnerTabChannelKey) {
      prevSidebarChannelKeyRef.current = partnerTabChannelKey;
      setActiveDocState((prev) => (prev.channelKey === prevKey ? { docId: null, openSeq: 0 } : prev));
      setActiveArtifactState((prev) => (prev.channelKey === prevKey ? { artifact: null, openSeq: 0 } : prev));
    }
  }, [partnerTabChannelKey]);

  const activeTasksMatterId = section === "lobby"
    ? activeLobbyMatterId
    : section === "tasks"
      ? (
        (xrayMatterId && xrayMatterId !== activeLobbyMatterId ? xrayMatterId : null)
        ?? (selectedTaskId && selectedTaskId !== activeLobbyMatterId ? selectedTaskId : null)
        ?? standardMatters[0]?.task.id
        ?? null
      )
      : section === "automations"
        ? (xrayMatterId ?? null)
        : null;
  const activeTasksMatter = activeTasksMatterId
    ? (matters.find((m) => m.task.id === activeTasksMatterId) ?? xrayByMatter[activeTasksMatterId]?.matter)
    : undefined;
  const activeMatterRunsSig = activeTasksMatterId
    ? (bundle?.snapshot.runs ?? [])
        .filter((r) => r.status === "running")
        .map((r) => `${r.id}:${r.phase ?? ""}:${r.tools?.length ?? 0}:${r.backgroundTaskId ?? ""}`)
        .join(",")
    : "";
  const activeTasksMatterSig = activeTasksMatterId
    ? `${activeTasksMatterId}|${activeTasksMatter?.task.title ?? ""}|${activeTasksMatter?.matterPhase ?? ""}|${activeTasksMatter?.disposition ?? ""}|${activeTasksMatter?.task.status ?? ""}|${activeTasksMatter?.task.updatedAt ?? 0}|${activeTasksMatter?.lastDeliveredAt ?? 0}|${activeTasksMatter?.progressDone ?? 0}/${activeTasksMatter?.progressTotal ?? 0}|${activeTasksMatter?.subtaskCount ?? 0}|${activeTasksMatter?.artifactCount ?? 0}|${activeTasksMatter?.pendingDecisionCount ?? 0}|${activeTasksMatter?.bossSummary?.length ?? 0}|${activeTasksMatter?.workingLedger?.version ?? 0}|${activeTasksMatter?.workingLedger?.updatedAt ?? 0}|${activeTasksMatter?.overviewCurating ? 1 : 0}|${(activeTasksMatter?.collaboratorIds ?? []).join(",")}|${(activeTasksMatter?.subtasksPreview ?? []).map((s) => `${s.id}:${s.status}:${s.assigneeAgentId ?? ""}`).join(",")}|${(activeTasksMatter?.activeAsyncCommands ?? []).map((c) => c.jobId).join(",")}|${(activeTasksMatter?.activeAsyncSubagents ?? []).map((s) => `${s.jobId}:${s.stepCount}:${s.activeLabel ?? ""}`).join(",")}|${(activeTasksMatter?.activeWakeupWatches ?? []).map((w) => `${w.watchId}:${w.checkCount}:${w.updatedAt}`).join(",")}|${activeMatterRunsSig}`
    : "";

  useEffect(() => {
    if ((section !== "lobby" && section !== "tasks" && section !== "automations") || !activeTasksMatterId) return;
    void loadMatterXray(activeTasksMatterId, { silent: true });
  }, [section, activeTasksMatterId, activeTasksMatterSig, loadMatterXray]);

  const browserLiveMatter = useMemo(
    () => (section === "browser" && browserSidebarMatterId
      ? matters.find((m) => m.task.id === browserSidebarMatterId && (!activeOrgId || !m.task.orgId || m.task.orgId === activeOrgId))
      : undefined),
    [section, browserSidebarMatterId, matters, activeOrgId],
  );
  const viewedLiveMatterId = (section === "lobby" || section === "tasks" || section === "automations")
    ? activeTasksMatterId
    : section === "tools"
      ? visibleToolTask?.matter.task.id
      : section === "browser"
        ? browserLiveMatter?.task.id
        : sidebarTaskId;
  const toolMatterUpdatedAt = toolMatter?.task.updatedAt ?? browserLiveMatter?.task.updatedAt;
  useEffect(() => {
    if ((section === "tools" || section === "browser") && viewedLiveMatterId) {
      void loadMatterXray(viewedLiveMatterId, { silent: true });
    }
  }, [section, viewedLiveMatterId, toolMatterUpdatedAt, loadMatterXray]);

  const viewedLiveMatter = viewedLiveMatterId
    ? (xrayByMatter[viewedLiveMatterId]?.matter ?? matters.find((m) => m.task.id === viewedLiveMatterId))
    : undefined;
  const viewedLiveMatterXray = viewedLiveMatterId ? xrayByMatter[viewedLiveMatterId] : undefined;
  const viewedMatterHasActiveWork = Boolean(
    viewedLiveMatter && (
      viewedLiveMatter.matterPhase === "triaged"
      || viewedLiveMatter.matterPhase === "planning"
      || viewedLiveMatter.matterPhase === "running"
      || viewedLiveMatter.matterPhase === "recovering"
      || viewedLiveMatter.matterPhase === "finalizing"
      || viewedLiveMatter.task.status === "queued"
      || viewedLiveMatter.task.status === "running"
      || viewedLiveMatterXray?.hasActiveLeadTurn
      || (viewedLiveMatter.activeAsyncCommands?.length ?? 0) > 0
      || (viewedLiveMatter.activeAsyncSubagents?.length ?? 0) > 0
      || (viewedLiveMatter.subtasksPreview ?? []).some((s) => s.status === "queued" || s.status === "running")
      || (bundle?.liveRuns ?? []).some((r) => (
        r.backgroundTaskId === viewedLiveMatterId
        || r.rootTaskId === viewedLiveMatterId
        || (viewedLiveMatter.task.channelId && r.channelId === viewedLiveMatter.task.channelId)
      ))
      || Object.values(viewedLiveMatterXray?.runsByTask ?? {}).some((r) => r.status === "running")
    ),
  );

  useEffect(() => {
    if (!viewedLiveMatterId || !viewedMatterHasActiveWork) return;
    const timer = window.setInterval(() => {
      if (document.hidden || xrayInFlightRef.current.has(viewedLiveMatterId)) return;
      void loadMatterXray(viewedLiveMatterId, { silent: true });
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [viewedLiveMatterId, viewedMatterHasActiveWork, loadMatterXray]);

  const viewedLiveMatterChannelId = viewedLiveMatter?.task.channelId ?? "";
  useEffect(() => {
    if (!viewedLiveMatterId) return;
    let mounted = true;
    let refreshTimer: number | null = null;
    let lastScheduledAt = 0;
    const scheduleMatterRefresh = (delayMs = 200) => {
      if (!mounted || document.hidden) return;
      const now = Date.now();
      if (refreshTimer !== null || now - lastScheduledAt < 250) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        lastScheduledAt = Date.now();
        if (mounted && !document.hidden) {
          void loadMatterXray(viewedLiveMatterId, { silent: true });
        }
      }, delayMs);
    };
    const onFocusOrVisible = () => {
      if (!document.hidden) scheduleMatterRefresh(120);
    };
    document.addEventListener("visibilitychange", onFocusOrVisible);
    window.addEventListener("focus", onFocusOrVisible);

    const matterChannelId = viewedLiveMatterChannelId || `matter:${viewedLiveMatterId}`;
    const unlistenPromises = Promise.all([
      listen<{ changedTypes?: string[]; matterIds?: string[] }>(
        "cloud-workspace-updated",
        (event) => {
          if (!mounted || document.hidden) return;
          const payload = event.payload ?? {};
          const matterIds = Array.isArray(payload.matterIds) ? payload.matterIds : [];
          const changedTypes = Array.isArray(payload.changedTypes) ? payload.changedTypes : [];
          const relevant = matterIds.includes(viewedLiveMatterId)
            || changedTypes.includes("live_state")
            || changedTypes.includes("matter_xray")
            || changedTypes.includes("matter")
            || changedTypes.includes("reconnect")
            || changedTypes.includes("workstation_online");
          if (relevant) scheduleMatterRefresh(200);
        },
      ),
      listen<Snapshot>("agent-event", (event) => {
        if (!mounted || document.hidden) return;
        const incoming = event.payload;
        if (!incoming) return;
        const channelMatch = Boolean(incoming.channelId && incoming.channelId === matterChannelId);
        const runMatch = Array.isArray(incoming.runs) && incoming.runs.some(
          (r) => r.status === "running" && (r.backgroundTaskId === viewedLiveMatterId || r.taskId === viewedLiveMatterId),
        );
        if (channelMatch || runMatch) {
          scheduleMatterRefresh(300);
        }
      }),
      ...(cloudConversationPages ? [
        listen<{ channelId?: string }>("conversation-updated", (event) => {
          if (!event.payload?.channelId || event.payload.channelId === matterChannelId) scheduleMatterRefresh(200);
        }),
      ] : []),
    ]);
    return () => {
      mounted = false;
      document.removeEventListener("visibilitychange", onFocusOrVisible);
      window.removeEventListener("focus", onFocusOrVisible);
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      void unlistenPromises.then((fns) => fns.forEach((fn) => fn()));
    };
  }, [viewedLiveMatterId, viewedLiveMatterChannelId, cloudConversationPages, loadMatterXray]);

  const viewedLiveMatterRemoteTarget = useMemo(
    () => resolveRemoteMatterTarget({
      taskId: viewedLiveMatterId,
      matters,
      approvals: pendingApprovals,
      cloudStatus,
      enabled: isTauri() && !computerMenu && desktopDeviceScope === "all",
    }),
    [viewedLiveMatterId, matters, pendingApprovals, cloudStatus, computerMenu, desktopDeviceScope],
  );

  useEffect(() => {
    if (!viewedLiveMatterId || !viewedLiveMatterRemoteTarget || !viewedLiveMatterRemoteTarget.online || remoteDevice) return;
    let disposed = false;
    const watchId = crypto.randomUUID();
    const { serverUrl, userId, deviceId: targetDeviceId } = viewedLiveMatterRemoteTarget;
    const matterChannelId = viewedLiveMatterChannelId || `matter:${viewedLiveMatterId}`;
    let refreshTimer: number | null = null;
    let peerRefreshTimer: number | null = null;

    const sendWatch = (enabled: boolean) => {
      void workspaceRpc("cloud_remote_watch", {
        serverUrl,
        userId,
        targetDeviceId,
        watchId,
        enabled,
      }).catch(() => {});
    };

    const scheduleRemoteMatterRefresh = (delayMs = 220) => {
      if (disposed || document.hidden || refreshTimer !== null) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (!disposed && !document.hidden) {
          void loadMatterXray(viewedLiveMatterId, { silent: true });
        }
      }, delayMs);
    };

    const schedulePeerBundleRefresh = (delayMs = 800) => {
      if (disposed || document.hidden || peerRefreshTimer !== null) return;
      peerRefreshTimer = window.setTimeout(() => {
        peerRefreshTimer = null;
        if (!disposed && !document.hidden) {
          void desktopPeerRefreshRef.current();
        }
      }, delayMs);
    };

    const onVisibilityOrFocus = () => {
      if (disposed || document.hidden) return;
      sendWatch(true);
      scheduleRemoteMatterRefresh(120);
    };
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("focus", onVisibilityOrFocus);

    sendWatch(true);
    const renewalTimer = window.setInterval(() => {
      if (!disposed && !document.hidden) sendWatch(true);
    }, 45_000);

    const unlistenPromise = listen<RemoteWorkspaceEvent>("cloud-remote-event", (event) => {
      if (disposed || document.hidden) return;
      const msg = event.payload;
      if (!msg || msg.watchId !== watchId || msg.targetDeviceId !== targetDeviceId) return;
      if (msg.event === "cloud-workspace-updated") {
        scheduleRemoteMatterRefresh(220);
        schedulePeerBundleRefresh(800);
        return;
      }
      if (msg.event === "conversation-updated" || msg.event === "agent-delta" || msg.event === "learning-receipt") {
        const payload = (msg.payload && typeof msg.payload === "object")
          ? msg.payload as { channelId?: string }
          : undefined;
        if (!payload?.channelId || payload.channelId === matterChannelId) {
          scheduleRemoteMatterRefresh(msg.event === "agent-delta" ? 450 : 200);
        }
      }
    });

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      window.removeEventListener("focus", onVisibilityOrFocus);
      window.clearInterval(renewalTimer);
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      if (peerRefreshTimer !== null) window.clearTimeout(peerRefreshTimer);
      sendWatch(false);
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [
    viewedLiveMatterId,
    viewedLiveMatterChannelId,
    viewedLiveMatterRemoteTarget?.deviceId,
    viewedLiveMatterRemoteTarget?.online,
    viewedLiveMatterRemoteTarget?.serverUrl,
    viewedLiveMatterRemoteTarget?.userId,
    remoteDevice,
    loadMatterXray,
  ]);

  const handleOpenAgentById = useCallback((agentId: string) => {
    const target = agentsByIdRef.current.get(agentId);
    if (target) void ensureDirectChannel(target);
  }, [ensureDirectChannel]);

  const linkScope = useMemo(
    () => activeTasksMatterId
      ? { kind: "matter" as const, taskId: activeTasksMatterId }
      : section === "chat" && currentChannel && !partnerConfigMode
        ? { kind: "agent" as const, channelId: currentChannel.id, agentId: primaryAgent?.id }
        : null,
    [activeTasksMatterId, section, currentChannel?.id, partnerConfigMode, primaryAgent?.id],
  );
  const browserTabUrlSignature = useMemo(() => {
    const live = (browserSnapshot?.tabs ?? []).map((t) => `${t.tabId}=${t.url}`).join("\n");
    const closed = (browserSnapshot?.closedTabs ?? []).map((t) => `${t.tabId}=${t.url}`).join("\n");
    return `${live}\n--\n${closed}`;
  }, [browserSnapshot?.tabs, browserSnapshot?.closedTabs]);
  const browserSnapshotForLinksRef = useRef(browserSnapshot);
  browserSnapshotForLinksRef.current = browserSnapshot;
  const resolveLinkPage = useCallback((href: string) => linkScope
    ? resolveConversationPage(
      href,
      linkScope,
      browserSnapshotForLinksRef.current?.tabs ?? [],
      browserSnapshotForLinksRef.current?.closedTabs,
    )
    : undefined, [linkScope, browserTabUrlSignature]);
  const resolveBrowserLinkUrl = useCallback((href: string) => resolveLinkPage(href)?.url.href, [resolveLinkPage]);
  const openExternalLinkImplRef = useRef<(url: string, once?: LinkOpenAction) => void>(() => {});
  openExternalLinkImplRef.current = (url: string, once?: LinkOpenAction) => {
    const internal = agentInternalLink(url);
    if (!internal || internal.kind === "browser") {
      const revealBoundBrowserTab = (targetTabId?: string | null) => {
        if (!linkScope) return;
        const normalizedTabId = targetTabId?.trim() || undefined;
        if (linkScope.kind === "matter") {
          browserRevealNonceRef.current += 1;
          setMatterBrowserReveal({
            matterId: linkScope.taskId,
            ...(normalizedTabId ? { tabId: normalizedTabId } : {}),
            nonce: browserRevealNonceRef.current,
          });
        } else {
          commitPartnerSidebarTabGroup(
            (prev) => openExtensionInSidebarTabs(prev, {
              extensionId: "browser",
              ...(normalizedTabId ? { browserTabId: normalizedTabId } : {}),
            }),
            linkScope.channelId,
          );
          setDocSidebarVisible(true);
        }
      };
      const scopeRpcArgs = linkScope
        ? (linkScope.kind === "matter"
          ? { taskId: linkScope.taskId, rootTaskId: linkScope.taskId }
          : { channelId: linkScope.channelId, agentId: linkScope.agentId })
        : null;
      const page = resolveLinkPage(url);
      if (page && linkScope && scopeRpcArgs) {
        const effectiveBrowser = once ?? (page.profileId ? "builtin" : preferredLinkBrowser(page.url));
        const action = conversationLinkAction(page, effectiveBrowser);
        if (action.kind === "system") {
          void invoke("agent_open_link", { url: page.url.href }).catch((failure) => setError(errorText(failure)));
          return;
        }
        if (action.kind === "activate") {
          revealBoundBrowserTab(action.tabId);
          void workspaceRpc<BrowserWorkspaceSnapshot>("browser_tab_activate", { tabId: action.tabId })
            .then((snap) => { if (snap && "tabs" in snap) setBrowserSnapshot(snap); })
            .catch((failure) => setError(errorText(failure)));
          return;
        }
        const reopenTabId = page.reopenTabId ?? (internal?.kind === "browser" && internal.tabId && page.profileId ? internal.tabId : undefined);
        if (reopenTabId) {
          void workspaceRpc<{ found?: boolean; tabId?: string; snapshot?: BrowserWorkspaceSnapshot }>(
            "browser_tab_reopen",
            {
              tabId: reopenTabId,
              preview: action.preview,
              ...(once === "new-tab" ? { newTab: true } : {}),
              ...scopeRpcArgs,
            },
          )
            .then((result) => {
              if (!result?.found) {
                setError(tr("此页签已关闭或不属于当前对话。", "Tab closed or outside this conversation."));
                return;
              }
              const snap = result.snapshot;
              if (snap && "tabs" in snap) setBrowserSnapshot(snap);
              const reopenedTabId = typeof result.tabId === "string" && result.tabId.trim()
                ? result.tabId.trim()
                : snap?.activeTabId;
              revealBoundBrowserTab(reopenedTabId);
            })
            .catch((failure) => setError(errorText(failure)));
          return;
        }
        void workspaceRpc<BrowserWorkspaceSnapshot | { tabId?: string; snapshot?: BrowserWorkspaceSnapshot }>(
          "browser_tab_create",
          {
            url: page.url.href,
            preview: action.preview,
            ...scopeRpcArgs,
          },
        )
          .then((result) => {
            const snap = result && "tabs" in result ? result : result?.snapshot;
            if (snap && "tabs" in snap) setBrowserSnapshot(snap);
            const createdTabId = result && "tabId" in result && typeof result.tabId === "string" && result.tabId.trim()
              ? result.tabId.trim()
              : snap?.activeTabId;
            revealBoundBrowserTab(createdTabId);
          })
          .catch((failure) => setError(errorText(failure)));
        return;
      }
      if (internal?.kind === "browser" && internal.tabId && linkScope && scopeRpcArgs) {
        void workspaceRpc<{ found?: boolean; tabId?: string; snapshot?: BrowserWorkspaceSnapshot }>(
          "browser_tab_reopen",
          {
            tabId: internal.tabId,
            preview: once !== "new-tab",
            ...(once === "new-tab" ? { newTab: true } : {}),
            ...scopeRpcArgs,
          },
        )
          .then((result) => {
            if (!result?.found) {
              setError(tr("此页签已关闭或不属于当前对话。", "Tab closed or outside this conversation."));
              return;
            }
            const snap = result.snapshot;
            if (snap && "tabs" in snap) setBrowserSnapshot(snap);
            const reopenedTabId = typeof result.tabId === "string" && result.tabId.trim()
              ? result.tabId.trim()
              : snap?.activeTabId;
            revealBoundBrowserTab(reopenedTabId);
          })
          .catch((failure) => setError(errorText(failure)));
        return;
      }
      if (internal) {
        setError(tr("此页签已关闭或不属于当前对话。", "Tab closed or outside this conversation."));
        return;
      }
    }
    if (internal) {
      if (internal.kind === "agent") {
        const targetAgent = resolveAgentRef(bundle?.agents ?? [], internal.id);
        if (!targetAgent) {
          setError(tr("未找到伙伴「{id}」。", "Partner \"{id}\" not found.", { id: internal.id }));
          return;
        }
        if (internal.view === "config") {
          openPartnerConfig(targetAgent.id, { initialSection: "general" });
        } else if (internal.prefill) {
          setSection("tasks");
          openNewTaskModal(targetAgent.id, internal.prefill, undefined, { preserveExistingDraft: true });
        } else {
          setSection("tasks");
          openNewTaskModal(targetAgent.id);
        }
        return;
      }
      if (internal.kind === "task_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        const matchedProject = internal.projectId
          ? activeProjects.find(
              (p) => p.id === internal.projectId || p.slug === internal.projectId || p.name === internal.projectId,
            )
          : undefined;
        setActiveMicroToolId(null);
        openNewTaskModal(matchedAgent?.id, internal.text, matchedProject?.id);
        return;
      }
      if (internal.kind === "task") {
        if (section === "chat" && !partnerConfigMode && !directPartnerChat) {
          openMatterInSidebar(internal.id);
        } else {
          openMatterXray(internal.id);
        }
        return;
      }
      if (internal.kind === "doc") {
        void matterRpcForTask<MatterDocument>(activeMatterIdRef.current, "doc_get", { id: internal.id })
          .then((doc) => {
            if (doc?.rootTaskId) {
              if (sectionRef.current === "chat" && !partnerConfigOpenRef.current && !directPartnerChat) {
                openMatterInSidebar(doc.rootTaskId);
              } else {
                openMatterXray(doc.rootTaskId);
              }
            }
          })
          .catch((failure) => setError(errorText(failure)));
        return;
      }
      if (internal.kind === "inbox") {
        setXrayMatterId(null);
        setSelectedTaskId(null);
        setTasksRailRevealSeq((n) => n + 1);
        setSection("tasks");
        return;
      }
      if (internal.kind === "tool") {
        const targetId = internal.id?.trim();
        if (!targetId) {
          setSection("tools");
          return;
        }
        openToolInSidebarImplRef.current({ toolId: targetId });
        return;
      }
      if (internal.kind === "tool_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        if (internal.taskId && !internal.brief) {
          const source = matters.find(m => m.task.id === internal.taskId)?.task;
          if (!source || !activeOrgId || source.orgId !== activeOrgId) {
            setError(tr("请在原任务中打开", "Open the original task first"));
            return;
          }
          setToolPreview({ orgId: activeOrgId, id: source.id, title: internal.title || source.title, brief: source.text.slice(0, 2000) });
          return;
        }
        const combinedBrief = internal.title && internal.brief && !internal.brief.includes(internal.title)
          ? tr("{title}：{brief}", "{title}: {brief}", { title: internal.title, brief: internal.brief })
          : (internal.brief || internal.title || "");
        openNewMicroToolTask({
          brief: combinedBrief,
          sourceContext: internal.sourceContext,
          authorAgentId: matchedAgent?.id ?? primaryAgent?.id,
        });
        return;
      }
      if (internal.kind === "playbook_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        if (internal.taskId && !internal.prompt) {
          void handleDistillMatterPlaybook(
            internal.taskId,
            internal.title ?? tr("常用流程", "Common Workflow"),
            internal.description ?? "",
            matchedAgent?.id ?? primaryAgent?.id,
          );
          return;
        }
        setPlaybookEditorDraft({
          title: (internal.title ?? "").slice(0, 40),
          ...(internal.slashSlug ? { slashSlug: internal.slashSlug } : {}),
          ...(internal.description ? { description: internal.description } : {}),
          promptTemplate: internal.prompt ?? "",
          defaultMode: internal.defaultMode ?? (internal.taskId ? "task" : "chat"),
          agentId: matchedAgent?.id ?? primaryAgent?.id,
        });
        return;
      }
      if (internal.kind === "schedule_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        const base = defaultScheduleDraftTiming();
        openNewScheduleModal(matchedAgent?.id ?? primaryAgent?.id, internal.text ?? "");
        setSchedTitle(internal.title ?? "");
        setSchedTiming({
          ...base,
          ...(internal.cadence ? { cadence: internal.cadence } : {}),
          ...(internal.time ? { timeOfDay: internal.time } : {}),
          ...(internal.weekday !== undefined ? { weekday: internal.weekday } : {}),
        });
        return;
      }
      if (internal.kind === "artifact") {
        const activeRemote = resolveTaskRemoteTarget(activeMatterIdRef.current);
        const fetchArt = activeRemote
          ? matterRpcForTask<Artifact>(activeMatterIdRef.current, "artifact_get", { id: internal.id })
          : invoke<Artifact>("agent_artifact_get", { id: internal.id });
        void fetchArt
          .then((file) => openChatArtifactPreview(file))
          .catch((failure) => setError(errorText(failure)));
        return;
      }
      if (internal.kind === "wiki") {
        const activeMountedMatterId = mountedMatterIdRef.current;
        if ((sectionRef.current === "tasks" || sectionRef.current === "automations") && !projectWikiActive && activeMountedMatterId) {
          const mountedMatter = xrayByMatter[activeMountedMatterId]?.matter
            ?? matters.find((m) => m.task.id === activeMountedMatterId);
          if (mountedMatter?.task.projectId === internal.projectId) {
            setTaskWikiRevealRequest({
              matterId: activeMountedMatterId,
              projectId: internal.projectId,
              relativePath: internal.relativePath,
              ...(internal.highlightDiff ? { highlightDiff: internal.highlightDiff } : {}),
              nonce: Date.now(),
            });
            navigate({ type: "sidebar", matterId: activeMountedMatterId, patch: { open: true, extensionId: "wiki" } });
            return;
          }
        }
        if (sectionRef.current === "tasks") {
          setTaskProjectFilter(internal.projectId);
          setWikiRevealRequest({
            projectId: internal.projectId,
            relativePath: internal.relativePath,
            ...(internal.highlightDiff ? { highlightDiff: internal.highlightDiff } : {}),
            nonce: Date.now(),
          });
          setProjectShortcutsActive(false);
          setProjectSkillsActive(false);
          setProjectWikiActive(true);
          return;
        }
        openProjectNavRef.current(internal.projectId, {
          openWiki: true,
          wikiPath: internal.relativePath,
          ...(internal.highlightDiff ? { wikiHighlightDiff: internal.highlightDiff } : {}),
        });
        return;
      }
      return;
    }
    void invoke("agent_open_link", { url }).catch((failure) => setError(errorText(failure)));
  };

  const openProjectNavRef = useRef<(
    projectId: string,
    opts?: {
      openWiki?: boolean;
      openShortcuts?: boolean;
      openSkills?: boolean;
      wikiPath?: string;
      wikiRootKey?: string;
      wikiHighlightDiff?: WikiLinkHighlightDiff;
    },
  ) => void>(() => {});

  const openExternalLink = useCallback((url: string) => {
    openExternalLinkImplRef.current(url);
  }, []);

  const openToolInSidebarImplRef = useRef<(request: InlineToolSidebarRequest, verified?: ToolRegistryRecord) => void>(() => {});
  openToolInSidebarImplRef.current = (request, verified) => {
    const targetId = request.toolId.trim();
    if (!targetId) return;
    const hasInitialInput = Boolean(request.initialInput && Object.keys(request.initialInput).length > 0);
    const dispatchToolDestination = (
      destination: ReturnType<typeof resolveToolInternalLinkDestination>,
    ) => {
      if (request.returnScope && (request.returnOrgId !== bundle?.activeOrgId
        || !(destination.kind === "partner_sidebar" && request.returnScope === "channel:" + currentChannel?.id
          || destination.kind === "matter_sidebar" && request.returnScope === "task:" + mountedMatterIdRef.current))) {
        throw new Error(tr("原任务或工作区已切换，请返回后重试。", "Return to the original conversation and retry."));
      }
      if (destination.kind === "partner_sidebar") {
        openToolInPartnerSidebar(destination.toolId, {
          returnScope: request.returnScope,
          returnOrgId: request.returnOrgId,
          ...(hasInitialInput ? { initialInput: request.initialInput } : {}),
          nonce: Date.now(),
        });
        return;
      }
      if (destination.kind === "matter_sidebar") {
        const matterId = mountedMatterIdRef.current;
        if (!matterId) return;
        setCompanionToolRequest({
          matterId,
          toolId: destination.toolId,
          returnScope: request.returnScope,
          returnOrgId: request.returnOrgId,
          ...(hasInitialInput ? { initialInput: request.initialInput } : {}),
          toggle: false,
          nonce: Date.now(),
        });
        return;
      }
      setSection("tools");
      if (destination.toolId) {
        setToolsLaunchRequest({
          toolId: destination.toolId,
          ...(hasInitialInput ? { initialInput: request.initialInput } : {}),
          nonce: Date.now(),
        });
      }
    };

    const matchedTool = verified ?? (bundle?.tools ?? []).find(
      (t) => t.id === targetId || t.slug === targetId,
    );
    if (request.returnScope && !matchedTool?.enabled) {
      throw new Error(tr("工具当前不可用，请重新选择。", "Tool unavailable. Choose again."));
    }
    if (matchedTool) {
      dispatchToolDestination(resolveToolInternalLinkDestination({
        toolId: targetId,
        matchedTool,
        section: sectionRef.current,
        partnerConfigOpen: partnerConfigOpenRef.current,
        directPartnerChat,
        mountedMatterId: mountedMatterIdRef.current,
      }));
      return;
    }
    void loadBundle().then((fresh) => {
      const freshTools = fresh?.tools ?? [];
      const refreshedTool = freshTools.find(
        (t) => t.id === targetId || t.slug === targetId,
      );
      dispatchToolDestination(resolveToolInternalLinkDestination({
        toolId: targetId,
        matchedTool: refreshedTool,
        section: sectionRef.current,
        partnerConfigOpen: partnerConfigOpenRef.current,
        directPartnerChat,
        mountedMatterId: mountedMatterIdRef.current,
      }));
    });
  };

  const openToolInConversationSidebar = useCallback((request: InlineToolSidebarRequest) => {
    openToolInSidebarImplRef.current(request);
  }, []);

  const resolveApproval = async (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ): Promise<ApprovalResolveOutcome> => {
    const cleanApprovalId = (approvalId || "").trim();
    if (!cleanApprovalId) {
      const msg = tr("审批标识缺失，请刷新后重试。", "Approval ID is missing. Please refresh and try again.");
      if (!extra?.inlineError) setError(msg);
      return { ok: false, error: msg };
    }
    setError("");
    try {
      const pending = pendingApprovals.find(approval => approval.id === cleanApprovalId);
      const method = pending && isRepositoryMaintenanceApproval(pending)
        ? "signal_flow_delivery_confirm_approval"
        : "approval_resolve";
      const res = await matterRpcForApproval<ApprovalRequest & {
        delivery?: { externalMessageId?: string; chunksSent?: number; autoSendEnabled?: boolean };
        rememberedPreference?: { scope?: string; key?: string; value?: string };
        approvalSideEffect?: {
          kind: "project_grant" | "global_grant" | "session_grant" | "tightened_rule";
          label: string;
          scopeLabel?: string;
        };
      }>(cleanApprovalId, method, {
        approvalId: cleanApprovalId,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
        ...(note ? { note } : {}),
        ...(extra?.rememberPreference ? { rememberPreference: true } : {}),
        ...(extra?.preferenceText ? { preferenceText: extra.preferenceText } : {}),
      });
      dismissPetBubbles({ approvalId: cleanApprovalId });
      const approvalRemote = resolveTaskRemoteTarget(pending?.taskId, cleanApprovalId);
      if (approvalRemote) {
        await desktopPeerRefreshRef.current();
      } else {
        await loadBundle();
      }
      const refreshTaskIds = new Set<string>();
      if (pending?.taskId) refreshTaskIds.add(pending.taskId);
      if (selectedTaskId) refreshTaskIds.add(selectedTaskId);
      if (sidebarTaskId) refreshTaskIds.add(sidebarTaskId);
      for (const tid of refreshTaskIds) {
        await loadMatterXray(tid);
      }
      if (status === "approved" && chosenOptionId === "approve_and_auto_send") {
        if (res?.delivery?.autoSendEnabled) {
          showWorkspaceNotice(
            tr(
              "已发送回复，并已为该连接开启以后自动发送（后续外部消息将直接发送，可在「设置 → 扩展能力 → 频道与授权」中改回审批）",
              "Reply sent and auto-send enabled for this connector (future messages will send automatically; switch back anytime in Settings → Extensions → Channels & Access).",
            ),
          );
        } else {
          showWorkspaceNotice(
            tr(
              "已发送本次回复，但未找到对应连接绑定，未能开启自动发送。",
              "Reply sent, but the connector binding was not found so auto-send could not be enabled.",
            ),
            { tone: "warn" },
          );
        }
      } else if (status === "approved" && (chosenOptionId === "approve_send" || Boolean(res?.delivery))) {
        showWorkspaceNotice(
          tr("已发送回复到外部会话", "Reply sent to external chat"),
        );
      } else if (res?.approvalSideEffect?.kind === "project_grant") {
        showWorkspaceNotice(
          tr(
            "已沉淀到{scope}：后续同类操作（{label}）将跨任务、跨引擎自动放行，可在「设置 → 安全与审计」随时撤销",
            "Saved to {scope}: similar actions ({label}) will auto-allow across tasks and engines; revoke anytime in Settings → Security & Audit.",
            { scope: res.approvalSideEffect.scopeLabel || tr("当前项目", "this project"), label: res.approvalSideEffect.label },
          ),
        );
      } else if (res?.approvalSideEffect?.kind === "global_grant") {
        showWorkspaceNotice(
          tr(
            "已记住全局放行规则「{label}」，可在「设置 → 安全与审计」随时撤销",
            "Saved global allow rule \"{label}\"; revoke anytime in Settings → Security & Audit.",
            { label: res.approvalSideEffect.label },
          ),
        );
      } else if (res?.approvalSideEffect?.kind === "tightened_rule") {
        showWorkspaceNotice(
          tr(
            "已记住你的边界：后续同类操作将先弹窗确认（可在「设置 → 安全与审计」管理）",
            "Boundary saved: similar actions will ask for confirmation next time (manage in Settings → Security & Audit).",
          ),
          { tone: "info" },
        );
      } else if (res?.rememberedPreference) {
        showWorkspaceNotice(
          tr("已记住你的偏好，后续同类情况将按此处理", "Preference saved for similar decisions."),
        );
      } else if (status === "rejected" && res?.actionKind === "external_send") {
        showWorkspaceNotice(
          tr("已取消外发，回复仅保留在本地", "External send cancelled; reply kept locally"),
          { tone: "info" },
        );
      }
      return { ok: true };
    } catch (failure) {
      const msg = errorText(failure);
      if (!extra?.inlineError) setError(msg);
      return { ok: false, error: msg };
    }
  };

  const handleResolveWorkspaceRemoteApproval = useCallback(async (
    ap: CloudRemoteApprovalView,
    status: "approved" | "rejected",
    chosenOptionId?: string,
  ) => {
    const resolvedApprovalId = (ap.approvalId || (ap as { id?: string }).id || "").trim();
    if (!resolvedApprovalId) return;
    setResolvingRemoteApprovalId(resolvedApprovalId);
    setError("");
    try {
      const res = await workspaceRpc<{ status?: CloudStatusSnapshotView }>("cloud_approval_resolve", {
        approvalId: resolvedApprovalId,
        targetDeviceId: ap.requestDeviceId,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
      });
      if (res?.status && typeof res.status === "object" && "signedIn" in res.status) {
        setCloudStatus(res.status);
      }
      await loadBundle();
      if (selectedTaskId) await loadMatterXray(selectedTaskId);
      if (sidebarTaskId && sidebarTaskId !== selectedTaskId) await loadMatterXray(sidebarTaskId);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setResolvingRemoteApprovalId(null);
    }
  }, [loadBundle, loadMatterXray, selectedTaskId, sidebarTaskId]);

  useEffect(() => {
    const onSecretSubmitted = (event: Event) => {
      const detail = (event as CustomEvent<{ rootTaskId?: string; approvalId?: string }>).detail;
      if (detail?.approvalId || detail?.rootTaskId) {
        dismissPetBubbles({
          ...(detail.approvalId ? { approvalId: detail.approvalId } : {}),
          ...(detail.rootTaskId ? { taskId: detail.rootTaskId } : {}),
        });
      }
      void loadBundle();
      if (detail?.rootTaskId) {
        void loadMatterXray(detail.rootTaskId);
      } else if (selectedTaskId) {
        void loadMatterXray(selectedTaskId);
      }
      if (sidebarTaskId && sidebarTaskId !== selectedTaskId && sidebarTaskId !== detail?.rootTaskId) {
        void loadMatterXray(sidebarTaskId);
      }
    };
    window.addEventListener("keyline:secret-approval-submitted", onSecretSubmitted);
    return () => window.removeEventListener("keyline:secret-approval-submitted", onSecretSubmitted);
  }, [dismissPetBubbles, loadBundle, loadMatterXray, selectedTaskId, sidebarTaskId]);

  const handleSetMatterSafetyMode = useCallback(async (
    matterId: string,
    mode: ExecutionSafetyMode | null,
  ) => {
    setError("");
    setOptimisticTaskSafetyOverrides((prev) => ({ ...prev, [matterId]: mode }));
    try {
      const updated = await matterRpcForTask<MatterSummary>(matterId, "matter_set_safety_mode", {
        taskId: matterId,
        executionSafetyMode: mode,
      });
      setXrayByMatter((prev) => {
        const next = { ...prev };
        for (const key of [matterId, updated.task.id]) {
          const existing = next[key];
          if (existing) {
            next[key] = { ...existing, matter: updated };
          }
        }
        return next;
      });
      await refreshAfterMatterMutation(matterId);
      setOptimisticTaskSafetyOverrides((prev) => {
        if (prev[matterId] !== mode) return prev;
        const next = { ...prev };
        delete next[matterId];
        return next;
      });
    } catch (failure) {
      setOptimisticTaskSafetyOverrides((prev) => {
        if (prev[matterId] !== mode) return prev;
        const next = { ...prev };
        delete next[matterId];
        return next;
      });
      setError(errorText(failure));
    }
  }, [matterRpcForTask, refreshAfterMatterMutation]);

  const handleSetMatterRuntime = useCallback(async (
    matterId: string,
    nextRuntime: RuntimeSelectionValue | null,
  ) => {
    setError("");
    const normalized: RuntimeSelectionValue | null = nextRuntime && (
      nextRuntime.runtimeProviderId || nextRuntime.runtimeModel || nextRuntime.reasoningEffort
    )
      ? {
          runtimeProviderId: nextRuntime.runtimeProviderId ?? null,
          runtimeModel: nextRuntime.runtimeModel ?? null,
          reasoningEffort: nextRuntime.reasoningEffort ?? null,
        }
      : null;
    setOptimisticTaskRuntimeOverrides((prev) => ({ ...prev, [matterId]: normalized }));
    try {
      const updated = await matterRpcForTask<MatterSummary>(matterId, "matter_set_runtime", {
        taskId: matterId,
        runtimeProviderId: normalized?.runtimeProviderId ?? null,
        runtimeModel: normalized?.runtimeModel ?? null,
        reasoningEffort: normalized?.reasoningEffort ?? null,
      });
      setXrayByMatter((prev) => {
        const next = { ...prev };
        for (const key of [matterId, updated.task.id]) {
          const existing = next[key];
          if (existing) {
            next[key] = { ...existing, matter: updated };
          }
        }
        return next;
      });
      await refreshAfterMatterMutation(matterId);
      setOptimisticTaskRuntimeOverrides((prev) => {
        if (prev[matterId] !== normalized) return prev;
        const next = { ...prev };
        delete next[matterId];
        return next;
      });
    } catch (failure) {
      setOptimisticTaskRuntimeOverrides((prev) => {
        if (prev[matterId] !== normalized) return prev;
        const next = { ...prev };
        delete next[matterId];
        return next;
      });
      setError(errorText(failure));
    }
  }, [matterRpcForTask, refreshAfterMatterMutation]);

  const handleInstructMatter = async (
    rootTaskId: string,
    instruction: string,
    attachments: AgentDraftAttachment[] = [],
    deliveryMode?: MatterInstructionDeliveryMode,
    options?: {
      skipMentionFanout?: boolean;
      contextMode?: "continue" | "clean";
      autoReturn?: boolean;
      oneShotRuntime?: {
        runtimeProviderId: string;
        runtimeModel?: string | null;
        reasoningEffort?: ReasoningEffortLevel | null;
      };
    },
  ) => {
    try {
      const priorMatter = bundle?.matters?.find((m) => m.task.id === rootTaskId)
        ?? xrayByMatter[rootTaskId]?.matter;
      const priorState = priorMatter ? resolveMatterInteractionState(priorMatter) : null;
      const encoded = attachments.length > 0 ? await encodeDraftAttachments(attachments) : [];
      const hasOptimisticSafety = Object.prototype.hasOwnProperty.call(optimisticTaskSafetyOverrides, rootTaskId);
      const hasOptimisticRuntime = Object.prototype.hasOwnProperty.call(optimisticTaskRuntimeOverrides, rootTaskId);
      const pendingRuntime = hasOptimisticRuntime ? optimisticTaskRuntimeOverrides[rootTaskId] : undefined;
      const useOneShot = Boolean(options?.oneShotRuntime?.runtimeProviderId);
      const xray = await matterRpcForTask<MatterXray>(rootTaskId, "matter_instruct", {
        threadPage: {},
        taskId: rootTaskId,
        ...draftWorkRelations(rootTaskId,attachments),
        instruction,
        ...(deliveryMode ? { deliveryMode } : {}),
        ...(options?.skipMentionFanout ? { skipMentionFanout: true } : {}),
        ...(options?.contextMode && options.contextMode !== "continue" ? { contextMode: options.contextMode } : {}),
        ...(useOneShot ? {
          oneShotRuntime: {
            runtimeProviderId: options!.oneShotRuntime!.runtimeProviderId,
            ...(options!.oneShotRuntime!.runtimeModel ? { runtimeModel: options!.oneShotRuntime!.runtimeModel } : {}),
            ...(options!.oneShotRuntime!.reasoningEffort ? { reasoningEffort: options!.oneShotRuntime!.reasoningEffort } : {}),
          },
          ...(options?.autoReturn ? { autoReturn: true } : {}),
        } : {}),
        ...(encoded.length > 0 ? { attachments: encoded } : {}),
        ...(hasOptimisticSafety ? { executionSafetyMode: optimisticTaskSafetyOverrides[rootTaskId] ?? null } : {}),
        ...(!useOneShot && hasOptimisticRuntime ? {
          runtimeProviderId: pendingRuntime?.runtimeProviderId ?? null,
          runtimeModel: pendingRuntime?.runtimeModel ?? null,
          reasoningEffort: pendingRuntime?.reasoningEffort ?? null,
        } : {}),
      });
      applyMatterUpdate(rootTaskId, xray);
      dismissPetBubbles({ taskId: rootTaskId });
      setBundle((prev) => {
        if (!prev?.matters) return prev;
        return {
          ...prev,
          matters: prev.matters.map((m) => (m.task.id === xray.matter.task.id ? xray.matter : m)),
        };
      });
      if (priorState === "waiting") {
        showDotWhisper(tr("已自动解除搁置，继续推进", "Automatically unshelved and resumed"));
      } else if (priorState === "closed") {
        showDotWhisper(tr("已自动重新打开，继续推进", "Automatically reopened and resumed"));
      }
      await refreshAfterMatterMutation(rootTaskId);
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  };

  const handlePrioritizeFollowup = async (followupTaskId: string, rootTaskId: string) => {
    try {
      const xray = await matterRpcForTask<MatterXray>(rootTaskId, "matter_prioritize_followup", {
        threadPage: {},
        taskId: followupTaskId,
      });
      applyMatterUpdate(rootTaskId, xray);
      dismissPetBubbles({ taskId: rootTaskId });
      await refreshAfterMatterMutation(rootTaskId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleCancelFollowup = async (followupTaskId: string, rootTaskId: string) => {
    try {
      const xray = await matterRpcForTask<MatterXray>(rootTaskId, "matter_cancel_followup", {
        threadPage: {},
        taskId: followupTaskId,
      });
      applyMatterUpdate(rootTaskId, xray);
      dismissPetBubbles({ taskId: rootTaskId });
      await refreshAfterMatterMutation(rootTaskId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleStopMatterTurn = async (rootTaskId: string) => {
    try {
      const res = await matterRpcForTask<{ stoppedRunIds?: string[]; xray?: MatterXray }>(rootTaskId, "matter_stop_turn", {
        threadPage: {},
        taskId: rootTaskId,
      });
      if (res?.xray) {
        applyMatterUpdate(rootTaskId, res.xray);
      }
      await Promise.all([refreshAfterMatterMutation(rootTaskId), loadMatterXray(rootTaskId)]);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleCancelAsyncCommand = useCallback(async (jobId: string, rootTaskId?: string) => {
    try {
      await matterRpcForTask(rootTaskId ?? activeMatterIdRef.current, "async_command_cancel", { jobId });
      await refreshAfterMatterMutation(rootTaskId ?? activeMatterIdRef.current);
      if (rootTaskId) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadMatterXray, matterRpcForTask, refreshAfterMatterMutation]);

  const handleFetchAsyncCommandStatus = useCallback(async (jobId: string) => {
    return matterRpcForTask<AsyncCommandInspectSnapshot | null>(
      activeMatterIdRef.current,
      "async_command_status",
      {
        jobId,
        tailChars: 4_000,
      },
    );
  }, [matterRpcForTask]);

  const handleCancelAsyncSubagent = useCallback(async (jobId: string, rootTaskId?: string) => {
    try {
      await matterRpcForTask(rootTaskId ?? activeMatterIdRef.current, "async_subagent_cancel", { jobId });
      await refreshAfterMatterMutation(rootTaskId ?? activeMatterIdRef.current);
      if (rootTaskId) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadMatterXray, matterRpcForTask, refreshAfterMatterMutation]);

  const handleFetchAsyncSubagentStatus = useCallback(async (jobId: string) => {
    return matterRpcForTask<AsyncSubagentInspectSnapshot | null>(
      activeMatterIdRef.current,
      "async_subagent_status",
      { jobId },
    );
  }, [matterRpcForTask]);

  const handleCancelWakeupWatch = useCallback(async (watchId: string, rootTaskId?: string, triggerId?: string) => {
    try {
      await matterRpcForTask(
        rootTaskId ?? activeMatterIdRef.current,
        "wakeup_watch_cancel",
        { watchId, ...(triggerId ? { triggerId } : {}) },
      );
      await refreshAfterMatterMutation(rootTaskId ?? activeMatterIdRef.current);
      if (rootTaskId) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadMatterXray, matterRpcForTask, refreshAfterMatterMutation]);

  const handleCheckWakeupWatchNow = useCallback(async (watchId: string, rootTaskId?: string, triggerId?: string) => {
    try {
      const res = await matterRpcForTask<WakeupWatchCheckNowResponse | null>(
        rootTaskId ?? activeMatterIdRef.current,
        "wakeup_watch_check_now",
        {
          watchId,
          ...(triggerId ? { triggerId } : {}),
        },
      );
      await refreshAfterMatterMutation(rootTaskId ?? activeMatterIdRef.current);
      if (rootTaskId) {
        await loadMatterXray(rootTaskId);
      }
      return res;
    } catch (failure) {
      setError(errorText(failure));
      return null;
    }
  }, [loadMatterXray, matterRpcForTask, refreshAfterMatterMutation]);

  const handleTriggerWakeupWatchNow = useCallback(async (watchId: string, rootTaskId?: string) => {
    try {
      await matterRpcForTask(rootTaskId ?? activeMatterIdRef.current, "wakeup_watch_trigger_now", { watchId });
      await refreshAfterMatterMutation(rootTaskId ?? activeMatterIdRef.current);
      if (rootTaskId) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadMatterXray, matterRpcForTask, refreshAfterMatterMutation]);

  const handleMarkMatterViewed = useCallback((rootTaskId: string) => {
    dismissPetBubbles({ taskId: rootTaskId });
    const now = Date.now();
    setBundle((prev) => {
      if (!prev?.matters?.length) return prev;
      return {
        ...prev,
        matters: prev.matters.map((m) => (
          m.task.id === rootTaskId
            ? { ...m, lastViewedAt: Math.max(m.lastViewedAt ?? 0, now) }
            : m
        )),
      };
    });
    setXrayByMatter((prev) => {
      const existing = prev[rootTaskId];
      if (!existing) return prev;
      return {
        ...prev,
        [rootTaskId]: {
          ...existing,
          matter: {
            ...existing.matter,
            lastViewedAt: Math.max(existing.matter.lastViewedAt ?? 0, now),
          },
        },
      };
    });
    const markTarget = resolveTaskRemoteTarget(rootTaskId);
    if (!markTarget || markTarget.online) {
      void matterRpcForTask<MatterSummary | null>(rootTaskId, "matter_mark_viewed", { taskId: rootTaskId })
        .then((updated) => {
          if (!updated) return;
          setBundle((prev) => {
            if (!prev?.matters?.length) return prev;
            return {
              ...prev,
              matters: prev.matters.map(m => (m.task.id !== updated.task.id ? m : updated)),
            };
          });
        })
        .catch(() => {});
    }
  }, [dismissPetBubbles, matterRpcForTask, resolveTaskRemoteTarget]);

  const handleMarkChannelViewed = useCallback((targetChannelId: string, upTo?: number) => {
    dismissPetBubbles({ channelId: targetChannelId });
    const markAt = upTo ?? Date.now();
    setBundle((prev) => {
      if (!prev?.channels?.length) return prev;
      return {
        ...prev,
        channels: prev.channels.map((ch) => (
          ch.id === targetChannelId
            ? { ...ch, lastViewedAt: Math.max(ch.lastViewedAt ?? 0, markAt) }
            : ch
        )),
      };
    });
    void workspaceRpc<Channel | null>("channel_mark_viewed", {
      channelId: targetChannelId,
      ...(upTo ? { upTo } : {}),
    })
      .then((updated) => {
        if (!updated) return;
        setBundle((prev) => {
          if (!prev?.channels?.length) return prev;
          return {
            ...prev,
            channels: prev.channels.map((ch) => (
              ch.id === updated.id
                ? { ...ch, lastViewedAt: Math.max(ch.lastViewedAt ?? 0, updated.lastViewedAt ?? 0) }
                : ch
            )),
          };
        });
      })
      .catch(() => {});
  }, [dismissPetBubbles]);


  const handleSetMatterDisposition = useCallback(async (
    rootTaskId: string,
    disposition: MatterDisposition,
    waitingMeta?: MatterWaitingMeta,
  ) => {
    try {
      const priorMatter = bundle?.matters?.find((m) => m.task.id === rootTaskId)
        ?? xrayByMatter[rootTaskId]?.matter;
      const priorState = priorMatter ? resolveMatterInteractionState(priorMatter) : null;
      const updated = await matterRpcForTask<MatterSummary>(rootTaskId, "matter_set_disposition", {
        taskId: rootTaskId,
        disposition,
        ...(waitingMeta ? { waitingMeta } : {}),
      });
      if (disposition !== "needs_action") {
        dismissPetBubbles({ taskId: rootTaskId });
      }
      setBundle((prev) => {
        if (!prev?.matters) return prev;
        return {
          ...prev,
          matters: prev.matters.map((m) => (m.task.id === updated.task.id ? updated : m)),
        };
      });
      setXrayByMatter((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const key of [rootTaskId, updated.task.id]) {
          const existing = next[key];
          if (existing) {
            next[key] = { ...existing, matter: updated };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      await refreshAfterMatterMutation(rootTaskId);
      if (disposition === "closed") {
        showDotWhisper(tr("任务已完成", "Task completed"));
      } else if (disposition === "waiting") {
        showDotWhisper(priorState === "waiting" ? tr("已更新搁置条件", "Updated waiting condition") : tr("已移入「已搁置」", "Moved to On Hold"));
      } else if (disposition === "needs_action") {
        showDotWhisper(
          priorState === "waiting"
            ? tr("已解除搁置，移回「待我处理」", "Unshelved and moved back to My Turn")
            : priorState === "closed"
              ? tr("任务已重新打开", "Task reopened")
              : tr("已移回「待我处理」", "Moved back to My Turn"),
        );
      }
      if (xrayMatterId === rootTaskId || selectedTaskId === rootTaskId) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [bundle?.matters, dismissPetBubbles, loadMatterXray, matterRpcForTask, refreshAfterMatterMutation, selectedTaskId, showDotWhisper, tr, xrayByMatter, xrayMatterId]);

  const handleRetryMatterWithRuntime = useCallback(async (
    rootTaskId: string,
    runtimeProviderId: string,
  ) => {
    try {
      const xray = await matterRpcForTask<MatterXray>(rootTaskId, "matter_retry_with_runtime", {
        threadPage: {},
        taskId: rootTaskId,
        runtimeProviderId,
      });
      if (xray) {
        applyMatterUpdate(rootTaskId, xray);
        dismissPetBubbles({ taskId: rootTaskId });
      }
      await refreshAfterMatterMutation(rootTaskId);
      const remoteTarget = resolveTaskRemoteTarget(rootTaskId);
      const peerProviders = remoteTarget ? desktopPeerBundles.byDeviceId[remoteTarget.deviceId]?.providers : undefined;
      const targetName = peerProviders?.find((p) => p.id === runtimeProviderId)?.name
        ?? providersById.get(runtimeProviderId)?.name
        ?? tr("备选引擎", "Fallback Runtime");
      showDotWhisper(tr("已切换至 {name} 重试", "Retrying with {name}", { name: targetName }));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [applyMatterUpdate, desktopPeerBundles.byDeviceId, dismissPetBubbles, matterRpcForTask, providersById, refreshAfterMatterMutation, resolveTaskRemoteTarget, showDotWhisper, tr]);

  const handleCompleteMatters = useCallback(async (rootTaskIds: readonly string[]) => {
    const ids = [...new Set(rootTaskIds.filter(Boolean))];
    if (ids.length === 0) return;
    try {
      const updatedMap = new Map<string, MatterSummary>();
      let touchedLocal = false;
      let touchedRemote = false;
      for (const rootTaskId of ids) {
        if (resolveTaskRemoteTarget(rootTaskId)) touchedRemote = true;
        else touchedLocal = true;
        const updated = await matterRpcForTask<MatterSummary>(rootTaskId, "matter_set_disposition", {
          taskId: rootTaskId,
          disposition: "closed",
        });
        updatedMap.set(updated.task.id, updated);
        dismissPetBubbles({ taskId: rootTaskId });
      }
      setBundle((prev) => {
        if (!prev?.matters) return prev;
        return {
          ...prev,
          matters: prev.matters.map((m) => updatedMap.get(m.task.id) ?? m),
        };
      });
      setXrayByMatter((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, updated] of updatedMap) {
          if (next[id]) {
            next[id] = { ...next[id], matter: updated };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      await Promise.all([
        touchedLocal ? loadBundle() : Promise.resolve(),
        touchedRemote ? desktopPeerRefreshRef.current() : Promise.resolve(),
      ]);
      showDotWhisper(
        ids.length === 1
          ? tr("任务已完成", "Task completed")
          : tr("已确认完成 {count} 项定时结果", "Marked {count} scheduled results complete", { count: ids.length }),
      );
      const currentId = xrayMatterId ?? selectedTaskId;
      if (currentId && updatedMap.has(currentId)) {
        await loadMatterXray(currentId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [dismissPetBubbles, loadBundle, loadMatterXray, matterRpcForTask, resolveTaskRemoteTarget, selectedTaskId, showDotWhisper, tr, xrayMatterId]);

  const pendingAbnormalExitRecovery = bundle?.abnormalExitRecovery ?? null;
  const abnormalExitRecoveryOpen = Boolean(
    pendingAbnormalExitRecovery
    && pendingAbnormalExitRecovery.items.length > 0
    && !showOrgOnboarding
    && !showFirstAgentOnboarding
    && locallyHiddenRecoveryId !== pendingAbnormalExitRecovery.recoveryId,
  );

  useEffect(() => {
    setAbnormalExitRecoveryFailures([]);
  }, [pendingAbnormalExitRecovery?.recoveryId]);

  const handleResumeAbnormalExitRecovery = useCallback(async (selectedItemIds: string[]) => {
    const recovery = bundle?.abnormalExitRecovery;
    if (!recovery || abnormalExitRecoveryBusy || selectedItemIds.length === 0) return;
    setAbnormalExitRecoveryBusy(true);
    setAbnormalExitRecoveryFailures([]);
    try {
      const result = await workspaceRpc<AbnormalExitRecoveryResumeResult>("abnormal_exit_recovery_resume", {
        recoveryId: recovery.recoveryId,
        itemIds: selectedItemIds,
      });
      setBundle((prev) => (prev ? { ...prev, abnormalExitRecovery: result.remainingRecovery } : prev));
      setAbnormalExitRecoveryFailures(result.failed);
      await loadBundle();
      if (xrayMatterId) {
        await loadMatterXray(xrayMatterId);
      }
      if (result.failed.length === 0) {
        showDotWhisper(formatAbnormalExitResumeWhisper(result.resumedIds.length, result.skippedIds.length));
      } else if (result.resumedIds.length > 0) {
        showDotWhisper(tr("已恢复 {resumed} 个任务，另有 {failed} 个失败", "Resumed {resumed} tasks ({failed} failed)", { resumed: result.resumedIds.length, failed: result.failed.length }));
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setAbnormalExitRecoveryBusy(false);
    }
  }, [abnormalExitRecoveryBusy, bundle?.abnormalExitRecovery, loadBundle, loadMatterXray, showDotWhisper, tr, xrayMatterId]);

  const handleDismissAbnormalExitRecovery = useCallback(async () => {
    const recovery = bundle?.abnormalExitRecovery;
    if (!recovery || abnormalExitRecoveryBusy) return;
    setAbnormalExitRecoveryBusy(true);
    try {
      await workspaceRpc("abnormal_exit_recovery_dismiss", { recoveryId: recovery.recoveryId });
      setBundle((prev) => (prev ? { ...prev, abnormalExitRecovery: null } : prev));
      setAbnormalExitRecoveryFailures([]);
      showDotWhisper(tr("已暂存，可随时在对应任务中手动继续", "Saved for later; resume manually from each task anytime"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setAbnormalExitRecoveryBusy(false);
    }
  }, [abnormalExitRecoveryBusy, bundle?.abnormalExitRecovery, showDotWhisper, tr]);

  const handleInspectAbnormalExitItem = useCallback(async (item: AbnormalExitRecoveryItem) => {
    const recovery = bundle?.abnormalExitRecovery;
    if (recovery) {
      setLocallyHiddenRecoveryId(recovery.recoveryId);
    }
    if (item.orgId && item.orgId !== activeOrgId) {
      await handleSelectOrg(item.orgId);
    }
    if (item.kind === "matter" && item.rootTaskId) {
      await focusMatterById(item.rootTaskId);
      return;
    }
    setPartnerConfigMode(null);
    setChannelId(item.channelId);
    setSection("chat");
    await loadBundle(item.channelId, item.orgId);
  }, [activeOrgId, bundle?.abnormalExitRecovery, focusMatterById, handleSelectOrg, loadBundle, setChannelId, setSection]);

  const effectiveUpdateState = liveUpdateState ?? bundle?.updateState ?? null;
  const {
    appUpdate: startupAppUpdate,
    appUpdateBusy: startupAppUpdateBusy,
    applyAppUpdate: handleApplyStartupAppUpdate,
    dismissAppUpdate: handleDismissStartupAppUpdate,
  } = useStartupAppUpdate();

  useEffect(() => {
    if (bundle?.updateState !== undefined) {
      setLiveUpdateState(bundle.updateState ?? null);
    }
  }, [bundle?.updateState]);

  const handleToggleUpdateDrain = useCallback(async (enabled: boolean) => {
    if (updateBannerBusy) return;
    setUpdateBannerBusy("drain");
    try {
      const next = await workspaceRpc<UpdateStateSnapshot>("update_set_drain_mode", { enabled });
      setLiveUpdateState(next);
      showDotWhisper(
        enabled
          ? tr("已开启空闲自动更新，当前任务结束后将自动切换", "Auto-update when idle enabled; will switch after active tasks finish")
          : tr("已取消等待自动更新", "Cancelled waiting for auto-update"),
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setUpdateBannerBusy(null);
    }
  }, [showDotWhisper, tr, updateBannerBusy]);

  const handleApplyStagedUpdateNow = useCallback(async () => {
    if (updateBannerBusy) return;
    setUpdateBannerBusy("apply");
    try {
      await workspaceRpc("update_apply_now", { mode: "auto" });
      showDotWhisper(tr("正在平滑切换至新版本…", "Switching smoothly to the new version…"));
    } catch (failure) {
      setError(errorText(failure));
      setUpdateBannerBusy(null);
    }
  }, [showDotWhisper, tr, updateBannerBusy]);

  const handleEmergencyStopSpacePeer = useCallback(async (spaceKey?: string) => {
    if (spacePeerStopBusy) return;
    setSpacePeerStopBusy(true);
    try {
      await workspaceRpc("space_peer_emergency_stop", {
        ...(spaceKey ? { spaceKey } : {}),
        disableRemoteExec: true,
      });
      await loadBundle(channelId, activeOrgId ?? undefined, { silent: true });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSpacePeerStopBusy(false);
    }
  }, [activeOrgId, channelId, loadBundle, spacePeerStopBusy]);

  const handleDismissStagedUpdate = useCallback(async () => {
    if (updateBannerBusy) return;
    setUpdateBannerBusy("dismiss");
    try {
      const next = await workspaceRpc<UpdateStateSnapshot>("staged_update_dismiss", {});
      setLiveUpdateState(next);
      setBundle((prev) => (prev ? { ...prev, updateState: next } : prev));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setUpdateBannerBusy(null);
    }
  }, [updateBannerBusy]);

  const handleArchiveChannel = async (ch: Channel) => {
    try {
      await workspaceRpc("channel_update", { id: ch.id, archived: true });
      let nextChannelId = channelId;
      if (channelId === ch.id) {
        const remaining = (bundle?.channels ?? []).filter((c) => c.id !== ch.id && !c.archived && c.kind === "direct");
        const targetAgent = (ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined)
          ?? bundle?.agents.find((a) => !a.archived);
        const fallback = (targetAgent ? findCanonicalDirectChannel(remaining, targetAgent.id) : undefined)
          ?? remaining[0];
        if (fallback) {
          nextChannelId = fallback.id;
          setChannelId(fallback.id);
        } else if (targetAgent) {
          nextChannelId = await ensureDirectChannel(targetAgent);
        }
      }
      await loadBundle(nextChannelId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  // --- Modal Openers ---

  const openCreatePartner = () => {
    setChiefPopoverOpen(false);
    setModal("create-partner");
  };

  const closeNewTaskModal = useCallback(() => {
    if (submittingTask || taskModalClosing) return;
    taskModalToolView.current = null;
    composerDraftCache.flush();
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
    const reducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setPendingSplitCleanup(null);
      setModal((current) => (current === "task" ? null : current));
      return;
    }
    setTaskModalClosing(true);
    taskModalCloseTimerRef.current = window.setTimeout(() => {
      taskModalCloseTimerRef.current = null;
      setPendingSplitCleanup(null);
      setModal((current) => (current === "task" ? null : current));
      setTaskModalClosing(false);
    }, 155);
  }, [submittingTask, taskModalClosing]);

  const projects = useMemo(() => bundle?.projects ?? [], [bundle?.projects]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects]);
  const activeProjectIds = useMemo(() => activeProjects.map((p) => p.id), [activeProjects]);

  const handleBootstrapProject = useCallback(async (project: TaskProject) => {
    try {
      const created = await workspaceRpc<MatterSummary>("project_bootstrap_task", {
        projectId: project.id,
      });
      await loadBundle();
      setTaskProjectFilter(project.id);
      setTaskAgentFilter("all");
      setProjectWikiActive(false);
      setProjectShortcutsActive(false);
      setProjectSkillsActive(false);
      if (created?.task?.id) {
        setSelectedTaskId(created.task.id);
        setXrayMatterId(created.task.id);
        void loadMatterXray(created.task.id);
      }
      setTasksRailRevealSeq((n) => n + 1);
      setSection("tasks");
      showDotWhisper(tr("已发起「{name}」AI 初始化任务", "Started AI initialization task for \"{name}\"", { name: project.name }));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, loadMatterXray, setSection, showDotWhisper, tr]);

  const handleSaveProject = useCallback(async (
    input: TaskProjectInput,
    options?: { runBootstrap?: boolean },
  ) => {
    try {
      const saved = await workspaceRpc<TaskProject>("project_upsert", {
        ...input,
        ...(activeOrgId && !input.orgId ? { orgId: activeOrgId } : {}),
      });
      if (!input.id) {
        const assignMatterId = projectModal?.mode === "create" ? projectModal.assignMatterId : undefined;
        let assignedExistingMatter = false;
        if (assignMatterId) {
          try {
            await workspaceRpc<MatterSummary>("matter_set_project", {
              taskId: assignMatterId,
              projectId: saved.id,
            });
            assignedExistingMatter = true;
          } catch {
            // Keep project creation successful even if the source task no longer exists.
          }
        }
        let bootstrapFailure = "";
        if (options?.runBootstrap) {
          try {
            const created = await workspaceRpc<MatterSummary>("project_bootstrap_task", {
              projectId: saved.id,
            });
            await loadBundle();
            setTaskProjectFilter(saved.id);
            setTaskAgentFilter("all");
            setProjectWikiActive(false);
            setProjectShortcutsActive(false);
            setProjectSkillsActive(false);
            setSelectedExternalTaskItemId(null);
            if (created?.task?.id) {
              setSelectedTaskId(created.task.id);
              setXrayMatterId(created.task.id);
              void loadMatterXray(created.task.id);
            } else {
              setSelectedTaskId(null);
              setXrayMatterId(null);
            }
            setTasksRailRevealSeq((n) => n + 1);
            setSection("tasks");
            showDotWhisper(
              assignedExistingMatter
                ? tr("已创建项目「{name}」，移入任务并启动 AI 初始化", "Created project \"{name}\", moved task, and started AI initialization", { name: saved.name })
                : tr("已创建项目「{name}」并启动 AI 初始化任务", "Created project \"{name}\" and started AI initialization", { name: saved.name }),
            );
            return;
          } catch (bootstrapErr) {
            bootstrapFailure = errorText(bootstrapErr);
          }
        }
        await loadBundle();
        setTaskProjectFilter(saved.id);
        setTaskAgentFilter("all");
        setProjectWikiActive(false);
        setProjectShortcutsActive(false);
        setProjectSkillsActive(false);
        if (assignedExistingMatter && assignMatterId) {
          setSelectedTaskId(assignMatterId);
          setXrayMatterId(assignMatterId);
          void loadMatterXray(assignMatterId);
        } else {
          setSelectedTaskId(null);
          setXrayMatterId(null);
        }
        setSection("tasks");
        if (bootstrapFailure) {
          setError(tr("项目「{name}」已创建，但启动 AI 初始化失败：{reason}", "Created project \"{name}\", but failed to start AI initialization: {reason}", { name: saved.name, reason: bootstrapFailure }));
        } else {
          showDotWhisper(
            assignedExistingMatter
              ? tr("已创建项目「{name}」并移入该任务", "Created project \"{name}\" and moved task", { name: saved.name })
              : tr("已创建项目「{name}」，已初始化 AGENTS.md", "Created project \"{name}\" and initialized AGENTS.md", { name: saved.name }),
          );
        }
      } else {
        await loadBundle();
        showDotWhisper(tr("已保存项目「{name}」", "Saved project \"{name}\"", { name: saved.name }));
      }
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  }, [activeOrgId, loadBundle, loadMatterXray, projectModal, setSection, showDotWhisper, tr]);

  const handleReorderProjects = useCallback((nextIds: string[]) => {
    const seq = ++projectReorderSeqRef.current;
    bundleSyncEpochRef.current += 1;
    setBundle((prev) => {
      if (!prev) return prev;
      const existingProjects = prev.projects ?? [];
      const byId = new Map(existingProjects.map((p) => [p.id, p]));
      const nextActive: TaskProject[] = [];
      const seen = new Set<string>();
      for (const id of nextIds) {
        const found = byId.get(id);
        if (found && !found.archived) {
          seen.add(id);
          nextActive.push(found);
        }
      }
      for (const p of existingProjects) {
        if (!p.archived && !seen.has(p.id)) nextActive.push(p);
      }
      const archived = existingProjects.filter((p) => p.archived);
      return {
        ...prev,
        projects: [...nextActive.map((p, idx) => ({ ...p, sortOrder: idx })), ...archived],
      };
    });
    void workspaceRpc<TaskProject[]>("projects_reorder", {
      projectIds: nextIds,
      ...(activeOrgId ? { orgId: activeOrgId } : {}),
    })
      .then((reordered) => {
        if (seq !== projectReorderSeqRef.current) return;
        setBundle((prev) => (prev ? { ...prev, projects: reordered } : prev));
      })
      .catch((failure) => {
        if (seq !== projectReorderSeqRef.current) return;
        setError(errorText(failure));
        void loadBundle();
      });
  }, [activeOrgId, loadBundle]);

  const projectDrag = usePartnerListDragReorder({
    orderedIds: activeProjectIds,
    enabled: activeProjects.length > 1,
    onReorder: handleReorderProjects,
  });

  const handleToggleProjectArchived = useCallback(async (project: TaskProject) => {
    try {
      const nextArchived = !project.archived;
      await workspaceRpc<TaskProject>("project_set_archived", {
        projectId: project.id,
        archived: nextArchived,
      });
      await loadBundle();
      showDotWhisper(
        nextArchived
          ? tr("已归档项目「{name}」", "Archived project \"{name}\"", { name: project.name })
          : tr("已恢复项目「{name}」", "Restored project \"{name}\"", { name: project.name }),
      );
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, showDotWhisper, tr]);

  const handleDeleteProject = useCallback(async (project: TaskProject) => {
    try {
      await workspaceRpc("project_delete", { projectId: project.id });
      if (taskProjectFilter === project.id) {
        setTaskProjectFilter("all");
        setProjectWikiActive(false);
        setProjectShortcutsActive(false);
        setProjectSkillsActive(false);
        setWikiRevealRequest(null);
      }
      await loadBundle();
      showDotWhisper(tr("已删除项目「{name}」，原有任务已保留", "Deleted project \"{name}\". Existing tasks were kept", { name: project.name }));
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  }, [loadBundle, showDotWhisper, taskProjectFilter, tr]);

  const handleRenameMatter = useCallback(async (matterId: string, nextTitle: string) => {
    const cleanTitle = nextTitle.trim();
    if (!cleanTitle) return;
    const existingMatter = matters.find((m) => m.task.id === matterId);
    if (existingMatter && existingMatter.task.title === cleanTitle) return;
    try {
      const updated = await matterRpcForTask<MatterSummary>(matterId, "matter_rename", {
        taskId: matterId,
        title: cleanTitle,
      });
      setBundle((prev) => {
        if (!prev?.matters) return prev;
        return {
          ...prev,
          matters: prev.matters.map((m) => (m.task.id === updated.task.id ? updated : m)),
        };
      });
      setXrayByMatter((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const key of [matterId, updated.task.id]) {
          const existing = next[key];
          if (existing) {
            next[key] = { ...existing, matter: updated };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      await refreshAfterMatterMutation(matterId, { silent: true });
      showDotWhisper(tr("已更新任务标题", "Task title updated"));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [matterRpcForTask, matters, refreshAfterMatterMutation, showDotWhisper, tr]);

  const handleMoveMatterToProject = useCallback(async (matterId: string, projectId: string | null) => {
    const nextProjectId = normalizeTaskProjectId(projectId);
    const existingMatter = matters.find((m) => m.task.id === matterId);
    if (existingMatter && isSameTaskProject(existingMatter.task.projectId, nextProjectId)) {
      return;
    }
    try {
      await matterRpcForTask<MatterSummary>(matterId, "matter_set_project", {
        taskId: matterId,
        projectId: nextProjectId,
      });
      await refreshAfterMatterMutation(matterId);
      if (xrayMatterId === matterId || sidebarTaskId === matterId || selectedTaskId === matterId) {
        await loadMatterXray(matterId);
      }
      const remoteTarget = resolveTaskRemoteTarget(matterId);
      const peerProjects = remoteTarget ? desktopPeerBundles.byDeviceId[remoteTarget.deviceId]?.projects : undefined;
      const targetName = nextProjectId
        ? (peerProjects?.find((p) => p.id === nextProjectId)?.name
          ?? projects.find((p) => p.id === nextProjectId)?.name)
        : undefined;
      showDotWhisper(
        targetName
          ? tr("已移入项目「{name}」", "Moved to project \"{name}\"", { name: targetName })
          : tr("已移至「未分类」", "Moved to Unassigned"),
      );
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [desktopPeerBundles.byDeviceId, loadMatterXray, matterRpcForTask, matters, projects, refreshAfterMatterMutation, resolveTaskRemoteTarget, selectedTaskId, showDotWhisper, sidebarTaskId, tr, xrayMatterId]);

  const showUnifiedSidebarTree = isUnifiedDesktopShell
    && !showFirstAgentOnboarding
    && activeAgents.length > 0;

  const taskProjectDrag = useTaskProjectDrag({
    enabled: (section === "tasks" || showUnifiedSidebarTree) && activeProjects.length > 0,
    onDropTaskOnProject: (matterId, targetProjectId) => {
      void handleMoveMatterToProject(matterId, targetProjectId);
    },
  });

  const openNewTaskModal = (
    assigneeId?: string,
    initialText?: string,
    explicitProjectId?: string,
    options?: {
      attachments?: readonly Artifact[];
      sourceMatterId?: string;
      sourceDriftId?: string;
      preferAutoProjectWhenUnset?: boolean;
      toolView?: ToolView | null;
      preserveExistingDraft?: boolean;
      overrideAgents?: readonly AgentProfile[];
    },
  ) => {
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
    taskModalToolView.current = options?.toolView ?? null;
    setTaskModalClosing(false);
    setTaskModalIntent("task");
    setTaskModalSourceContext("");
    setPendingSplitCleanup(
      options?.sourceMatterId && options?.sourceDriftId
        ? { matterId: options.sourceMatterId, driftId: options.sourceDriftId }
        : null,
    );
    const carriedAttachments: AgentDraftAttachment[] = (options?.attachments ?? [])
      .slice(0, 6)
      .map((art) => ({
        id: art.id,
        name: art.name,
        type: art.mimeType,
        size: art.size,
        artifactId: art.id,
      }));
    const newTaskKey = newTaskDraftKey("task");
    const hasIncomingPrefill =
      (typeof initialText === "string" && initialText.trim().length > 0) || carriedAttachments.length > 0;
    if (hasIncomingPrefill) {
      composerDraftCache.update(
        newTaskKey,
        (current) => {
          const incomingText = typeof initialText === "string" ? initialText : "";
          const nextText = options?.preserveExistingDraft && current.text.trim() && incomingText.trim()
            ? (current.text.includes(incomingText.trim())
                ? current.text
                : `${current.text.trimEnd()}\n\n${incomingText}`)
            : (typeof initialText === "string" ? initialText : current.text);
          const nextAttachments = options?.preserveExistingDraft && carriedAttachments.length === 0
            ? current.attachments
            : carriedAttachments;
          return {
            ...current,
            text: nextText,
            attachments: nextAttachments,
            requestId: crypto.randomUUID(),
          };
        },
        { immediate: true },
      );
    }
    const candidateAgents = options?.overrideAgents
      ? options.overrideAgents.filter((a) => !a.archived)
      : activeAgents;
    const resumingSavedDraft = !hasIncomingPrefill && composerDraftCache.hasNonEmpty(newTaskKey);
    const savedMeta = resumingSavedDraft ? composerDraftCache.loadNewTaskMeta() : null;
    const savedProjectValid = savedMeta?.projectId !== undefined && (
      savedMeta.projectId === ""
      || (savedMeta.projectId === "auto" && activeProjects.length > 0)
      || activeProjects.some((p) => p.id === savedMeta.projectId)
    );

    const matchedExplicitProject = explicitProjectId
      ? activeProjects.find(
          (p) => p.id === explicitProjectId || p.slug === explicitProjectId || p.name === explicitProjectId,
        )
      : undefined;
    const inheritedProjectId = matchedExplicitProject
      ? matchedExplicitProject.id
      : explicitProjectId !== undefined
        ? (explicitProjectId === "" ? "" : (activeProjects.length > 0 ? "auto" : ""))
        : savedProjectValid && savedMeta?.projectId !== undefined
          ? savedMeta.projectId
          : options?.preferAutoProjectWhenUnset
            ? (activeProjects.length > 0 ? "auto" : "")
            : (section === "tasks" && taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"
              && activeProjects.some((p) => p.id === taskProjectFilter))
              ? taskProjectFilter
              : (activeProjects.length > 0 ? "auto" : "");
    setTaskProjectId(inheritedProjectId);
    const resolvedAssignee = assigneeId
      ? resolveAgentRef(candidateAgents, assigneeId)
      : undefined;
    const defaultChiefId = (findChiefOfStaffAgent(candidateAgents, bundle?.secretaryAgentId) ?? secretaryAgent)?.id;
    if (resolvedAssignee && resolvedAssignee.id !== defaultChiefId) {
      const mentionPrefix = `@${resolvedAssignee.name} `;
      composerDraftCache.update(
        newTaskKey,
        (current) => {
          const leading = extractLeadingMentionTokens(current.text, candidateAgents);
          const alreadyAddressed = leading.some((token) => resolveMentionToken(candidateAgents, token)?.id === resolvedAssignee.id);
          if (alreadyAddressed) return current;
          const nextText = current.text.trim()
            ? `${mentionPrefix}${current.text.trimStart()}`
            : mentionPrefix;
          return {
            ...current,
            text: nextText,
            requestId: crypto.randomUUID(),
          };
        },
        { immediate: true },
      );
    }
    setNewTaskSafetyOverride(resumingSavedDraft ? (savedMeta?.safetyOverride ?? null) : null);
    setSubmittingTask(false);
    setModal("task");
  };

  const createToolTask = (
    tool: ToolRegistryRecord, viewKey: string, agentId?: string, context?: ToolViewContext,
  ) => {
    if (!toolView || toolView.toolId !== tool.id || toolView.viewKey !== viewKey) return;
    if (context) {
      const reference = formatToolTaskReference({ toolId: tool.id, toolTitle: tool.title, context, isEnglish: locale === "en-US" });
      composerDraftCache.update(newTaskDraftKey("task"), appendToolReference(reference), { immediate: true });
    }
    openNewTaskModal(agentId, undefined, undefined, { toolView });
  };

  const openNewMicroToolTask = (seed?: {
    brief?: string;
    sourceContext?: string;
    authorAgentId?: string;
  }) => {
    if (activeAgents.length === 0) {
      showDotWhisper(tr("请先添加一位伙伴，才能帮你制作小工具", "Add a Partner first so they can build a Micro-Tool for you"));
      return;
    }
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
    setTaskModalClosing(false);
    taskModalToolView.current = null;
    setTaskModalIntent("micro_tool");
    setTaskModalSourceContext(seed?.sourceContext?.trim() ?? "");
    setTaskProjectId("");
    const trimmedBrief = seed?.brief?.trim() ?? "";
    if (trimmedBrief) {
      composerDraftCache.set(
        newTaskDraftKey("micro_tool"),
        {
          ...emptyAgentDraft(),
          text: trimmedBrief,
          requestId: crypto.randomUUID(),
        },
        { immediate: true },
      );
    }
    setNewTaskSafetyOverride(null);
    setSubmittingTask(false);
    setModal("task");
  };

  const openNewScheduleModal = (agentId?: string, initialText = "", explicitProjectId?: string) => {
    setToolScheduleDraft(null);
    schedDrafts.current.clear();
    setViewScheduleHistory(false);
    setEditingScheduleId(null);
    setSchedTitle("");
    setSchedText(initialText);
    setSchedTiming(defaultScheduleDraftTiming());
    setSchedProjectId(explicitProjectId ?? "");
    setSchedRuntimeProviderId("");
    setSchedRuntimeModel("");
    setSchedReasoningEffort("");
    setSchedAgentId(agentId ?? secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");
    setSchedPlaybookId("");
    setSchedToolId("");
    setSchedToolDraft(initialToolDraft());
    setSchedVariables({});
    setSchedToolGateMode("always");
    setSchedNotifyBindingId("");
    setSchedNotifyChatId("");
    setSchedOnlyOnChange(false);
    setSchedShowMore(false);
    setModal("schedule");
  };

  const openScheduleFromPlaybook = (playbook: QuickAction, explicitProjectId?: string) => {
    const inheritedProjectId = explicitProjectId !== undefined
      ? explicitProjectId
      : (playbook.projectId && activeProjects.some((p) => p.id === playbook.projectId))
        ? playbook.projectId
        : "";
    openNewScheduleModal(secretaryAgent?.id ?? activeAgents[0]?.id, playbook.promptTemplate, inheritedProjectId);
    setSchedPlaybookId(playbook.id);
    setSchedTitle(playbook.title);
  };

  const openEditScheduleModal = (schedule: TaskSchedule, workspace: WorkspaceBundle | null = bundle) => {
    setToolScheduleDraft(null);
    schedDrafts.current.clear();
    setScheduleBase(schedule);
    setViewScheduleHistory(false);
    setEditingScheduleId(schedule.id);
    setSchedTitle(schedule.title);
    const text = scheduleEditText(schedule, workspace?.quickActions?.find(p => p.id === schedule.playbookId)?.promptTemplate);
    const agentId = secretaryAgent?.id ?? activeAgents[0]?.id ?? "";
    const toolDraft = initialToolDraft(workspace?.tools?.find(t => t.id === schedule.toolId), schedule.toolInputJson);
    setInitialScheduleFields({ text, agentId, tool: JSON.stringify(toolDraft) });
    setSchedText(text);
    setSchedTiming(scheduleToDraftTiming(schedule));
    setSchedProjectId(schedule.projectId ?? "");
    setSchedRuntimeProviderId(schedule.runtimeProviderId ?? "");
    setSchedRuntimeModel(schedule.runtimeModel ?? "");
    setSchedReasoningEffort(schedule.reasoningEffort ?? "");
    // A removed partner needs an explicit replacement. Never silently redirect a saved rule.
    setSchedAgentId(agentId);
    setSchedPlaybookId(schedule.playbookId ?? "");
    setSchedToolId(schedule.toolId ?? "");
    setSchedToolDraft(toolDraft);
    setSchedVariables(schedule.variableValues ?? {});
    setSchedToolGateMode(schedule.toolGateMode ?? "always");
    setSchedNotifyBindingId(schedule.notifyConnectorBindingId ?? "");
    setSchedNotifyChatId(schedule.notifyExternalChatId ?? "");
    setSchedOnlyOnChange(Boolean(schedule.onlyNotifyOnChange));
    setSchedShowMore(Boolean(schedule.setupRequired?.length || schedule.runtimeProviderId));
    setModal("schedule");
  };

  const prepareToolSchedule = (target: WorkspaceOpenTarget, selectedId?: string) => {
    if (!bundle || !target.toolSchedule) return;
    if (modal || submittingSchedule) {
      showWorkspaceNotice(tr("请先完成当前编辑，再从工具配置定时执行。", "Finish editing before scheduling from the tool."));
      return;
    }
    if (target.returnOrgId && target.returnOrgId !== bundle.activeOrgId) {
      setError(tr("请切回原工作区后从工具重试。", "Switch back to the original workspace and retry from the tool."));
      return;
    }
    const { toolId, input } = target.toolSchedule;
    const tool = bundle.tools?.find(t => t.id === toolId && t.enabled && t.sourceKind !== "builtin");
    if (!tool || !input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length) {
      setError(tr("工具或输入不可用，请从工具重新配置。", "Tool or input unavailable. Try again from the tool."));
      return;
    }
    const { active, choices } = toolScheduleOptions(bundle.schedules ?? [], bundle.activeOrgId, toolId, input);
    if (active) {
      openAutomationsNav({ ruleKey: formatAutomationRuleKey("schedule", active.id), viewMode: "tasks" });
      showWorkspaceNotice(tr("「{name}」已使用这份输入，当前已开启。", "{name} is already enabled for this input.", { name: active.title }));
      return;
    }
    if (!selectedId && choices.length > 1) {
      setScheduleChoice({ target: { ...target, returnOrgId: bundle.activeOrgId ?? undefined }, rules: choices });
      return;
    }
    const rule = selectedId ? choices.find(s => s.id === selectedId) : choices[0];
    if (selectedId && !rule) {
      setError(tr("规则已更改，请从工具重试。", "Rule changed. Try again from the tool."));
      return;
    }
    if (rule) {
      openEditScheduleModal(rule, bundle);
    } else {
      openNewScheduleModal(undefined, "", "");
      const reference = input.source ?? input.snapshot;
      const snapshot = typeof reference === "string" ? reference.trim().slice(0, 60) : "";
      setSchedTitle(snapshot ? tool.title + " · " + snapshot : tool.title);
      setSchedToolId(tool.id);
    }
    if (input.source && (!rule || rule.setupRequired?.includes("input"))) {
      setSchedToolGateMode("on_change");
      setSchedOnlyOnChange(true);
    }
    setToolScheduleDraft({ orgId: bundle.activeOrgId, revision: rule?.updatedAt });
    setSchedToolDraft(initialToolDraft(tool, JSON.stringify(input)));
  };

  const openEditWatcherModal = (watcher: FolderWatcher) => {
    setWatchBase(watcher);
    setEditingWatcherId(watcher.id);
    setWatchTitle(watcher.title);
    setWatchFolderPath(watcher.folderPath);
    setWatchExtensionsText(watcher.extensions.join(", "));
    setWatchRecursive(Boolean(watcher.recursive));
    setWatchGlobPattern(watcher.globPattern ?? "");
    setWatchPrompt(watcher.promptTemplate);
    setWatchPlaybookId(watcher.playbookId ?? "");
    setWatchToolId(watcher.toolId ?? "");
    setWatchToolGateMode(watcher.toolGateMode ?? "always");
    setWatchProjectId(watcher.projectId ?? "");
    setWatchRuntimeProviderId(watcher.runtimeProviderId ?? "");
    setWatchRuntimeModel(
      typeof watcher.runtimeOverride?.model === "string" ? watcher.runtimeOverride.model.trim() : "",
    );
    setWatchReasoningEffort(
      normalizeReasoningEffort(watcher.runtimeOverride?.reasoningEffort) ?? "",
    );
    const initialAgent = secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "";
    setOriginalWatchAgent(initialAgent);
    setWatchAgentId(initialAgent);
    setWatchNotifyBindingId(watcher.notifyConnectorBindingId ?? "");
    setWatchNotifyChatId(watcher.notifyExternalChatId ?? "");
    setWatchShowMore(false);
    setModal("watcher");
  };

  const openFineTuneAutomationDraft = (draft: AutomationDraft) => {
    const validProjectId = draft.projectId && projects.some((p) => p.id === draft.projectId)
      ? draft.projectId
      : "";
    const validAgentId = draft.targetAgentId && agentsById.has(draft.targetAgentId)
      ? draft.targetAgentId
      : (secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");

    if (draft.kind === "schedule" && draft.schedule) {
      const s = draft.schedule;
      const anchor = new Date(s.startsAt || Date.now() + 3_600_000);
      const pad2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, "0");
      setToolScheduleDraft(null);
      setEditingScheduleId(null);
      setSchedTitle(draft.title);
      setSchedText(s.text);
      setSchedTiming({
        cadence: s.cadence,
        timeOfDay: `${pad2(s.hour)}:${pad2(s.minute)}`,
        dateStr: formatLocalDateInput(anchor),
        weekday: s.weekdays?.[0] ?? anchor.getDay(),
      });
      setSchedProjectId(validProjectId);
      setSchedRuntimeProviderId("");
      setSchedRuntimeModel("");
      setSchedReasoningEffort("");
      setSchedAgentId(validAgentId);
      setSchedPlaybookId(draft.playbookId ?? "");
      setSchedToolId("");
      schedDrafts.current.clear();
      setSchedToolDraft(initialToolDraft());
      setSchedVariables({});
      setSchedToolGateMode("always");
      setSchedNotifyBindingId(draft.notifyConnectorBindingId ?? "");
      setSchedNotifyChatId(draft.notifyExternalChatId ?? "");
      setSchedOnlyOnChange(Boolean(s.onlyNotifyOnChange));
      setSchedShowMore(false);
      setModal("schedule");
      return;
    }

    if (draft.kind === "watcher" && draft.watcher) {
      const w = draft.watcher;
      setEditingWatcherId(null);
      setWatchTitle(draft.title);
      setWatchFolderPath(w.folderPath);
      setWatchExtensionsText(w.extensions.join(", "));
      setWatchRecursive(Boolean(w.recursive));
      setWatchGlobPattern(w.globPattern ?? "");
      setWatchPrompt(w.promptTemplate);
      setWatchPlaybookId(draft.playbookId ?? "");
      setWatchToolId("");
      setWatchProjectId(validProjectId);
      setWatchAgentId(validAgentId);
      setWatchNotifyBindingId(draft.notifyConnectorBindingId ?? "");
      setWatchNotifyChatId(draft.notifyExternalChatId ?? "");
      setWatchShowMore(false);
      setModal("watcher");
    }
  };

  const pickWatcherDirectory = async () => {
    if (pickingWatchDir) return;
    setPickingWatchDir(true);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择要自动监听的本地文件夹", "Choose a local folder to watch automatically"),
      });
      if (picked && picked.trim()) {
        setWatchFolderPath(picked.trim());
        if (!watchTitle.trim()) {
          const base = picked.trim().split(/[\\/]/).filter(Boolean).pop();
          if (base) setWatchTitle(tr("监听 {base}", "Watch {base}", { base }));
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPickingWatchDir(false);
    }
  };

  const handleScanWatcherNow = async (watcherId: string) => {
    try {
      const res = await workspaceRpc<{ triggered: number }>("watcher_scan_now", { watcherId });
      await loadBundle();
      showDotWhisper(
        res?.triggered
          ? tr("发现 {count} 个新文件并已派发处理", "Found {count} new files and dispatched for processing", { count: res.triggered })
          : tr("当前目录没有待处理的新文件", "No new files pending in this folder"),
      );
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleRunScheduleNow = async (
    scheduleId: string,
    opts?: { skipNavigate?: boolean },
  ): Promise<BackgroundTask | undefined> => {
    try {
      const created = await workspaceRpc<BackgroundTask>("schedule_run_now", { scheduleId });
      await loadBundle();
      if (created?.id && !opts?.skipNavigate) {
        openMatterXray(created.id);
      }
      return created;
    } catch (failure) {
      setError(errorText(failure));
      return undefined;
    }
  };

  const handleArchiveAgent = async (agentId: string) => {
    try {
      await workspaceRpc("agent_archive", { id: agentId, archived: true });
      if (partnerConfigMode?.mode === "edit" && partnerConfigMode.agentId === agentId) {
        closePartnerConfig();
      }
      const next = await loadBundle();
      if (next && currentChannel?.primaryAgentId === agentId) {
        const fallbackCh = resolveActiveDirectChannel(next.channels, "", next.agents);
        if (fallbackCh) {
          setChannelId(fallbackCh.id);
        } else {
          const nextActiveAgent = next.agents.find((a) => !a.archived);
          if (nextActiveAgent) {
            await ensureDirectChannel(nextActiveAgent);
          }
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  // --- Form Submissions ---

  const handleSavePartner = async ({ existing, draft }: PartnerSavePayload): Promise<AgentProfile | undefined> => {
    try {
      const saved = await workspaceRpc<AgentProfile>("agent_upsert", {
        ...(existing ? { id: existing.id, slug: existing.slug } : {}),
        ...(activeOrgId && !existing ? { orgId: activeOrgId } : {}),
        name: draft.name,
        description: draft.description,
        runtimeProviderId: draft.runtimeProviderId,
        ...(draft.runtimeOverride ? { runtimeOverride: draft.runtimeOverride } : {}),
        defaultCwd: draft.defaultCwd,
        workspacePolicy: draft.workspacePolicy,
        ...(draft.executionSafetyMode ? { executionSafetyMode: draft.executionSafetyMode } : {}),
        memoryMode: draft.memoryMode,
        systemPrompt: draft.systemPrompt,
        skillIds: draft.skillIds,
        extensionIds: draft.extensionIds,
        mcpPolicy: {
          ...(existing?.mcpPolicy ?? {
            artifacts: true,
            memoryRead: true,
            memoryWrite: true,
          }),
          ...draft.mcpPolicy,
        },
        avatar: {
          icon: existing?.avatar?.icon ?? "sparkles",
          ...(draft.avatarMofli?.skin?.colors?.body
            ? { color: draft.avatarMofli.skin.colors.body }
            : existing?.avatar?.color
              ? { color: existing.avatar.color }
              : {}),
          ...(draft.avatarMofli !== undefined ? { mofli: draft.avatarMofli } : {}),
        },
        ...(existing ? {
          maxConcurrency: existing.maxConcurrency,
        } : {}),
      });
      await loadBundle();
      return saved;
    } catch (failure) {
      setError(errorText(failure));
      return undefined;
    }
  };

  const submitTaskDraft = async (submission: AgentDraft) => {
    if (submittingTask) return;

    let activeCommand = submission.command ?? null;
    let activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, taskComposerSkills, taskSlashCommands);
      if (parsed?.kind === "builtin") {
        if (!parsed.body && submission.attachments.length === 0) {
          setTaskDraft((current) => ({
            ...current,
            text: "",
            command: {
              id: parsed.command.id,
              label: parsed.command.label,
              title: parsed.command.title,
              placeholderHint: parsed.command.placeholderHint,
              allowEmptyBody: parsed.command.allowEmptyBody,
            },
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        activeCommand = {
          id: parsed.command.id,
          label: parsed.command.label,
          title: parsed.command.title,
          placeholderHint: parsed.command.placeholderHint,
          allowEmptyBody: parsed.command.allowEmptyBody,
        };
        bodyText = parsed.body;
      } else if (parsed?.kind === "skill") {
        if (!activeSkills.some((s) => s.id === parsed.skill.id)) {
          activeSkills.push({
            id: parsed.skill.id,
            name: parsed.skill.name,
            description: parsed.skill.description,
          });
        }
        if (!parsed.body && submission.attachments.length === 0) {
          setTaskDraft((current) => ({
            ...current,
            text: "",
            skills: activeSkills,
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        bodyText = parsed.body;
      }
    }

    const composedText = composeComposerPrompt({
      text: prependDraftQuotesToText(bodyText, submission.quotes),
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
    });
    if (!composedText && submission.attachments.length === 0) return;

    const titleSource = bodyText.trim()
      || submission.attachments[0]?.name
      || submission.contextRefs?.[0]?.label
      || activeSkills[0]?.name
      || tr("新任务", "New Task");

    const isMicroToolTask = taskModalIntent === "micro_tool";
    const finalTitle = isMicroToolTask
      ? tr("制作小工具：{title}", "Build Micro-Tool: {title}", { title: deriveTaskTitleFromText(titleSource) })
      : deriveTaskTitleFromText(titleSource);
    const finalText = isMicroToolTask
      ? [
          "请严格遵循内置技能 `keyline-micro-tools`，制作、测试并安装一个独立的 Keyline 小工具。需要的文件、目录或其他输入由用户在工具中选择。", // i18n-audit-ignore (internal LLM prompt)
          "",
          `【工具需求】\n${composedText}`, // i18n-audit-ignore (internal LLM prompt)
          ...(taskModalSourceContext ? ["", `【参考上下文】\n${taskModalSourceContext}`] : []), // i18n-audit-ignore (internal LLM prompt)
        ].join("\n")
      : composedText;

    const originTool = taskModalToolView.current;
    const submittedIntent = taskModalIntent;
    const submittedDraftKey = newTaskDraftKey(submittedIntent);
    setSubmittingTask(true);
    try {
      const [attachments, message] = await Promise.all([
        encodeDraftAttachments(submission.attachments), newTaskContext.prepare(finalText),
      ]);
      const matterProjectId = isMicroToolTask ? "" : taskProjectId;
      const hasLeadingMention = extractLeadingMentionTokens(message, activeAgents).length > 0;
      const defaultChiefId = chiefAgent?.id ?? secretaryAgent?.id;
      const effectiveOwnerAgentId = hasLeadingMention ? undefined : defaultChiefId;
      const created = await workspaceRpc<MatterSummary>("matter_create", {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        ...(matterProjectId ? { projectId: matterProjectId } : {}),
        requestId: submission.requestId || crypto.randomUUID(),
        title: finalTitle,
        autoTitle: true,
        text: message,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(effectiveOwnerAgentId ? { ownerAgentId: effectiveOwnerAgentId } : {}),
        ...(newTaskSafetyOverride ? { executionSafetyMode: newTaskSafetyOverride } : {}),
        ...(newTaskRuntimeOverride?.runtimeProviderId ? { runtimeProviderId: newTaskRuntimeOverride.runtimeProviderId } : {}),
        ...(newTaskRuntimeOverride?.runtimeModel ? { runtimeModel: newTaskRuntimeOverride.runtimeModel } : {}),
        ...(newTaskRuntimeOverride?.reasoningEffort ? { reasoningEffort: newTaskRuntimeOverride.reasoningEffort } : {}),
      });
      if (taskModalCloseTimerRef.current !== null) {
        window.clearTimeout(taskModalCloseTimerRef.current);
        taskModalCloseTimerRef.current = null;
      }
      newTaskContext.reset();
      taskModalToolView.current = null;
      const splitCleanup = pendingSplitCleanup;
      setTaskModalClosing(false);
      setTaskModalIntent("task");
      setTaskModalSourceContext("");
      setPendingSplitCleanup(null);
      composerDraftCache.clear(submittedDraftKey);
      if (submittedIntent === "task") {
        composerDraftCache.clearNewTaskMeta();
      }
      setTaskProjectId("");
      setNewTaskSafetyOverride(null);
      setNewTaskRuntimeOverride(null);
      setModal(null);
      if (splitCleanup) {
        void workspaceRpc<MatterXray>("matter_ledger_patch", {
          threadPage: {},
          taskId: splitCleanup.matterId,
          patch: { clearScopeDrift: true },
        })
          .then((updatedXray) => {
            applyMatterUpdate(splitCleanup.matterId, updatedXray);
          })
          .catch(() => {});
      }
      if (!originTool) {
        await focusCreatedMatter(created);
      } else if (workspaceMountedRef.current && continuationOrg.current === activeOrgId) {
        setBundle(prev => prev && prev.activeOrgId === activeOrgId
          ? { ...prev, matters: upsertMatterSummary(prev.matters, created) } : prev);
        if (toolViewRef.current === originTool) {
          navigate({ type: "task", view: originTool, matterId: created.task.id });
          toolWorkbenchSession.showTask(originTool.toolId);
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingTask(false);
    }
  };

  const editingSchedule = editingScheduleId ? bundle?.schedules?.find(s => s.id === editingScheduleId) : undefined;
  const scheduleTimeValid = () => Boolean(schedTiming.timeOfDay)
    && (schedTiming.cadence !== "once" || Date.parse(`${schedTiming.dateStr}T${schedTiming.timeOfDay}`) > Date.now());
  const scheduleTimeHint = !schedTiming.timeOfDay ? tr("请选择执行时间", "Select a time")
    : tr("单次执行时间须晚于现在", "Select a future date and time");
  const schedTools = modal === "schedule" ? (bundle?.tools ?? []).filter(t => t.enabled && t.sourceKind !== "builtin") : [];
  const schedModel = modal === "schedule" ? scheduleEditorState({
    text: schedText, toolId: schedToolId, tool: schedTools.find(t => t.id === schedToolId),
    draft: schedToolDraft, variables: schedVariables,
    imported: toolScheduleDraft ? [...(editingSchedule?.setupRequired ?? []), "input"] : editingSchedule?.setupRequired,
  }) : null;
  const staysPaused = Boolean(toolScheduleDraft || (editingSchedule && !editingSchedule.enabled));
  // The editor can display defaults which the original rule deliberately did not
  // persist. A rename must not pin a partner, freeze a live shortcut or reset comparisons.
  const originalRule = modal === "schedule" && scheduleBase && scheduleBase.id === editingScheduleId
    && !scheduleBase.setupRequired?.length && !toolScheduleDraft ? scheduleBase : undefined;
  const sameTiming = originalRule && JSON.stringify(schedTiming) === JSON.stringify(scheduleToDraftTiming(originalRule));
  const sameTool = originalRule && schedToolId === (originalRule.toolId ?? "");
  const sameInput = sameTool && JSON.stringify(schedToolDraft) === initialScheduleFields.tool;
  const samePrompt = originalRule && schedText === initialScheduleFields.text && schedPlaybookId === (originalRule.playbookId ?? "")
    && JSON.stringify(schedVariables) === JSON.stringify(originalRule.variableValues ?? {});
  const unsavedSchedule = originalRule && (!sameTiming || !sameInput || !samePrompt || schedTitle !== originalRule.title
    || schedProjectId !== (originalRule.projectId ?? "") || schedAgentId !== initialScheduleFields.agentId
    || schedRuntimeProviderId !== (originalRule.runtimeProviderId ?? "")
    || schedRuntimeModel !== (originalRule.runtimeModel ?? "")
    || schedReasoningEffort !== (originalRule.reasoningEffort ?? "")
    || schedToolGateMode !== (originalRule.toolGateMode ?? "always") || schedOnlyOnChange !== !!originalRule.onlyNotifyOnChange
    || schedNotifyBindingId !== (originalRule.notifyConnectorBindingId ?? "") || schedNotifyChatId !== (originalRule.notifyExternalChatId ?? ""));
  const submitScheduleForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!schedModel || schedIssues.length || (editingScheduleId && !editingSchedule)) return;
    if (!scheduleTimeValid()) {
      setError(scheduleTimeHint);
      return;
    }
    const linkedToolTitle = schedToolId
      ? (bundle?.tools ?? []).find((t) => t.id === schedToolId)?.title
      : undefined;
    const effectiveTitle = deriveScheduleTitle(schedTitle, schedText, linkedToolTitle);
    if (!effectiveTitle || (!schedText.trim() && !schedToolId) || submittingSchedule) return;
    setSubmittingSchedule(true);
    try {
      const startsAt = computeStartsAtFromDraft(schedTiming);
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: schedProjectId || null,
        title: effectiveTitle,
        text: samePrompt ? originalRule.text : schedText.trim(),
        startsAt: sameTiming ? originalRule.startsAt : startsAt,
        timeZone: sameTiming ? originalRule.timeZone : timeZone,
        cadence: schedTiming.cadence,
        channelId: editingSchedule?.channelId ?? currentChannel?.id ?? DEFAULT_CHANNEL,
        playbookId: schedPlaybookId,
        useSavedPrompt: samePrompt ? originalRule.useSavedPrompt : true,
        variableValues: samePrompt ? originalRule.variableValues : schedModel.variableValues,
        setupRequired: originalRule ? originalRule.setupRequired : [],
        ...(toolScheduleDraft && (editingScheduleId ? { pausedRevision: toolScheduleDraft.revision } : { startPaused: true })),
        toolId: schedToolId,
        toolInputJson: sameInput ? originalRule.toolInputJson : schedModel.input,
        toolGateMode: sameTool && schedToolGateMode === (originalRule.toolGateMode ?? "always")
          ? originalRule.toolGateMode : schedToolId ? schedToolGateMode : "always",
        notifyConnectorBindingId: selectedSchedDestination?.id ?? "",
        notifyExternalChatId: schedNotifyBindingId ? schedNotifyChatId.trim() : "",
        onlyNotifyOnChange: schedOnlyOnChange,
        runtimeProviderId: schedRuntimeProviderId || null,
        runtimeModel: schedRuntimeProviderId && schedRuntimeModel.trim() ? schedRuntimeModel.trim() : null,
        reasoningEffort: schedRuntimeProviderId && schedReasoningEffort ? schedReasoningEffort : null,
      };
      const saved = editingScheduleId
        ? await workspaceRpc<TaskSchedule>("schedule_update", { scheduleId: editingScheduleId, editingBase:scheduleBase, ...payload })
        : await workspaceRpc<TaskSchedule>("schedule_create", { requestId: crypto.randomUUID(), ...payload });
      setEditingScheduleId(null);
      setModal(null);
      await loadBundle();
      const reveal = () => openAutomationsNav({ ruleKey: formatAutomationRuleKey("schedule", saved.id), viewMode: "tasks" });
      if (section === "automations" && (!editingScheduleId || editingSchedule?.setupRequired?.length)) reveal();
      const label = saved.enabled && saved.nextAt
        ? tr("已保存「{name}」 · 下次执行 {time}", "Saved {name} · Next run {time}", { name: saved.title, time: formatNextRunLabel(saved.nextAt) })
        : tr("已保存「{name}」，规则仍暂停", "Saved {name} · Still paused", { name: saved.title });
      showWorkspaceNotice(label, section === "automations" ? {} : { action: { label: tr("查看规则", "View rule"), onClick: reveal } });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingSchedule(false);
    }
  };

  const submitWatcherForm = async (event?: FormEvent) => {
    event?.preventDefault();
    const effectiveTitle = deriveWatcherTitle(watchTitle, watchFolderPath);
    if (!effectiveTitle || !watchFolderPath.trim() || submittingWatcher) return;
    setSubmittingWatcher(true);
    try {
      const extensions = watchExtensionsText
        .split(/[,，\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .map((s) => (s.startsWith(".") ? s : `.${s}`));
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: watchProjectId || null,
        title: effectiveTitle,
        folderPath: watchFolderPath.trim(),
        extensions,
        recursive: watchRecursive,
        globPattern: watchGlobPattern.trim(),
        promptTemplate: watchPrompt.trim(),
        playbookId: watchPlaybookId,
        toolId: watchToolId,
        toolGateMode: editingWatcherId && watchToolId===(watchBase?.toolId ?? "") && watchToolGateMode===(watchBase?.toolGateMode ?? "always")
          ? watchBase?.toolGateMode : watchToolId ? watchToolGateMode : "always",
        channelId: (editingWatcherId ? watchBase?.channelId : undefined) ?? currentChannel?.id ?? DEFAULT_CHANNEL,
        notifyConnectorBindingId: watchNotifyBindingId,
        notifyExternalChatId: watchNotifyBindingId && watchNotifyChatId.trim() ? watchNotifyChatId.trim() : "",
        runtimeProviderId: watchRuntimeProviderId.trim() || null,
        runtimeOverride: (watchRuntimeModel.trim() || watchReasoningEffort)
          ? {
              ...(watchRuntimeModel.trim() ? { model: watchRuntimeModel.trim() } : {}),
              ...(watchReasoningEffort ? { reasoningEffort: watchReasoningEffort } : {}),
            }
          : null,
      };
      if (editingWatcherId) {
        await workspaceRpc("watcher_update", { watcherId: editingWatcherId, editingBase:watchBase, ...payload });
      } else {
        await workspaceRpc("watcher_create", payload);
      }
      setEditingWatcherId(null);
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingWatcher(false);
    }
  };

  const normalizedQuery = convQuery.trim().toLowerCase();
  const topicChannels = useMemo(
    () => selectTopicChannels(bundle?.channels ?? [], agentsById, convQuery),
    [bundle?.channels, agentsById, convQuery],
  );
  const externalChannels = useMemo(
    () => selectExternalChannels(bundle?.channels ?? [], agentsById, convQuery),
    [bundle?.channels, agentsById, convQuery],
  );
  const externalChannelLinksById = useMemo(
    () => new Map((bundle?.externalChannelLinks ?? []).map((link) => [link.channelId, link])),
    [bundle?.externalChannelLinks],
  );
  const connectorPlatformsByKey = useMemo(
    () => new Map((bundle?.connectorPlatforms ?? []).map((meta) => [meta.platform, meta])),
    [bundle?.connectorPlatforms],
  );
  const connectionMeta = (id: ConnectorPlatform) => connectorPlatformsByKey.get(id);
  const pushEndpoints = (bundle?.endpoints ?? []).filter(ep => {
    const meta = connectionMeta(ep.platform);
    return ep.enabled && ep.status !== "disabled" && (meta?.canSendProactive ?? meta?.role === "im_chat");
  });
  const { watcherDialog, watcherActions } = useRepositoryWatcher({
    bundle, modal, setModal, projects, activeAgents, pushEndpoints, setError, loadBundle,
    channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
    openConnections: () => { setSettingsPage("connections"); setSection("settings"); },
  });
  const platformShort = (id: ConnectorPlatform) => getPlatformShortLabels(tr)[id] ?? connectionMeta(id)?.shortName ?? id;
  const formatChannelExternalBadge = useCallback(
    (channel: { id: string; title: string }) => {
      const link = externalChannelLinksById.get(channel.id);
      const meta = link ? connectorPlatformsByKey.get(link.platform) : undefined;
      return formatExternalChannelBadge(channel, link, meta);
    },
    [connectorPlatformsByKey, externalChannelLinksById, locale,providerEntries],
  );
  const externalChannelsByAgentId = useMemo(() => {
    const grouped = new Map<string, Channel[]>();
    for (const ch of externalChannels) {
      if (!ch.primaryAgentId) continue;
      const list = grouped.get(ch.primaryAgentId) ?? [];
      list.push(ch);
      grouped.set(ch.primaryAgentId, list);
    }
    return grouped;
  }, [externalChannels]);
  const currentExternalLink = currentChannel ? externalChannelLinksById.get(currentChannel.id) : undefined;
  const chatTurns = useMemo(
    () => chatNavigationTurns(snapshotRuns ?? [], messagesByRun, currentExternalLink),
    [snapshotRuns, messagesByRun, currentExternalLink, locale],
  );

  // In-stream multi-select mode for sharing direct / topic conversations
  const [chatShareSelectMode, setChatShareSelectMode] = useState(false);
  const [chatShareSelectedIds, setChatShareSelectedIds] = useState<string[]>([]);

  useEffect(() => {
    setChatShareSelectMode(false);
    setChatShareSelectedIds([]);
  }, [currentChannel?.id]);

  useEffect(() => {
    if (!chatShareSelectMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setChatShareSelectMode(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chatShareSelectMode]);

  const { allChatShareMsgIds, latestChatShareMsgIds } = useMemo(() => {
    const items: Array<{ msgId: string; isUser: boolean }> = [];
    for (const run of snapshotRuns ?? []) {
      const runMsgs = messagesByRun.get(run.id) ?? EMPTY_RUN_MESSAGES;
      for (const m of runMsgs) {
        if (m.role === "user") {
          items.push({ msgId: m.id, isUser: true });
        } else if (m.role === "assistant") {
          const visibleText = stripProactiveHints(m.text, run.status === "running");
          if (visibleText.trim() || m.attachments?.length) {
            items.push({ msgId: m.id, isUser: false });
          }
        }
      }
    }
    const allIds = items.map((x) => x.msgId);
    let lastUserIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.isUser) {
        lastUserIdx = i;
        break;
      }
    }
    const latestIds = lastUserIdx >= 0
      ? items.slice(lastUserIdx).map((x) => x.msgId)
      : allIds.slice(-2);
    return { allChatShareMsgIds: allIds, latestChatShareMsgIds: latestIds };
  }, [snapshotRuns, messagesByRun]);

  const chatShareSelectedIdSet = useMemo(() => new Set(chatShareSelectedIds), [chatShareSelectedIds]);
  const validChatShareSelectedCount = useMemo(
    () => allChatShareMsgIds.reduce((n, id) => n + (chatShareSelectedIdSet.has(id) ? 1 : 0), 0),
    [allChatShareMsgIds, chatShareSelectedIdSet],
  );

  const toggleChatShareMsgId = useCallback((msgId: string) => {
    setChatShareSelectedIds((prev) => (
      prev.includes(msgId) ? prev.filter((id) => id !== msgId) : [...prev, msgId]
    ));
  }, []);

  const enterChatShareSelectMode = useCallback(() => {
    const initial = allChatShareMsgIds.length <= 6
      ? allChatShareMsgIds
      : (latestChatShareMsgIds.length > 0 ? latestChatShareMsgIds : allChatShareMsgIds.slice(-2));
    setChatShareSelectedIds(initial);
    setChatShareSelectMode(true);
  }, [allChatShareMsgIds, latestChatShareMsgIds]);

  const confirmChatShareSelection = useCallback(() => {
    if (!currentChannel) return;
    const ordered = allChatShareMsgIds.filter((id) => chatShareSelectedIdSet.has(id));
    if (ordered.length === 0) return;
    setChatShareSelectMode(false);
    openShareViewModal({
      kind: "conversation",
      sourceType: "channel",
      channelId: currentChannel.id,
      defaultTitle: currentChannel.title || primaryAgent?.name || tr("对话分享", "Shared Conversation"),
      selectedMessageIds: ordered,
      onReselect: () => {
        setChatShareSelectedIds(ordered);
        setChatShareSelectMode(true);
      },
    });
  }, [currentChannel, allChatShareMsgIds, chatShareSelectedIdSet, openShareViewModal, primaryAgent?.name, tr]);

  const chatShareSelectProp = useMemo(
    () => (chatShareSelectMode
      ? {
          active: true,
          selectedIds: chatShareSelectedIdSet,
          onToggle: toggleChatShareMsgId,
        }
      : undefined),
    [chatShareSelectMode, chatShareSelectedIdSet, toggleChatShareMsgId],
  );
  const currentExternalHeaderBadge = useMemo(
    () => (currentChannel && isExternalChannel(currentChannel)
      ? formatChannelExternalBadge(currentChannel)
      : null),
    [currentChannel, formatChannelExternalBadge],
  );
  const canManualSendToExternal = Boolean(
    currentExternalLink
    && currentExternalHeaderBadge
    && connectionMeta(currentExternalLink.platform)?.role === "im_chat",
  );
  const currentExternalBotLabel = useMemo(() => {
    if (!currentExternalLink) return "";
    const matched = (bundle?.connectors ?? []).find((c) => c.endpoint.id === currentExternalLink.endpointId);
    return matched?.endpoint.externalActorName?.trim()
      || matched?.endpoint.label?.trim()
      || primaryAgent?.name
      || tr("机器人", "Bot");
  }, [bundle?.connectors, currentExternalLink, primaryAgent?.name, tr]);

  const handleRequestExternalSend = useCallback((payload: ExternalSendRequestPayload) => {
    setExternalSendError("");
    setPendingExternalSend(payload);
  }, []);

  const handleConfirmExternalSend = useCallback(async () => {
    if (!pendingExternalSend || sendingExternalMessage) return;
    const trimmed = pendingExternalSend.text.trim();
    if (!trimmed) {
      setExternalSendError(tr("发送内容不能为空。", "Message content cannot be empty."));
      return;
    }
    setSendingExternalMessage(true);
    setExternalSendError("");
    try {
      await workspaceRpc("connector_send_to_channel", {
        channelId: pendingExternalSend.channelId,
        text: trimmed,
      });
      const sentId = pendingExternalSend.messageId;
      setSentExternalMsgIds((prev) => ({ ...prev, [sentId]: true }));
      setPendingExternalSend(null);
    } catch (failure) {
      setExternalSendError(errorText(failure));
    } finally {
      setSendingExternalMessage(false);
    }
  }, [pendingExternalSend, sendingExternalMessage, tr]);
  const handleSendExternalReply = useCallback(async (text: string) => {
    if (!currentChannel || !isExternalChannel(currentChannel)) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    await workspaceRpc("connector_send_to_channel", {
      channelId: currentChannel.id,
      text: trimmed,
    });
    showWorkspaceNotice(tr("已发送到{platform}", "Sent to {platform}", {
      platform: currentExternalHeaderBadge?.platformLabel ?? tr("外部平台", "External Platform"),
    }));
    void loadBundle(currentChannel.id);
  }, [currentChannel, currentExternalHeaderBadge?.platformLabel, loadBundle, showWorkspaceNotice, tr]);
  const localTopicChannels = topicChannels;

  const directChatAgents = useMemo(() => {
    const list = (bundle?.agents ?? []).filter((a) => !a.archived);
    if (!normalizedQuery) return list;
    return list.filter((a) => (
      matchAgentMentionQuery(a, normalizedQuery) < Infinity
      || (externalChannelsByAgentId.get(a.id)?.length ?? 0) > 0
    ));
  }, [bundle?.agents, normalizedQuery, externalChannelsByAgentId]);

  const allExternalChannels = useMemo(
    () => selectExternalChannels(bundle?.channels ?? [], agentsById, ""),
    [bundle?.channels, agentsById],
  );
  hasExternalChannelsRef.current = allExternalChannels.length > 0;
  const chiefAgent = useMemo(
    () => findChiefOfStaffAgent(activeAgents, bundle?.secretaryAgentId),
    [activeAgents, bundle?.secretaryAgentId],
  );
  const specialistAgents = useMemo(
    () => (chiefAgent ? activeAgents.filter((ag) => ag.id !== chiefAgent.id) : []),
    [activeAgents, chiefAgent],
  );
  const effectiveLegacyChatCount = useMemo(() => {
    const bundleLegacyMeta = bundle as (WorkspaceBundle & {
      legacyMigratableChannelIds?: string[];
      legacyChatCount?: number;
    }) | null;
    const authoritativeLegacyIds = bundleLegacyMeta?.legacyMigratableChannelIds;
    const legacyUnmigratedLocalChats = (bundle?.channels ?? []).filter((ch) => {
      if (authoritativeLegacyIds) {
        return isLegacyMigratableChannel(
          ch as Channel & { hasUnmigratedRuns?: boolean },
          authoritativeLegacyIds,
        );
      }
      if (isSideChatChannelId(ch.id)) return false;
      return isLegacyMigratableChannel(ch as Channel & { hasUnmigratedRuns?: boolean });
    });
    return authoritativeLegacyIds
      ? legacyUnmigratedLocalChats.length
      : (typeof bundleLegacyMeta?.legacyChatCount === "number"
        ? bundleLegacyMeta.legacyChatCount
        : legacyUnmigratedLocalChats.length);
  }, [bundle]);
  const externalChannelIdSet = useMemo(
    () => new Set(allExternalChannels.map((ch) => ch.id)),
    [allExternalChannels],
  );
  const hasExternalUnread = useMemo(
    () => allExternalChannels.some((ch) => isExternalChannelUnread(ch)),
    [allExternalChannels],
  );

  useEffect(() => {
    setChiefPopoverOpen(false);
    setLegacyNoticeDismissed(false);
  }, [activeOrgId, computerMenu?.activeId]);

  useEffect(() => {
    setExtInputMode("collapsed");
  }, [currentChannel?.id, section, partnerConfigMode]);

  useEffect(() => {
    if (
      !bundle
      || showOrgOnboarding
      || showFirstAgentOnboarding
      || section !== "chat"
      || partnerConfigMode !== null
    ) {
      return;
    }
    if (allExternalChannels.length === 0) {
      setSection("tasks");
      return;
    }
    if (!currentChannel || !isExternalChannel(currentChannel)) {
      const firstExt = allExternalChannels[0];
      if (firstExt) setChannelId(firstExt.id);
    }
  }, [
    allExternalChannels,
    bundle,
    currentChannel,
    partnerConfigMode,
    section,
    setChannelId,
    setSection,
    showFirstAgentOnboarding,
    showOrgOnboarding,
  ]);

  const pendingCount = pendingApprovals.length;
  const seenNotifiedApprovalIdsRef = useRef<Set<string>>(new Set());
  const approvalsHydratedRef = useRef(false);

  const currentChannelApprovals = useMemo(
    () => selectChannelPendingApprovals(pendingApprovals, currentChannel?.id),
    [pendingApprovals, currentChannel?.id],
  );
  const visibleRemotePendingApprovals = useMemo(() => {
    if (remoteBlocked) return [];
    const remoteList = cloudStatus?.remotePendingApprovals;
    if (!Array.isArray(remoteList) || remoteList.length === 0) return [];
    const shownIds = new Set(currentChannelApprovals.map((ap) => ap.id));
    return remoteList.filter((ap) => !shownIds.has(ap.approvalId));
  }, [remoteBlocked, cloudStatus?.remotePendingApprovals, currentChannelApprovals]);
  const { secretGuidanceIdsByRun, legacySecretGuidanceApprovals } = useMemo(() => {
    const byRun = new Map<string, Set<string>>();
    const legacy: ApprovalRequest[] = [];
    for (const ap of currentChannelApprovals) {
      if (ap.actionKind !== "secret_input") continue;
      const msgId = typeof ap.detail?.guidanceMessageId === "string" && ap.detail.guidanceMessageId.trim()
        ? ap.detail.guidanceMessageId.trim()
        : undefined;
      if (msgId && ap.runId) {
        const set = byRun.get(ap.runId) ?? new Set<string>();
        set.add(msgId);
        byRun.set(ap.runId, set);
      } else if (ap.summary?.trim()) {
        legacy.push(ap);
      }
    }
    return { secretGuidanceIdsByRun: byRun, legacySecretGuidanceApprovals: legacy };
  }, [currentChannelApprovals]);
  const pendingChatApprovalsByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(pendingApprovals),
    [pendingApprovals],
  );
  const totalPendingChatApprovals = useMemo(() => {
    let total = 0;
    for (const count of pendingChatApprovalsByChannel.values()) total += count;
    return total;
  }, [pendingChatApprovalsByChannel]);

  const effectiveActiveAsyncCommands = useMemo(
    () => reconcileEffectiveActiveAsyncCommands({
      bundleCommands: bundle?.activeAsyncCommands,
      snapshotChannelId: bundle?.snapshot.channelId ?? currentChannel?.id,
      snapshotCommands: bundle?.snapshot.activeAsyncCommands,
    }),
    [bundle?.activeAsyncCommands, bundle?.snapshot.activeAsyncCommands, bundle?.snapshot.channelId, currentChannel?.id],
  );
  const currentChannelDirectAsyncCommands = useMemo(
    () => (currentChannel
      ? effectiveActiveAsyncCommands.filter((c) => !c.rootTaskId && c.channelId === currentChannel.id)
      : []),
    [currentChannel, effectiveActiveAsyncCommands],
  );
  const effectiveActiveAsyncSubagents = useMemo(
    () => reconcileEffectiveActiveAsyncSubagents({
      bundleSubagents: bundle?.activeAsyncSubagents,
      snapshotChannelId: bundle?.snapshot.channelId ?? currentChannel?.id,
      snapshotSubagents: bundle?.snapshot.activeAsyncSubagents,
    }),
    [bundle?.activeAsyncSubagents, bundle?.snapshot.activeAsyncSubagents, bundle?.snapshot.channelId, currentChannel?.id],
  );
  const currentChannelDirectAsyncSubagents = useMemo(
    () => (currentChannel
      ? effectiveActiveAsyncSubagents.filter((s) => !s.rootTaskId && s.channelId === currentChannel.id)
      : []),
    [currentChannel, effectiveActiveAsyncSubagents],
  );
  const effectiveActiveWakeupWatches = useMemo(
    () => reconcileEffectiveActiveWakeupWatches({
      bundleWatches: bundle?.activeWakeupWatches,
      snapshotChannelId: bundle?.snapshot.channelId ?? currentChannel?.id,
      snapshotWatches: bundle?.snapshot.activeWakeupWatches,
    }),
    [bundle?.activeWakeupWatches, bundle?.snapshot.activeWakeupWatches, bundle?.snapshot.channelId, currentChannel?.id],
  );
  const currentChannelDirectWakeupWatches = useMemo(
    () => (currentChannel
      ? effectiveActiveWakeupWatches.filter((w) => !w.rootTaskId && w.channelId === currentChannel.id)
      : []),
    [currentChannel, effectiveActiveWakeupWatches],
  );
  const effectiveLiveRuns = useMemo(
    () => reconcileEffectiveLiveRuns({
      liveRuns: bundle?.liveRuns,
      snapshotChannelId: bundle?.snapshot.channelId ?? currentChannel?.id,
      snapshotRuns: bundle?.snapshot.runs,
      fallbackAgentId: (primaryAgent ?? secretaryAgent)?.id,
    }),
    [bundle?.liveRuns, bundle?.snapshot.channelId, bundle?.snapshot.runs, currentChannel?.id, primaryAgent, secretaryAgent],
  );
  const partnersNavActivity = useMemo(
    () => summarizePartnersNavActivity({
      liveRuns: effectiveLiveRuns,
      activeAsyncCommands: effectiveActiveAsyncCommands,
      activeAsyncSubagents: effectiveActiveAsyncSubagents,
      pendingChatApprovalCount: totalPendingChatApprovals,
    }),
    [effectiveActiveAsyncCommands, effectiveActiveAsyncSubagents, effectiveLiveRuns, locale, totalPendingChatApprovals],
  );
  const effectiveActiveRunCounts = useMemo(() => {
    const baseByAgent = bundle?.activeRunCounts.byAgent ?? {};
    const byAgent: Record<string, number> = { ...baseByAgent };
    const fromLive: Record<string, number> = {};
    for (const run of effectiveLiveRuns) {
      fromLive[run.agentId] = (fromLive[run.agentId] ?? 0) + 1;
    }
    for (const [agId, count] of Object.entries(fromLive)) {
      byAgent[agId] = Math.max(byAgent[agId] ?? 0, count);
    }
    return {
      total: Math.max(bundle?.activeRunCounts.total ?? 0, effectiveLiveRuns.length),
      byAgent,
    };
  }, [bundle?.activeRunCounts, effectiveLiveRuns]);

  // Send native macOS / Desktop Pet notifications on newly arrived approvals without blocking workspace UI.
  useEffect(() => {
    const seen = seenNotifiedApprovalIdsRef.current;
    if (approvalsHydratedRef.current) {
      for (const ap of pendingApprovals) {
        if (seen.has(ap.id)) continue;
        const agent = agentsById.get(ap.agentId);
        const sideChatParentId = resolveApprovalSideChatParentTaskId(ap, sideChatChannelsById);
        const matterTitle = (ap.rootTaskId
          ? matters.find((m) => m.task.id === ap.rootTaskId)?.task.title?.trim()
          : undefined)
          || (sideChatParentId
            ? matters.find((m) => m.task.id === sideChatParentId)?.task.title?.trim()
            : undefined);
        const payload = buildApprovalNotificationPayload(ap, {
          agentName: agent?.name,
          matterTitle,
          channelsById: sideChatChannelsById,
        });
        void invoke("desktop_notify", payload).catch(() => {});
      }
    }
    for (const ap of pendingApprovals) {
      seen.add(ap.id);
    }
    if (bundle) {
      approvalsHydratedRef.current = true;
    }
  }, [agentsById, bundle, matters, pendingApprovals, sideChatChannelsById]);

  // Automatically clear matching Desktop Pet bubbles whenever the user actively views a task, chat, or browser tab in the focused workspace.
  useEffect(() => {
    if (!workspaceWindowFocused) return;
    if ((section === "tasks" || section === "automations") && (xrayMatterId || selectedTaskId)) {
      dismissPetBubbles({ taskId: xrayMatterId ?? selectedTaskId });
      return;
    }
    if (toolChatId) {
      dismissPetBubbles({ channelId: toolChatId });
      return;
    }
    if (section === "chat") {
      if (docSidebarOpen && workspaceSidebarTab === "tasks" && sidebarTaskId) {
        dismissPetBubbles({ taskId: sidebarTaskId });
      }
      if (docSidebarOpen && workspaceSidebarTab === "browser" && (preferredBrowserTabId || browserSnapshot?.activeTabId)) {
        dismissPetBubbles({ browserTabId: preferredBrowserTabId ?? browserSnapshot?.activeTabId ?? null });
      }
      if (channelId) {
        dismissPetBubbles({ channelId });
      }
    }
  }, [
    browserSnapshot?.activeTabId,
    channelId,
    dismissPetBubbles,
    docSidebarOpen,
    preferredBrowserTabId,
    section,
    selectedTaskId,
    sidebarTaskId,
    toolChatId,
    workspaceSidebarTab,
    workspaceWindowFocused,
    xrayMatterId,
  ]);

  const lastMarkedChannelViewRef = useRef<string>("");
  useEffect(() => {
    if (!workspaceWindowFocused) return;
    const viewedId = toolChatId ?? (section === "chat" && !partnerConfigMode && allExternalChannels.length > 0 ? (currentChannel?.id ?? channelId) : undefined);
    if (!viewedId) return;
    if (runningRun && bundle?.snapshot.channelId === viewedId) return;
    const viewedChannel = bundle?.channels.find((ch) => ch.id === viewedId);
    if (!viewedChannel?.lastReplyAt || viewedChannel.lastReplyAt <= (viewedChannel.lastViewedAt ?? 0)) return;
    const markKey = `${viewedChannel.id}:${viewedChannel.lastReplyAt}`;
    if (lastMarkedChannelViewRef.current === markKey) return;
    lastMarkedChannelViewRef.current = markKey;
    handleMarkChannelViewed(viewedChannel.id, viewedChannel.lastReplyAt);
  }, [
    allExternalChannels.length,
    bundle?.channels,
    bundle?.snapshot.channelId,
    channelId,
    currentChannel?.id,
    handleMarkChannelViewed,
    partnerConfigMode,
    runningRun,
    section,
    toolChatId,
    workspaceWindowFocused,
  ]);
  const inboxItems = bundle?.inbox ?? [];
  useEffect(() => {
    if (!selectedExternalTaskItemId) return;
    if (!inboxItems.some((item) => item.id === selectedExternalTaskItemId)) {
      setSelectedExternalTaskItemId(null);
    }
  }, [inboxItems, selectedExternalTaskItemId]);
  const tasksNavBadge = useMemo(
    () => computeTasksNavBadgeSummary(standardMatters, inboxItems, { excludeCollapsedAutomations: true }),
    [standardMatters, inboxItems],
  );
  const attentionCounts = formatTasksAttentionCounts(tasksNavBadge);
  const inboxPendingCount = useMemo(
    () => computeTasksNavBadgeSummary(standardMatters, inboxItems).total,
    [standardMatters, inboxItems],
  );
  const inboxUrgentCount = useMemo(
    () => inboxItems.filter(isActionableUrgentInboxItem).length,
    [inboxItems],
  );
  const channelDocs = bundle?.documents ?? [];
  const channelSharedArtifacts = useMemo<SharedArtifactItem[]>(() => {
    const seen = new Map<string, SharedArtifactItem>();
    const messages = bundle?.snapshot.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      const isUser = msg.role === "user";
      const senderAgent = !isUser && msg.senderAgentId ? agentsById.get(msg.senderAgentId) : undefined;
      const senderName = isUser ? tr("我", "Me") : (senderAgent?.name ?? primaryAgent?.name);
      for (const art of msg.attachments ?? []) {
        if (!seen.has(art.id)) {
          seen.set(art.id, {
            artifact: art,
            origin: isUser ? "user" : "agent",
            senderName,
            timestamp: art.createdAt || msg.createdAt,
          });
        }
      }
    }
    const runs = bundle?.snapshot.runs ?? [];
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i]!;
      const runAgent = run.agentId ? agentsById.get(run.agentId) : undefined;
      for (const art of run.artifacts ?? []) {
        if (!seen.has(art.id)) {
          seen.set(art.id, {
            artifact: art,
            origin: "agent",
            senderName: runAgent?.name ?? primaryAgent?.name,
            timestamp: art.createdAt || run.updatedAt || run.createdAt,
          });
        }
      }
    }
    return [...seen.values()].sort(
      (a, b) => (b.timestamp ?? b.artifact.createdAt) - (a.timestamp ?? a.artifact.createdAt),
    );
  }, [bundle?.snapshot.messages, bundle?.snapshot.runs, agentsById, primaryAgent?.name, tr]);
  const channelArtifacts = useMemo(
    () => channelSharedArtifacts.map((item) => item.artifact),
    [channelSharedArtifacts],
  );
  const workspaceRefreshToken = useMemo(() => {
    const runs = bundle?.snapshot.runs ?? [];
    const lastRun = runs[runs.length - 1];
    const settledAt = lastRun?.status === "running" ? 0 : (lastRun?.updatedAt ?? 0);
    return `${channelId}:${runs.length}:${lastRun?.status ?? ""}:${settledAt}:${channelDocs.length}`;
  }, [channelId, bundle?.snapshot.runs, channelDocs.length]);
  const browserOccluded = !!remoteAccess || commandPaletteOpen
    || chiefPopoverOpen
    || guideModalTab !== null
    || teamOpen || joinSpaceModal.open || marketplaceShareOpen || Boolean(marketplaceInspectTarget)
    || Boolean(modal)
    || runtimeInstallModalOpen
    || Boolean(pendingDeleteMatter)
    || Boolean(pendingExternalSend)
    || Boolean(playbookEditorDraft)
    || Boolean(activeMicroToolId)
    || Boolean(chatPreviewArtifact)
    || Boolean(chatPreviewToolImage)
    || chatComposerPreviewOpen
    || Boolean(editingOrg)
    || Boolean(projectModal)
    || Boolean(waitModalRequest)
    || abnormalExitRecoveryOpen;

  const externalPendingApprovalsCount = useMemo(() => {
    let total = 0;
    for (const [chId, count] of pendingChatApprovalsByChannel.entries()) {
      if (externalChannelIdSet.has(chId)) total += count;
    }
    return total;
  }, [externalChannelIdSet, pendingChatApprovalsByChannel]);
  const hasExternalRunning = useMemo(
    () => effectiveLiveRuns.some((r) => r.kind === "chat" && externalChannelIdSet.has(r.channelId)),
    [effectiveLiveRuns, externalChannelIdSet],
  );
  const externalRailPartition = useMemo(
    () => partitionExternalChannelsForRail({
      channels: externalChannels,
      pendingApprovalsByChannel: pendingChatApprovalsByChannel,
      platformFilter: extPlatformFilter,
      getPlatformInfo: (ch) => {
        const badge = formatChannelExternalBadge(ch);
        return { platformKey: badge.platformKey, platformLabel: badge.platformLabel };
      },
    }),
    [externalChannels, pendingChatApprovalsByChannel, extPlatformFilter, formatChannelExternalBadge],
  );
  useEffect(() => {
    if (extPlatformFilter === "all") return;
    if (!externalRailPartition.platformOptions.some((opt) => opt.key === extPlatformFilter)) {
      setExtPlatformFilter("all");
    }
  }, [extPlatformFilter, externalRailPartition.platformOptions]);

  const partnerSidebarOpen = false;

  const handleBindPartnerFilesTab = useCallback((
    tabId: string,
    filesState: SidebarTabFilesState,
    title: string | null,
  ) => {
    commitPartnerSidebarTabGroup((prev) => bindFilesStateToSidebarTab(prev, tabId, filesState, title));
  }, [commitPartnerSidebarTabGroup]);

  const handleQuoteSelectionToChat = useCallback((quote: {
    text: string;
    sourceLabel?: string;
    includeSourceInPrompt?: boolean;
  }) => {
    updateDraft((prev) => addAgentDraftQuote(prev, quote));
    setWorkspaceSidebarFullscreen(false);
    requestAnimationFrame(() => {
      applyPrefillFocusToComposer(composerRef.current, chatDraftStore.getSnapshot().text.length);
    });
  }, [chatDraftStore, updateDraft]);

  const partnerFilesExtension = useConversationFilesExtension({
    scope: "agent",
    agentId: primaryAgent?.id,
    artifacts: channelArtifacts,
    sharedArtifacts: channelSharedArtifacts,
    documents: channelDocs,
    activeDocId,
    docOpenSeq: sidebarDocOpenSeq,
    activeArtifact: activeSidebarArtifact,
    artifactOpenSeq: sidebarArtifactOpenSeq,
    agentsById,
    defaultChannelId: currentChannel?.id ?? DEFAULT_SECRETARY_CHANNEL_ID,
    refreshToken: workspaceRefreshToken,
    open: partnerSidebarOpen,
    active: partnerSidebarOpen && workspaceSidebarTab === "files",
    fullscreen: workspaceSidebarFullscreen,
    showDocs: true,
    onSelectDoc: (docId) => {
      setActiveDocId(docId);
      setActiveSidebarArtifact(null);
    },
    onSelectArtifact: (art) => {
      setActiveSidebarArtifact(art);
      if (art) setActiveDocId(null);
    },
    onDocumentChanged: async (saved) => {
      setActiveDocId(saved.id);
      await loadBundle();
    },
    onRefreshShared: () => {
      void loadBundle();
    },
    onOpenLink: openExternalLink,
    onQuoteSelection: handleQuoteSelectionToChat,
    onBindTabFilesState: handleBindPartnerFilesTab,
  });

  const partnerTasksExtension = usePartnerTasksExtension({
    agentId: primaryAgent?.id,
    matters,
    agentsById,
    activeTaskId: sidebarTaskId,
    taskOpenSeq: sidebarTaskOpenSeq,
    fullscreen: workspaceSidebarFullscreen,
    active: partnerSidebarOpen && workspaceSidebarTab === "tasks",
    onSelectTask: (nextTaskId) => {
      setSidebarTaskId(nextTaskId);
    },
    onOpenTaskInWorkbench: (taskId) => {
      setWorkspaceSidebarFullscreen(false);
      openMatterXray(taskId);
    },
    onRefreshTasks: () => {
      void loadBundle();
    },
    onCreateTask: (assigneeId) => openNewTaskModal(assigneeId),
    onDeleteTask: (matter) => setPendingDeleteMatter(matter),
  });

  const partnerMemoryExtension = usePartnerMemoryExtension({
    agent: primaryAgent,
  });

  const openBrowserNav = useCallback((targetTabId?: string | null) => {
    const cleanTabId = typeof targetTabId === "string" && targetTabId.trim() ? targetTabId.trim() : null;
    setPreferredBrowserTabId(cleanTabId);
    setXrayMatterId(null);
    setPartnerConfigMode(null);
    setSection("browser");
  }, [setSection]);

  const openPartnerBrowserTab = useCallback((browserTabId?: string | null) => {
    commitPartnerSidebarTabGroup((prev) => openExtensionInSidebarTabs(prev, {
      extensionId: "browser",
      ...(browserTabId ? { browserTabId } : {}),
    }));
    setDocSidebarVisible(true);
  }, [commitPartnerSidebarTabGroup, setDocSidebarVisible]);

  const handleBindPartnerBrowserTab = useCallback((sidebarTabId: string, browserTabId: string, title?: string) => {
    commitPartnerSidebarTabGroup((prev) => bindBrowserTabToSidebarTab(prev, sidebarTabId, browserTabId, title));
  }, [commitPartnerSidebarTabGroup]);

  const handlePartnerSidebarNewTab = useCallback(() => {
    commitPartnerSidebarTabGroup((prev) => openNewBlankSidebarTab(prev));
    setPartnerLauncherFocusNonce((n) => n + 1);
  }, [commitPartnerSidebarTabGroup]);

  const handlePartnerSidebarCloseTab = useCallback((tabId: string) => {
    const res = closeSidebarTab(partnerSidebarTabGroupRef.current, tabId);
    commitPartnerSidebarTabGroup(() => res.next);
    if (res.closedTab?.extensionId === "files") {
      pruneFilePreviewStateByTabId(tabId);
    }
    maybeCloseRecycledBrowserTab(res.closedTab, res.next.tabs, browserSnapshot, setBrowserSnapshot);
    if (res.shouldCollapseSidebar) {
      setDocSidebarVisible(false);
    }
  }, [commitPartnerSidebarTabGroup, browserSnapshot, setDocSidebarVisible]);

  const openPartnerPluginUrl = useCallback((url: string, _title?: string) => {
    createAndOpenSidebarBrowserUrl({
      url,
      scopeArgs: {
        ...(currentChannel?.id ? { channelId: currentChannel.id } : {}),
        ...(primaryAgent?.id ? { agentId: primaryAgent.id } : {}),
      },
      onSnapshotChange: setBrowserSnapshot,
      onOpenBrowserTab: (createdId) => openPartnerBrowserTab(createdId),
      onFallbackOpenLink: openExternalLink,
    });
  }, [currentChannel?.id, primaryAgent?.id, openPartnerBrowserTab, openExternalLink]);

  const partnerBrowserExt = useConversationBrowserExtension({
    enabled: false,
    visible: false,
    sidebarOpen: false,
    sidebarActiveExtensionId: workspaceSidebarTab,
    onPresent: () => openPartnerBrowserTab(null),
    onBindSidebarBrowserTab: handleBindPartnerBrowserTab,
    onOpenBrowserTab: (browserTabId) => openPartnerBrowserTab(browserTabId),
    onRequestNewBrowserTab: (url) => {
      if (url) openPartnerPluginUrl(url);
      else handlePartnerSidebarNewTab();
    },
    onRequestCloseSidebarTab: handlePartnerSidebarCloseTab,
    scope: {
      kind: "agent",
      channelId: currentChannel?.id ?? DEFAULT_SECRETARY_CHANNEL_ID,
      ...(primaryAgent?.id ? { agentId: primaryAgent.id } : {}),
    },
    snapshot: browserSnapshot,
    onSnapshotChange: setBrowserSnapshot,
    preferredTabId: preferredBrowserTabId,
    occluded: browserOccluded,
    primaryPartner: chiefAgent ?? activeAgents[0] ?? null,
    onOpenSettings: openBrowserSettings,
    onOpenFullBrowser: openBrowserNav,
  });

  const partnerWorkspacePlugins = useWorkspacePluginContributions({
    enabled: false,
    channelId: currentChannel?.id,
    onOpenSidebarPanel: (pluginSlug, panelId) => {
      setWorkspaceSidebarTab(`plugin:${pluginSlug}:${panelId}`);
      setDocSidebarVisible(true);
    },
    onToggleSidebarPanel: (pluginSlug, panelId) => {
      const extId = `plugin:${pluginSlug}:${panelId}`;
      if (docSidebarOpen && workspaceSidebarTab === extId) {
        setDocSidebarVisible(false);
        return;
      }
      setWorkspaceSidebarTab(extId);
      setDocSidebarVisible(true);
    },
  });

  const partnerPluginSidebarExtensions = useMemo(
    () => buildPluginSidebarExtensions({
      panels: partnerWorkspacePlugins.sidebarPanels,
      context: partnerWorkspacePlugins.context,
      captureRef: partnerPluginCapture,
      onOpenBrowserUrl: openPartnerPluginUrl,
      onCloseDrawer: () => setDocSidebarVisible(false),
      onOpenPanel: partnerWorkspacePlugins.openPanel,
      onRefreshWorkspace: () => { void partnerWorkspacePlugins.reload(); },
    }),
    [
      partnerWorkspacePlugins.sidebarPanels,
      partnerWorkspacePlugins.context,
      partnerWorkspacePlugins.openPanel,
      partnerWorkspacePlugins.reload,
      openPartnerPluginUrl,
      setDocSidebarVisible,
    ],
  );

  const syncSpaceSkillCounts = useCallback((rows: readonly { source?: string; projectId?: string | null }[]) => {
    const counts: Record<string, number> = {};
    for (const s of rows) {
      if (s && s.source === "custom" && typeof s.projectId === "string" && s.projectId.trim()) {
        const pid = s.projectId.trim();
        counts[pid] = (counts[pid] ?? 0) + 1;
      }
    }
    setSpaceSkillCountByProject(counts);
  }, []);

  useEffect(() => {
    if (section !== "tasks" || taskProjectFilter === "all" || taskProjectFilter === "unassigned") return;
    let cancelled = false;
    void invoke<Array<{ source?: string; projectId?: string | null }>>("agent_workspace_rpc", {
      method: "skills_list",
      args: { projectId: taskProjectFilter },
    })
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) syncSpaceSkillCounts(rows);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [section, taskProjectFilter, syncSpaceSkillCounts]);

  const globalLobbyOpenSeqRef = useRef(0);
  const globalLobbyEnsureAttemptedOrgRef = useRef<string | null>(null);
  const hasBundle = Boolean(bundle);

  useEffect(() => {
    globalLobbyEnsureAttemptedOrgRef.current = null;
  }, [activeOrgId]);

  const ensureAndLoadGlobalLobby = useCallback(async () => {
    const orgKey = activeOrgId ?? "__default__";
    globalLobbyEnsureAttemptedOrgRef.current = orgKey;
    const seq = ++globalLobbyOpenSeqRef.current;
    try {
      const xray = await workspaceRpc<MatterXray>("global_lobby_ensure", {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
      });
      if (seq !== globalLobbyOpenSeqRef.current) return;
      if (xray?.matter?.task?.id) {
        const lobbyId = xray.matter.task.id;
        setXrayByMatter((prev) => ({ ...prev, [lobbyId]: xray }));
        setEnsuredGlobalLobbyId(lobbyId);
        void loadBundle();
      }
    } catch (error) {
      if (seq !== globalLobbyOpenSeqRef.current) return;
      showDotWhisper(error instanceof Error ? error.message : String(error));
    }
  }, [activeOrgId, loadBundle, showDotWhisper, workspaceRpc]);

  const openGlobalLobbyNav = useCallback(() => {
    setPartnerConfigMode(null);
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    setFocusedMatterFile(null);
    setFocusedApprovalId(null);
    setSection("lobby");
    if (globalLobbyMatter?.task.id) {
      setEnsuredGlobalLobbyId(globalLobbyMatter.task.id);
      void loadMatterXray(globalLobbyMatter.task.id);
      return;
    }
    void ensureAndLoadGlobalLobby();
  }, [ensureAndLoadGlobalLobby, globalLobbyMatter?.task.id, loadMatterXray, setSection]);

  useEffect(() => {
    if (section !== "lobby" || !hasBundle || showOrgOnboarding || showFirstAgentOnboarding || activeAgents.length === 0) {
      return;
    }
    if (activeLobbyMatterId) return;
    const orgKey = activeOrgId ?? "__default__";
    if (globalLobbyEnsureAttemptedOrgRef.current === orgKey) return;
    void ensureAndLoadGlobalLobby();
  }, [
    section,
    hasBundle,
    showOrgOnboarding,
    showFirstAgentOnboarding,
    activeAgents.length,
    activeLobbyMatterId,
    activeOrgId,
    ensureAndLoadGlobalLobby,
  ]);

  const handleStartNewMatterTopic = useCallback(async (taskId: string) => {
    try {
      const xray = await matterRpcForTask<MatterXray>(taskId, "matter_start_new_topic", { taskId });
      if (xray?.matter?.task?.id) {
        setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray }));
      }
      showDotWhisper(tr("已开启新话题分段，历史记录保持连续。", "Started a new topic segment. History remains continuous."));
    } catch (error) {
      showDotWhisper(error instanceof Error ? error.message : String(error));
    }
  }, [matterRpcForTask, showDotWhisper, tr]);

  const openProjectNav = useCallback((
    projectId: string,
    opts?: {
      openWiki?: boolean;
      openShortcuts?: boolean;
      openSkills?: boolean;
      wikiPath?: string;
      wikiRootKey?: string;
      wikiHighlightDiff?: WikiLinkHighlightDiff;
    },
  ) => {
    setPartnerConfigMode(null);
    setSelectedExternalTaskItemId(null);
    setTaskProjectFilter(projectId);
    setProjectWikiActive(Boolean(opts?.openWiki));
    setProjectShortcutsActive(Boolean(opts?.openShortcuts));
    setProjectSkillsActive(Boolean(opts?.openSkills));
    if (opts?.wikiPath) {
      setWikiRevealRequest({
        projectId,
        rootKey: opts.wikiRootKey ?? "wiki",
        relativePath: opts.wikiPath,
        ...(opts.wikiHighlightDiff ? { highlightDiff: opts.wikiHighlightDiff } : {}),
        nonce: Date.now(),
      });
    }
    const currentMatter = (xrayMatterId ?? selectedTaskId)
      ? matters.find((m) => m.task.id === (xrayMatterId ?? selectedTaskId))
      : undefined;
    if (currentMatter && currentMatter.task.projectId !== projectId) {
      setXrayMatterId(null);
      setSelectedTaskId(null);
    }
    setTasksRailRevealSeq((n) => n + 1);
    setSection("tasks");
  }, [matters, selectedTaskId, setSection, xrayMatterId]);
  openProjectNavRef.current = openProjectNav;

  const openGlobalToolsPage = useCallback((toolId: string) => {
    setPartnerConfigMode(null);
    setSection("tools");
    setToolsLaunchRequest({ toolId, nonce: Date.now() });
  }, [setSection]);

  const partnerToolsExt = useConversationToolsExtension({
    tools: bundle?.tools ?? [],
    taskPickerScope: currentChannel ? `channel:${currentChannel.id}` : undefined,
    selectedToolId: partnerSidebarToolId,
    toolHandoff: partnerSidebarToolHandoff,
    reloadNonce: partnerSidebarToolReloadSeq,
    onSelectToolId: handleSelectPartnerSidebarTool,
    onBindTabTool: handleBindPartnerToolTab,
    onOpenGlobalTools: openGlobalToolsPage,
    onToolsChanged: () => { void loadBundle(); },
    onOpenLink: openExternalLink,
  });

  const partnerCapabilities = useCapabilityWorkspace(
    Boolean(isTauri() && currentChannel && primaryAgent && !isExternalChannel(currentChannel)),
    {channelId:currentChannel?.id,agentId:primaryAgent?.id});
  const partnerSidebarExtensions = useMemo<ConversationSidebarExtension[]>(() => [
    partnerFilesExtension,
    partnerTasksExtension,
    ...(partnerMemoryExtension ? [partnerMemoryExtension] : []),
    partnerBrowserExt.extension,
    ...(partnerToolsExt.extension ? [partnerToolsExt.extension] : []),
    ...partnerPluginSidebarExtensions,
  ], [
    partnerFilesExtension,
    partnerTasksExtension,
    partnerMemoryExtension,
    partnerBrowserExt.extension,
    partnerToolsExt.extension,
    partnerPluginSidebarExtensions,
  ]);

  const availablePartnerSidebarIdsKey = useMemo(
    () => partnerSidebarExtensions.map((ext) => ext.id).join("|"),
    [partnerSidebarExtensions],
  );
  useEffect(() => {
    if (section !== "chat") return;
    const availableIds = new Set(availablePartnerSidebarIdsKey ? availablePartnerSidebarIdsKey.split("|") : []);
    commitPartnerSidebarTabGroup((prev) => reconcileSidebarTabs(
      prev,
      availableIds,
      undefined,
      partnerWorkspacePlugins.isSettled ? undefined : { keepPendingPrefixes: ["plugin:"] },
    ));
  }, [section, availablePartnerSidebarIdsKey, partnerWorkspacePlugins.isSettled, commitPartnerSidebarTabGroup]);

  const partnerLauncherRecommendations = useMemo<SidebarLauncherRecommendation[]>(() => {
    const recs: SidebarLauncherRecommendation[] = [];
    for (const doc of channelDocs.slice(0, 3)) {
      recs.push({
        id: `rec:pdoc:${doc.id}`,
        title: doc.title,
        subtitle: tr("文档", "Document"),
        icon: "doc",
        onSelect: () => {
          setActiveDocId(doc.id);
          setActiveSidebarArtifact(null);
          setSidebarDocOpenSeq((n) => n + 1);
          setWorkspaceSidebarTab("files");
          setDocSidebarVisible(true);
        },
      });
    }
    for (const item of channelSharedArtifacts.slice(0, 2)) {
      recs.push({
        id: `rec:part:${item.artifact.id}`,
        title: item.artifact.name,
        subtitle: tr("产物", "Artifact"),
        icon: "file",
        onSelect: () => {
          setActiveSidebarArtifact(item.artifact);
          setActiveDocId(null);
          setSidebarArtifactOpenSeq((n) => n + 1);
          setWorkspaceSidebarTab("files");
          setDocSidebarVisible(true);
        },
      });
    }
    if (partnerBrowserExt.hasAwaitingTakeover) {
      recs.push({
        id: "rec:pbrowser:takeover",
        title: tr("待处理的网页标签", "Browser tab needs attention"),
        subtitle: tr("内置浏览器", "Browser"),
        icon: "globe",
        tone: "warn",
        onSelect: () => openPartnerBrowserTab(partnerBrowserExt.firstAwaitingTabId),
      });
    }
    for (const tool of partnerToolsExt.enabledTools.slice(0, 2)) {
      recs.push({
        id: `rec:ptool:${tool.id}`,
        title: tool.title,
        subtitle: tr("小工具", "Tool"),
        icon: "tools",
        keywords: `${tool.slug} ${tool.description ?? ""}`,
        onSelect: () => openToolInPartnerSidebar(tool.id),
      });
    }
    return recs;
  }, [
    channelDocs,
    channelSharedArtifacts,
    partnerBrowserExt.hasAwaitingTakeover,
    partnerBrowserExt.firstAwaitingTabId,
    openPartnerBrowserTab,
    partnerToolsExt.enabledTools,
    setWorkspaceSidebarTab,
    setDocSidebarVisible,
    openToolInPartnerSidebar,
    tr,
  ]);

  const prevDocsBySourceRunRef = useRef<Map<string, MatterDocument[]>>(new Map());
  const docsBySourceRun = useMemo(() => {
    const map = new Map<string, MatterDocument[]>();
    for (const doc of channelDocs) {
      if (!doc.sourceRunId) continue;
      const list = map.get(doc.sourceRunId) ?? [];
      list.push(doc);
      map.set(doc.sourceRunId, list);
    }
    const stabilized = stabilizeGroupedMap(prevDocsBySourceRunRef.current, map);
    prevDocsBySourceRunRef.current = stabilized;
    return stabilized;
  }, [channelDocs]);
  const composerMentionDocs = useMemo<ComposerDocumentItem[]>(
    () => channelDocs.map((d) => {
      const firstLine = d.content
        .split(/\r?\n/)
        .map((line) => line.replace(/^[#>*\-+\s]+/, "").trim())
        .find(Boolean);
      return {
        id: d.id,
        title: d.title,
        kind: d.kind,
        summary: firstLine ? firstLine.slice(0, 64) : undefined,
      };
    }),
    [channelDocs],
  );

  // Invalidate short file-search cache when the conversation finishes a run or updates files
  useEffect(() => {
    workspaceFileSearchCacheRef.current.clear();
  }, [workspaceRefreshToken]);

  const handleCopyMessage = useCallback(async (msgId: string, text: string) => {
    try {
      await invoke("copy_text", { text });
    } catch {
      try { await navigator.clipboard.writeText(text); } catch { /* ignore */ }
    }
    setCopiedMsgId(msgId);
    window.setTimeout(() => setCopiedMsgId((prev) => (prev === msgId ? null : prev)), 1500);
  }, []);

  const activeMatterCount = useMemo(
    () => matters.filter((m) => (
      m.matterPhase === "triaged" || m.matterPhase === "planning" || m.matterPhase === "running"
      || m.matterPhase === "recovering" || m.matterPhase === "needs_boss" || m.matterPhase === "finalizing"
    )).length,
    [matters],
  );

  // The workspace owns the Windows tray status, including when the pet is hidden.
  const prevWorkspaceMattersRef = useRef<Map<string, TrackedMatterNotificationState>>(new Map());
  const workspaceMattersHydratedRef = useRef(false);

  useEffect(() => {
    const activeTotal = Math.max(activeMatterCount, effectiveActiveRunCounts.total);
    const urgentTotal = Math.max(pendingCount, inboxUrgentCount);
    void invoke("tray_update_status", {
      activeCount: activeTotal,
      urgentCount: urgentTotal,
      pendingInboxCount: inboxPendingCount,
    }).catch(() => {});
  }, [activeMatterCount, effectiveActiveRunCounts.total, inboxPendingCount, inboxUrgentCount, pendingCount]);

  useEffect(() => {
    if (!bundle) return;
    const prev = prevWorkspaceMattersRef.current;
    if (workspaceMattersHydratedRef.current) {
      for (const m of matters) {
        const before = prev.get(m.task.id);
        const notification = buildMatterTransitionNotification(before, m);
        if (notification) {
          void invoke("desktop_notify", notification).catch(() => {});
        }
      }
    }
    const next = new Map<string, TrackedMatterNotificationState>();
    for (const m of matters) {
      next.set(m.task.id, { phase: m.matterPhase, status: m.task.status });
    }
    prevWorkspaceMattersRef.current = next;
    workspaceMattersHydratedRef.current = true;
  }, [bundle, matters]);
  const matterCountByAgent = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const m of matters) {
      const involved = new Set<string>([m.ownerAgentId, ...m.collaboratorIds]);
      for (const id of involved) {
        if (!id) continue;
        counts[id] = (counts[id] ?? 0) + 1;
      }
    }
    return counts;
  }, [matters]);
  const projectNavActivity = useMemo(
    () => computeProjectNavActivityMap(matters),
    [matters],
  );
  const automationsNavActivity = useMemo(
    () => summarizeAutomationsNavActivity(matters),
    [locale, matters],
  );

  const openAutomationsNav = useCallback((opts?: {
    editFlowId?: string;
    ruleKey?: string | null;
    viewMode?: AutomationStageViewMode;
  }) => {
    setXrayMatterId(null);
    setPartnerConfigMode(null);
    setAutomationsRailRevealSeq((n) => n + 1);
    if (opts) {
      setAutomationsLaunchRequest({
        ...(opts.editFlowId ? { editFlowId: opts.editFlowId } : {}),
        ...(opts.ruleKey !== undefined ? { ruleKey: opts.ruleKey } : {}),
        ...(opts.viewMode ? { viewMode: opts.viewMode } : {}),
        nonce: Date.now(),
      });
    }
    setSection("automations");
  }, [setSection]);
  openAutomationsNavRef.current = openAutomationsNav;

  const handleMigrateLegacyChats = useCallback(async () => {
    const res = await workspaceRpc<{ migratedCount: number; archivedEmptyCount: number }>(
      "workspace_migrate_legacy_chats",
      {},
    );
    await loadBundle();
    return res;
  }, [loadBundle]);

  const openExternalMessagesNav = useCallback(() => {
    setChiefPopoverOpen(false);
    setXrayMatterId(null);
    setPartnerConfigMode(null);
    if (allExternalChannels.length === 0) {
      setSettingsPage("connections");
      setSection("settings");
      return;
    }
    const firstExt = allExternalChannels[0];
    if (firstExt && (!currentChannel || !isExternalChannel(currentChannel))) {
      setChannelId(firstExt.id);
    }
    setSection("chat");
  }, [allExternalChannels, currentChannel, setChannelId, setSection, setSettingsPage]);
  openExternalMessagesNavRef.current = openExternalMessagesNav;

  const openTasksNav = useCallback(() => {
    setTasksRailRevealSeq((n) => n + 1);
    setTaskProjectFilter("all");
    setSelectedExternalTaskItemId(null);
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    if (section !== "tasks") {
      if (tasksNavBadge.total > 0) {
        setXrayMatterId(null);
        setSelectedTaskId(null);
      }
      setSection("tasks");
      return;
    }
    if (tasksNavBadge.total > 0) {
      setXrayMatterId(null);
      setSelectedTaskId(null);
    }
  }, [section, setSection, tasksNavBadge.total]);
  openTasksNavRef.current = openTasksNav;

  const handleMovePlaybookProject = useCallback(async (playbookId: string, targetProjectId: string | null) => {
    try {
      const updated = await workspaceRpc<QuickAction>("quick_action_set_project", {
        id: playbookId,
        projectId: targetProjectId,
      });
      await loadBundle();
      const targetName = targetProjectId
        ? tr("项目「{name}」", "project \"{name}\"", { name: projects.find((p) => p.id === targetProjectId)?.name ?? tr("目标项目", "Target Project") })
        : tr("日常通用快捷指令", "General Quick Actions");
      showDotWhisper(tr("已将「{title}」移至{target}", "Moved \"{title}\" to {target}", { title: updated.title, target: targetName }));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, projects, showDotWhisper, tr]);

  const openEditPlaybookDraft = useCallback((playbook: QuickAction) => {
    setPlaybookEditorDraft({
      id: playbook.id,
      projectId: playbook.projectId ?? null,
      isBuiltin: playbook.isBuiltin,
      title: playbook.title,
      description: playbook.description,
      slashSlug: playbook.slashSlug,
      defaultMode: playbook.defaultMode,
      promptTemplate: playbook.promptTemplate,
      autoSend: playbook.autoSend,
      pinned: playbook.pinned,
      showInContext: playbook.showInContext,
      acceptsInput: playbook.acceptsInput,
      acceptExtensions: playbook.acceptExtensions,
      matchApps: playbook.matchApps,
      matchUrlPatterns: playbook.matchUrlPatterns,
    });
  }, []);

  const inventoryAutomations = useMemo(
    () => [...(bundle?.schedules ?? []), ...(bundle?.signalFlows ?? [])],
    [bundle?.schedules, bundle?.signalFlows],
  );
  const inventory = useMarketplaceInventory(
    section === "marketplace" || (teamOpen && isTauri()),
    { partners: activeAgents, playbooks: agentPlaybooks, tools: bundle?.tools ?? [], automations: inventoryAutomations },
    marketplaceRefreshSeq,
    cloudStatus?.serverUrl,
  );

  // A management jump always targets a concrete local ID, including copies created by Remix.
  const manageResource = ({ kind, id }: ResourceTarget) => {
    setTeamHub(null);
    if (kind === "plugin" || kind === "skill") {
      setSettingsPage(kind === "plugin" ? "plugins" : "skills");
      setSettingsResource({ kind, id });
      setSection("settings");
      return;
    }
    const navigate = (current: WorkspaceBundle | null) => {
      if (kind === "partner" && current?.agents.some(agent => agent.id === id && !agent.archived)) {
        openPartnerConfig(id, { initialSection: "general" });
        return;
      }
      if (kind === "tool" && current?.tools?.some(tool => tool.id === id)) {
        setPendingToolsShortcuts(false);
        setToolsLaunchRequest({ toolId: id, nonce: Date.now(), intent: "manage" });
        setSection("tools");
        return;
      }
      if (kind === "automation" && current?.signalFlows?.some(f => f.id === id)) {
        openAutomationsNav({ ruleKey: formatAutomationRuleKey("signal_flow", id), viewMode: "tasks", editFlowId: id });
        return;
      }
      const schedule = kind === "automation" && current?.schedules?.find(item => item.id === id);
      if (schedule) {
        openAutomationsNav({ ruleKey: formatAutomationRuleKey("schedule", id), viewMode: "tasks" });
        openEditScheduleModal(schedule, current);
        return;
      }
      const playbook = kind === "playbook" && current?.quickActions?.find(item => item.id === id);
      if (playbook) {
        setToolsLaunchRequest(null);
        setPendingToolsShortcuts(true);
        setSection("tools");
        openEditPlaybookDraft(playbook);
        return;
      }
      setError(tr("当前工作区未找到该资源，请刷新后重试。", "Resource not found in this workspace. Refresh and try again."));
    };
    // An install can finish before the new workspace snapshot is rendered.
    if (marketplaceInspectTarget) void loadBundle().then(navigate);
    else navigate(bundle);
  };

  const returnToInstallDraft = () => {
    const request = marketplaceInspectTarget?.continuation;
    const resume = Boolean(request && request.returnOrgId === continuationOrg.current);
    const handoffId = suspendedContext.current;
    suspendedContext.current = undefined;
    setMarketplaceInspectTarget(null);
    if (handoffId) {
      void invoke<boolean>("finish_context_installation", { handoffId, resume }).then(restored => {
        if (!restored && resume) setError(tr("随境内容已更新，请重新选择。", "The context changed. Select it again."));
      }).catch(failure => setError(errorText(failure)));
    } else if (resume && request?.origin === "launcher") {
      void invoke("trigger_launcher_open").catch(failure => setError(errorText(failure)));
    }
    if (!resume) setError(tr("工作区已变化，未带入其他工作区的内容。", "Workspace changed. No data was brought into this workspace."));
  };

  const continueInstallation = async (request: InstallContinuation, destination: ContinuationDestination) => {
    const current = await loadBundle();
    if (!current) throw new Error(tr("未能刷新工作区，请重试。", "Unable to refresh the workspace. Try again."));
    const source = await includeReturnTask(request, current, readReturnTask);
    if (currentContinuation.current !== request || !workspaceMountedRef.current) return;
    checkContinuationSource(request, source);
    if (request.returnOrgId !== continuationOrg.current) {
      throw new Error(tr("请切回原工作区后重试。", "Switch back to the original workspace to retry."));
    }
    if (destination.kind === "tool") {
      const launch = toolContinuationLaunch(request, destination, current.tools ?? []);
      const chat = sectionRef.current === "chat" && !partnerConfigOpenRef.current && !directPartnerChat && continuationChannel.current
        && request.returnScope === "channel:" + continuationChannel.current;
      const task = (sectionRef.current === "tasks" || sectionRef.current === "automations")
        && mountedMatterIdRef.current && request.returnScope === "task:" + mountedMatterIdRef.current;
      if (chat || task) {
        // Use the freshly checked tool even if React has not rendered the post-install bundle yet.
        openToolInSidebarImplRef.current(launch, current.tools?.find(t => t.id === launch.toolId));
      } else {
        await openPinnedToolWindow(launch);
      }
      return;
    }
    const partner = current.agents.find(a => !a.archived && a.id === destination.id && a.slug === destination.slug
      && (!a.orgId || a.orgId === request.returnOrgId));
    if (!partner) throw new Error(tr("原工作区找不到这位伙伴，请检查后重试。", "Partner unavailable in the original workspace."));
    const key = newTaskDraftKey("task");
    if (composerDraftCache.get(key).attachments.length + request.materials.length > 6) {
      throw new Error(tr("任务草稿最多保留 6 个附件，请先移除部分附件。", "The draft supports 6 attachments. Remove some files first."));
    }
    const attachments = partnerContinuationAttachments(request);
    composerDraftCache.update(key, draft => addAgentDraftInput(draft, request.question, attachments), { immediate: true });
    setSection("tasks");
    setPartnerConfigMode(null);
    openNewTaskModal(partner.id, undefined, undefined, { preserveExistingDraft: true });
    showDotWhisper(tr("已带入新任务草稿，确认后发送", "Added to the new task draft. Review before sending."));
  };

  const startInstalledResource = async ({ kind, id }: ResourceTarget, example = false) => {
    setTeamHub(null);
    const current = await loadBundle();
    if (kind === "partner") {
      const agent = current?.agents.find(a => a.id === id && !a.archived);
      if (agent) {
        setSection("tasks");
        openNewTaskModal(agent.id);
        return;
      }
    } else if (kind === "tool") {
      const tool = current?.tools?.find(t => t.id === id && t.enabled);
      if (tool) {
        setPendingToolsShortcuts(false);
        setToolsLaunchRequest({ toolId: id, nonce: Date.now(),
          ...(example ? { initialInput: { keylineExample: true } } : {}) });
        setSection("tools");
        return;
      }
    } else if (kind === "playbook") {
      const playbook = current?.quickActions?.find(p => p.id === id);
      if (playbook) {
        // Even parameterless shortcuts must be confirmed when opened from a pack.
        setPendingPlaybookRun({ playbook, trailingBody: "" });
        return;
      }
    } else {
      manageResource({ kind, id });
      return;
    }
    throw new Error(tr("找不到这次安装的资源，可能已停用或移除。", "This installed item is disabled or no longer available."));
  };
  const launchPack = (target: ResourceTarget, example?: boolean) => {
    void startInstalledResource(target, example).catch(failure => setError(errorText(failure)));
  };

  const handleDeletePlaybook = useCallback(async (playbookId: string) => {
    try {
      await workspaceRpc("quick_action_delete", { id: playbookId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle]);

  const openPartnerTasks = useCallback((agentId: string) => {
    setTaskAgentFilter(agentId);
    setTaskProjectFilter("all");
    setProjectWikiActive(false);
    setProjectShortcutsActive(false);
    setProjectSkillsActive(false);
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setTasksRailRevealSeq((n) => n + 1);
    setSection("tasks");
  }, [setSection]);
  const backstageExpertCount = 0;
  const starterPrompts = useMemo(
    () => starterPromptsFor(primaryAgent ?? secretaryAgent),
    [locale, primaryAgent, secretaryAgent],
  );
  const prefillChatPrompt = (prompt: string) => {
    const merged = mergePrefillIntoDraft(
      chatDraftStore.getSnapshot().text,
      prompt,
      lastPrefilledTextRef.current,
    );
    if (!merged) return;
    lastPrefilledTextRef.current = merged.nextLastPrefilledText;
    if (merged.mode !== "already_present") {
      updateDraft((prev) => ({
        ...prev,
        requestId: prev.requestId || crypto.randomUUID(),
        text: merged.text,
      }));
    }
    requestAnimationFrame(() => {
      applyPrefillFocusToComposer(composerRef.current, merged.cursorOffset);
    });
    return merged.mode;
  };
  const primaryAgentTarget = primaryAgent ?? secretaryAgent;
  const primaryAgentBusy = Boolean(
    primaryAgentTarget
    && (
      (effectiveActiveRunCounts.byAgent[primaryAgentTarget.id] ?? 0) > 0
      || effectiveLiveRuns.some((r) => r.agentId === primaryAgentTarget.id)
    ),
  );
  const primaryAgentDotState: "busy" | "ready" | "offline" = primaryAgentBusy
    ? "busy"
    : primaryProvider?.available
      ? "ready"
      : "offline";

  const selectedTaskProject = taskProjectId && taskProjectId !== "auto"
    ? activeProjects.find((p) => p.id === taskProjectId)
    : undefined;
  const selectedSchedProject = schedProjectId ? projects.find((p) => p.id === schedProjectId) : undefined;
  const selectedWatchProject = watchProjectId ? projects.find((p) => p.id === watchProjectId) : undefined;
  const selectedSchedAgent = activeAgents.find((a) => a.id === schedAgentId);
  const schedDestinations = schedModel ? scheduleDestinations(pushEndpoints, bundle?.connectors ?? []).map(dest => ({
    ...dest, label: [platformShort(dest.endpoint.platform), dest.endpoint.label,
      dest.agentId && (bundle?.agents.find(a => a.id === dest.agentId)?.name || dest.agentId)].filter(Boolean).join(" · "),
  })) : [];
  const selectedSchedDestination = schedNotifyBindingId
    ? schedDestinations.find(d => d.id === schedNotifyBindingId || d.legacyId === schedNotifyBindingId)
    : undefined;
  const selectedSchedEndpoint = selectedSchedDestination?.endpoint;
  const schedDestinationLabel = selectedSchedDestination?.label ?? (schedNotifyBindingId
    ? tr("请重新选择通知去向", "Reselect a destination") : tr("仅保留在工作台", "Workspace only"));
  const schedIssues = [...(schedModel?.issues ?? [])];
  if (schedModel && toolScheduleDraft && (toolScheduleDraft.orgId !== bundle?.activeOrgId
      || (editingScheduleId && (editingSchedule?.enabled || editingSchedule?.updatedAt !== toolScheduleDraft.revision)))) {
    schedIssues.unshift({ target: "sched-title", message: tr("工作区或规则已更改，请取消后重试", "Workspace or rule changed. Cancel and retry.") });
  }
  if (schedModel && !schedText.trim() && !schedToolId && !schedModel.requiresTool) {
    schedIssues.unshift({ target: "sched-text", message: tr("填写执行内容或选择小工具", "Enter instructions or choose a tool") });
  }
  if (schedModel && !scheduleTimeValid()) schedIssues.unshift({ target: !schedTiming.timeOfDay ? "sched-time" : "sched-date", message: scheduleTimeHint });
  if (schedProjectId && (!selectedSchedProject || selectedSchedProject.archived)) {
    schedIssues.push({ target: "sched-project", message: tr("原项目不可用，请重新选择", "Reselect the unavailable project") });
  }
  if (schedNotifyBindingId && !selectedSchedEndpoint) {
    schedIssues.push({ target: "sched-connector", message: tr("请重新选择通知去向", "Reselect a notification destination") });
  }

  const {
    isWorkspaceLoading,
    isOnboardingCard,
    hideSidebar,
  } = resolveWorkspaceShellVisibility({
    hasBundle: Boolean(bundle),
    hasError: Boolean(error),
    section,
    showOrgOnboarding,
    showFirstAgentOnboarding,
    needsFirstOrg,
    needsFirstAgent,
  });

  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || modal || document.querySelector("dialog[open]")) return;
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey) {
        if (key === "o" && !isWorkspaceLoading && !showOrgOnboarding && !showFirstAgentOnboarding) {
          event.preventDefault();
          openTeams();
        }
        return;
      }
      if (key === ",") {
        event.preventDefault();
        setSettingsPage("general");
        setSection("settings");
      } else if (isWorkspaceLoading || showOrgOnboarding || showFirstAgentOnboarding) {
        return;
      } else if (key === "1") {
        event.preventDefault();
        openTasksNav();
      } else if (key === "2") {
        event.preventDefault();
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setToolsRailRevealSeq((n) => n + 1);
        setSection("tools");
      } else if (key === "3") {
        event.preventDefault();
        openAutomationsNav();
      } else if (key === "4") {
        event.preventDefault();
        openBrowserNav();
      } else if (key === "5") {
        event.preventDefault();
        openExternalMessagesNav();
      } else if (key === "6") {
        event.preventDefault();
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("marketplace");
      } else if (key === "k") {
        event.preventDefault();
        setCommandPaletteOpen((open) => !open);
      } else if (key === "\\" || event.code === "Backslash") {
        if (isUnifiedDesktopShell) {
          event.preventDefault();
          handleToggleUnifiedSidebar();
        }
      } else if (key === "/" || event.code === "Slash") {
        event.preventDefault();
        setGuideModalTab((tab) => (tab ? null : "shortcuts"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, openTeams, openTasksNav, openBrowserNav, openAutomationsNav, openExternalMessagesNav, allExternalChannels.length, isWorkspaceLoading, showFirstAgentOnboarding, showOrgOnboarding, setSection, isUnifiedDesktopShell, handleToggleUnifiedSidebar]);

  const macShortcut = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";

  const exploreProgress = useMemo(() => resolveWorkspaceExploreProgress(workspaceExploreState, {
    hasChatTurn: hasRuns,
    hasToolOrPlaybook: (bundle?.tools?.length ?? 0) > 0 || agentPlaybooks.length > 0,
    hasProject: projects.length > 0,
    hasTask: matters.length > 0,
    hasDesktopEntry: quickStartState.completedIds.some((id) => id !== "composer_syntax"),
  }), [agentPlaybooks.length, bundle?.tools?.length, hasRuns, matters.length, projects.length, quickStartState.completedIds, workspaceExploreState]);

  const startWorkspaceTour = () => {
    if (hideSidebar) return;
    if (winNav.compact && !winNav.open) winNav.setExpanded(true);
    if (isUnifiedDesktopShell && !effectivePrimarySidebarOpen) {
      handleToggleUnifiedSidebar();
    }
    setSpotlightTourOpen(true);
  };

  const handleExploreAction = (stepId: WorkspaceExploreStepId) => {
    if (stepId === "partner_chat") {
      if (!hideSidebar && chiefAgent) {
        setChiefPopoverOpen(true);
      } else {
        openNewTaskModal(chiefAgent?.id);
      }
    } else if (stepId === "tools_try") {
      setXrayMatterId(null);
      setPartnerConfigMode(null);
      setToolsRailRevealSeq((n) => n + 1);
      setSection("tools");
    } else if (stepId === "project_create") {
      setProjectModal({ mode: "create" });
    } else if (stepId === "task_create") {
      openNewTaskModal();
    } else if (stepId === "desktop_entry") {
      setGuideInitialStep("flash_launcher");
      setGuideModalTab("quickstart");
    }
  };

  const sidebarComputerMenu = useMemo(() => {
    if (isTauri() && !hideSidebar) {
      return nativeComputerMenu(
        cloudStatus,
        openRemoteDevice,
        undefined,
        { activeScope: desktopDeviceScope, selectScope: setDesktopDeviceScope },
      );
    }
    return computerMenu;
  }, [cloudStatus, computerMenu, hideSidebar, openRemoteDevice, desktopDeviceScope]);
  const onTeamJoined = ({ space, alreadyMember }: JoinedTeam) => {
    directory.add(space);
    setTeamHub({ id: space.id });
    if (!alreadyMember) showDotWhisper(tr("已加入团队「{name}」", "Joined {name}", { name: space.name }));
  };
  const settingsActive = section === "settings" && (!isCloudSignedIn || settingsPage !== "account");
  const hasSwitcher = Boolean(sidebarComputerMenu);
  useEffect(() => {
    if (!hasSwitcher) setOrgSwitcherOpen(false);
  }, [hasSwitcher]);
  const renderWorkspaceSwitcher = (
    popoverPlacement: "down" | "up" = "down",
    triggerVariant: "default" | "icon" = "default",
  ) => sidebarComputerMenu && (
    <OrgSwitcher
      computerMenu={sidebarComputerMenu}
      onManageComputers={() => { setSettingsPage("account"); setSection("settings"); }}
      onSignIn={isTauri() ? () => openRemoteAccessSignIn() : undefined}
      sessionEndedReason={cloudStatus?.sessionEndedReason}
      organizations={organizations}
      activeOrg={activeOrg}
      open={orgSwitcherOpen}
      onOpenChange={setOrgSwitcherOpen}
      onSelectOrg={(orgId) => { void handleSelectOrg(orgId); }}
      onWorkspaceSettings={() => { setSettingsPage("general", "local-workspace"); setSection("settings"); }}
      popoverPlacement={popoverPlacement}
      triggerVariant={triggerVariant}
    />
  );

  const renderMatterDetailView = (
    matterId: string,
    {
      sidebarToggle,
      headerActions,
      fallbackMatter,
      onBack,
      embedded = false,
      liveToolId,
    }: {
      sidebarToggle?: ReactNode;
      headerActions?: ReactNode;
      fallbackMatter?: MatterSummary;
      onBack?: () => void;
      embedded?: boolean;
      liveToolId?: string;
    },
  ) => {
    const taskSidebar = workbench.taskSidebars.get(matterId) ?? defaultTaskSidebar;
    const resolvedFallback = fallbackMatter ?? matters.find((m) => m.task.id === matterId);
    const detail = xrayByMatter[matterId];
    const activeMatterSummary = detail?.matter ?? resolvedFallback;
    const remoteTarget = resolveTaskRemoteTarget(matterId);
    const remoteOffline = Boolean(remoteTarget && !remoteTarget.online);
    const peerBundle = remoteTarget ? desktopPeerBundles.byDeviceId[remoteTarget.deviceId] : undefined;
    const effectiveAgents = remoteTarget ? mergePeerAgents(bundle?.agents ?? [], peerBundle?.agents) : (bundle?.agents ?? []);
    const effectiveProviders = remoteTarget ? mergePeerProviders(bundle?.providers ?? [], peerBundle?.providers) : (bundle?.providers ?? []);
    const effectiveProjects = remoteTarget ? mergePeerProjects(projects, peerBundle?.projects) : projects;
    const configuring = false;
    const matterOwner = activeMatterSummary
      ? (effectiveAgents.find((a) => a.id === activeMatterSummary.ownerAgentId) ?? agentsById.get(activeMatterSummary.ownerAgentId))
      : undefined;
    const matterOwnerProvider = matterOwner
      ? (effectiveProviders.find((p) => p.id === matterOwner.runtimeProviderId) ?? providersById.get(matterOwner.runtimeProviderId))
      : undefined;
    const remoteDeviceAction = remoteTarget ? (
      <button
        type="button"
        className="pp-matter-device-pill"
        data-online={remoteTarget.online ? "true" : "false"}
        disabled={!remoteTarget.online || !remoteTarget.device}
        title={remoteTarget.online
          ? tr(
              "运行在「{name}」· 点击可进入该电脑的独立工作台",
              "Running on “{name}” · Click to open its standalone workspace",
              { name: remoteTarget.deviceName },
            )
          : tr(
              "「{name}」当前离线，当前为本地缓存只读视图",
              "“{name}” is offline. Viewing cached read-only summary",
              { name: remoteTarget.deviceName },
            )}
        onClick={() => {
          if (remoteTarget.online && remoteTarget.device) {
            openRemoteDevice(remoteTarget.device, matterId);
          }
        }}
      >
        <span className="kl-workstation-dot" data-online={remoteTarget.online} aria-hidden="true" />
        <span>{remoteTarget.deviceName}</span>
      </button>
    ) : null;
    const combinedHeaderActions = remoteDeviceAction || headerActions ? (
      <>
        {remoteDeviceAction}
        {headerActions}
      </>
    ) : undefined;
    const xrayView = (
      <MatterXrayView
        embedded={embedded}
        workstationOffline={Boolean(workstationOffline) || remoteOffline}
        matterRpc={(method, args = {}) => matterRpcForTask(matterId, method, args)}
        headerLeading={sidebarToggle}
        headerExtraActions={combinedHeaderActions}
        sidebarOpen={!embedded && taskSidebar.open}
        onSidebarOpenChange={open => navigate({ type: "sidebar", matterId, patch: { open } })}
        sidebarExtensionId={taskSidebar.extensionId}
        onSidebarExtensionChange={extensionId => navigate({ type: "sidebar", matterId, patch: { extensionId } })}
        sidebarTabGroup={taskSidebar.tabGroup}
        onSidebarTabGroupChange={tabGroup => navigate({ type: "sidebar", matterId, patch: { tabGroup } })}
        wikiRevealRequest={!embedded && taskWikiRevealRequest?.matterId === matterId ? taskWikiRevealRequest : null}
        onConsumeWikiRevealRequest={() => setTaskWikiRevealRequest(null)}
        onBootstrapProject={handleBootstrapProject}
        onCreateTaskFromWiki={({ projectId, initialText }) => openNewTaskModal(undefined, initialText, projectId)}
        onProjectsChanged={() => { void refreshAfterMatterMutation(matterId); }}
        workspaceOrgId={activeOrgId ?? undefined}
        controlledCompanionTool={embedded ? undefined : taskSidebar.tool}
        onCompanionToolChange={tool => navigate({ type: "sidebar", matterId, patch: { tool } })}
        onBack={onBack}
        xray={detail && activeMatterSummary && activeMatterSummary !== detail.matter
          ? { ...detail, matter: activeMatterSummary } : detail}
        fallbackMatter={resolvedFallback}
        waitingForHistory={!detail && !failedXrayIds.has(matterId) && !remoteOffline}
        onLoadEarlier={detail?.threadPage?.nextCursor
          ? (beforeCommit) => loadEarlierMatter(detail, beforeCommit)
          : undefined}
        allMatters={matters}
        agents={effectiveAgents}
        projects={effectiveProjects}
        approvals={pendingApprovals}
        logsByRun={logsByRun}
        focusedApprovalId={focusedApprovalId}
        onConsumeFocusedApproval={() => setFocusedApprovalId(null)}
        initialDocumentId={focusedMatterFile?.matterId === matterId ? focusedMatterFile.documentId : null}
        initialArtifactId={focusedMatterFile?.matterId === matterId ? focusedMatterFile.artifactId : null}
        onConsumeInitialDocument={() => setFocusedMatterFile(null)}
        ownerProvider={matterOwnerProvider}
        safetyOverrideMode={resolveTaskSafetyOverride(matterId, activeMatterSummary)}
        onSelectSafetyMode={(mode) => { void handleSetMatterSafetyMode(matterId, mode); }}
        onResetSafetyMode={() => { void handleSetMatterSafetyMode(matterId, "auto_approve"); }}
        runtimeOverride={resolveTaskRuntimeOverride(matterId, activeMatterSummary)}
        onSelectRuntime={(next) => { void handleSetMatterRuntime(matterId, next); }}
        onResetRuntime={() => { void handleSetMatterRuntime(matterId, null); }}
        onOpenRuntimeSettings={() => { setSettingsPage("runtimes"); setSection("settings"); }}
        onChangeProject={handleMoveMatterToProject}
        onRenameMatter={handleRenameMatter}
        onStartNewTopic={handleStartNewMatterTopic}
        onShareMatter={isTauri() && !remoteTarget ? (targetMatter, options) => {
          openShareViewModal({
            kind: "conversation",
            sourceType: "matter",
            rootTaskId: targetMatter.task.id,
            defaultTitle: targetMatter.task.title,
            ...(options?.selectedMessageIds ? { selectedMessageIds: options.selectedMessageIds } : {}),
            ...(options?.onReselect ? { onReselect: options.onReselect } : {}),
          });
        } : undefined}
        onCreateProject={remoteTarget ? undefined : () => setProjectModal({ mode: "create", assignMatterId: matterId })}
        onRefresh={(rootTaskId) => {
          void refreshAfterMatterMutation(rootTaskId);
          void loadMatterXray(rootTaskId);
        }}
        onResolveApproval={(id, status, chosenOptionId, note, extra) => resolveApproval(id, status, chosenOptionId, note, extra)}
        onInstructMatter={handleInstructMatter}
        onPrioritizeFollowup={handlePrioritizeFollowup}
        onCancelFollowup={handleCancelFollowup}
        onStopTurn={handleStopMatterTurn}
        onCancelAsyncCommand={handleCancelAsyncCommand}
        onFetchAsyncCommandStatus={handleFetchAsyncCommandStatus}
        onCancelAsyncSubagent={handleCancelAsyncSubagent}
        onFetchAsyncSubagentStatus={handleFetchAsyncSubagentStatus}
        onCancelWakeupWatch={handleCancelWakeupWatch}
        onCheckWakeupWatchNow={handleCheckWakeupWatchNow}
        onTriggerWakeupWatchNow={handleTriggerWakeupWatchNow}
        onStopTask={(taskId) => {
          const remoteMethod = remoteTarget ? resolveRemoteCommandMethod("agent_task_stop") : null;
          const req = remoteMethod
            ? matterRpcForTask(matterId, remoteMethod, { taskId })
            : invoke("agent_task_stop", { taskId });
          return req
            .then(() => Promise.all([refreshAfterMatterMutation(matterId), loadMatterXray(matterId)]))
            .then(() => {})
            .catch((f) => setError(errorText(f)));
        }}
        onRetryTask={(taskId) => {
          dismissPetBubbles({ taskId: matterId });
          const remoteMethod = remoteTarget ? resolveRemoteCommandMethod("agent_task_retry") : null;
          const req = remoteMethod
            ? matterRpcForTask(matterId, remoteMethod, { taskId })
            : invoke("agent_task_retry", { taskId });
          void req
            .then(() => Promise.all([refreshAfterMatterMutation(matterId), loadMatterXray(matterId)]))
            .catch((f) => setError(errorText(f)));
        }}
        onDeleteTask={(matter) => setPendingDeleteMatter(matter)}
        onLoadLogs={(runId) => { void loadRunLogs(runId, matterId); }}
        onOpenLink={(url) => {
          const link = liveToolId ? agentInternalLink(url) : null;
          if (link?.kind === "tool" && link.id === liveToolId) return;
          openExternalLink(url);
        }}
        onMarkViewed={handleMarkMatterViewed}
        onSetDisposition={configuring ? undefined : handleSetMatterDisposition}
        onRequestWait={(m, preset) => setWaitModalRequest({ matter: m, initialReason: preset?.reason })}
        onOpenNewTask={(prefill) => {
          const prefillText = prefill.text?.trim() || prefill.title?.trim() || "";
          openNewTaskModal(prefill.agentId, prefillText, prefill.projectId, {
            attachments: prefill.attachments,
            sourceMatterId: prefill.sourceMatterId,
            sourceDriftId: prefill.sourceDriftId,
            preferAutoProjectWhenUnset: true,
          });
        }}
        runtimeProviders={effectiveProviders}
        onRetryWithRuntime={handleRetryMatterWithRuntime}
        availableSkills={availableComposerSkills}
        playbooks={agentPlaybooks}
        browserSnapshot={browserSnapshot}
        onBrowserSnapshotChange={setBrowserSnapshot}
        onOpenBrowserSettings={openBrowserSettings}
        onOpenFullBrowser={openBrowserNav}
        onOpenCapabilitySettings={openCapabilitySettings}
        preferredBrowserTabId={
          matterBrowserReveal?.matterId === matterId
            ? (matterBrowserReveal.tabId ?? preferredBrowserTabId)
            : preferredBrowserTabId
        }
        browserRevealRequest={
          matterBrowserReveal?.matterId === matterId ? matterBrowserReveal : null
        }
        onConsumeBrowserReveal={() => setMatterBrowserReveal(null)}
        sideChatRevealRequest={
          matterSideChatReveal?.matterId === matterId ? matterSideChatReveal : null
        }
        onConsumeSideChatReveal={() => setMatterSideChatReveal(null)}
        browserOccluded={browserOccluded}
        tools={bundle?.tools ?? []}
        companionToolRequest={companionToolRequest}
        onConsumeCompanionToolRequest={(nonce) => setCompanionToolRequest((current) => current?.nonce === nonce ? null : current)}
        onMountedMatterChange={(mountedId) => {
          mountedMatterIdRef.current = mountedId;
          setMountedMatterId(mountedId);
          if (mountedId) navigate({ type: "visit", matterId: mountedId });
        }}
        onOpenGlobalTools={toolId => {
          if (embedded || !activeOrgId || !activeMatterSummary) return;
          if (activeMatterSummary.task.orgId && activeMatterSummary.task.orgId !== activeOrgId) return;
          const tool = taskSidebar.tool;
          navigate({ type: "promoteTool", matterId, toolId });
          setSection("tools");
          setToolsLaunchRequest({
            toolId, nonce: requestWorkbenchSwap(), focusTask: true,
            initialInput: tool?.toolId === toolId ? tool.initialInput : undefined,
          });
        }}
        onToolsChanged={() => { void loadBundle(); }}
      />
    );
    if (remoteTarget && !cloudConversationPages) {
      return (
        <ConversationPagesContext.Provider
          value={{
            readConversationPage: (cid, beforeRunId) => matterRpcForTask<Snapshot>(matterId, "snapshot", {
              channelId: cid,
              conversationPage: true,
              ...(beforeRunId ? { beforeRunId } : {}),
            }),
            readRunTrace: (runId, scope) => matterRpcForTask<RunTrace | null>(matterId, "run_trace", {
              runId,
              ...scope,
            }),
            readToolOutput: (runId, toolCallId) => matterRpcForTask<{ output: string }>(matterId, "tool_output", {
              runId,
              toolCallId,
            }),
          }}
        >
          {xrayView}
        </ConversationPagesContext.Provider>
      );
    }
    return xrayView;
  };

  const canOpenToolInSidebar = (section === "chat" && !partnerConfigMode)
    || ((section === "lobby" || section === "tasks" || section === "automations") && Boolean(mountedMatterId));

  const partnerCardActions = useMemo(() => ({
    referenceTasks: [] as BackgroundTask[],
    providers: bundle?.providers ?? [],
    onAction: handlePartnerCreationAction,
    onStartChat: (agentId: string) => openChannelTarget({ agentId }),
    onOpenTask: focusMatterById,
    onOpenSettings: () => { setSettingsPage("runtimes"); setSection("settings"); },
    onDiscoverRuntimes: handleDiscoverCli,
  }), [bundle?.providers, handlePartnerCreationAction, openChannelTarget, focusMatterById, handleDiscoverCli]);
  const markdownMatters = matters;

  const renderToolsWorkspace = (partnerContent?: ReactNode) => (
    <ToolsWorkspaceView
      toolCaptureRef={toolCaptureRef}
      key={activeOrgId}
      matters={toolMatters}
      workbenchSession={toolWorkbenchSession}
      recentMatterId={workbench.recentMatterId}
      onToolViewChange={handleToolViewChange}
      onSelectToolMatter={selectToolMatter}
      activeOrgId={activeOrgId ?? undefined}
      tools={bundle?.tools}
      projects={projects}
      playbooks={agentPlaybooks}
      agents={bundle?.agents ?? []}
      revealListSeq={toolsRailRevealSeq}
      launchRequest={toolsLaunchRequest}
      onDiscover={openMarketplace}
      onConsumeManageRequest={() => setToolsLaunchRequest(null)}
      openShortcuts={pendingToolsShortcuts}
      onConsumeOpenShortcuts={() => setPendingToolsShortcuts(false)}
      onCreateMicroTool={(brief) => openNewMicroToolTask(brief ? { brief } : undefined)}
      onToolsChanged={() => { void loadBundle(); }}
      onOpenLink={openExternalLink}
      browserSnapshot={browserSnapshot}
      onBrowserSnapshotChange={setBrowserSnapshot}
      browserOccluded={browserOccluded}
      onOpenBrowserSettings={openBrowserSettings}
      onOpenFullBrowser={openBrowserNav}
      onCreateToolTask={activeAgents.length > 0 ? createToolTask : undefined}
      onSelectToolPartner={selectToolPartner}
      toolPartner={toolView && toolPartner ? {
        agentId: toolPartner.id,
        viewKey: toolView.viewKey,
        channelId: toolChatId,
        content: partnerContent ?? (toolChannelError || (embeddedChannel && bundleErrorRef.current) ? (
          <div className="agent-empty">
            <p>{toolChannelError || tr("无法读取对话记录。", "Could not load conversation history.")}</p>
            <Button variant="glass" onClick={() => {
              if (embeddedChannel) void loadBundle(embeddedChannel.id);
              else setToolChannelError("");
            }}>{tr("重试", "Retry")}</Button>
          </div>
        ) : <AgentLoading label={tr("正在读取对话记录…", "Loading conversation history…")} />),
        onOpen: () => { if (toolChatId) openChannelTarget({ channelId: toolChatId }); },
        onClose: () => navigate({ type: "partner", view: toolView, agentId: null }),
        onReference: (context) => {
          if (!toolChatId || toolChatIdRef.current !== toolChatId || toolViewRef.current !== toolView) return;
          const reference = formatToolTaskReference({ ...toolView, context, isEnglish: locale === "en-US" });
          updateChatDraftForChannel(toolChatId, appendToolReference(reference));
          requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
        },
      } : undefined}
      toolTask={toolTaskDetail ? {
        matterId: toolTaskDetail.matter.task.id,
        viewKey: toolTaskDetail.viewKey,
        content: (
          <MainWorkbenchSource.Provider value={toolSurface}>
            {renderMatterDetailView(toolTaskDetail.matter.task.id, {
              fallbackMatter: toolTaskDetail.matter,
              embedded: true,
              liveToolId: toolTaskDetail.toolId,
            })}
          </MainWorkbenchSource.Provider>
        ),
        onOpen: () => {
          const { toolId, initialInput, orgId, matter } = toolTaskDetail;
          const matterId = matter.task.id;
          navigate({ type: "sidebar", matterId, patch: {
            open: true, extensionId: "tools",
            tool: { toolId, initialInput, nonce: requestWorkbenchSwap(), returnOrgId: orgId, returnScope: "task:" + matterId },
          } });
          openMatterXray(matterId);
        },
        onClose: () => {
          if (toolView) navigate({ type: "task", view: toolView, matterId: null });
        },
        onReference: (context) => {
          const { orgId, toolId, toolTitle, matter } = toolTaskDetail;
          if (continuationOrg.current !== orgId || toolTaskDetailRef.current?.viewKey !== toolTaskDetail.viewKey
            || toolTaskDetailRef.current.matter.task.id !== matter.task.id) return;
          const reference = formatToolTaskReference({ toolId, toolTitle, context, isEnglish: locale === "en-US" });
          composerDraftCache.update(matterDraftKey(matter.task.id), appendToolReference(reference), { immediate: true });
        },
      } : undefined}
      onCreatePlaybook={() => {
        setPlaybookEditorDraft({
          projectId: null,
          defaultMode: "chat",
          showInContext: true,
          acceptsInput: "any",
        });
      }}
      onEditPlaybook={(playbook) => openEditPlaybookDraft(playbook)}
      onRunPlaybook={(playbook) => triggerPlaybook(playbook)}
      onDeletePlaybook={handleDeletePlaybook}
      onPlaybookToSchedule={(playbook) => openScheduleFromPlaybook(playbook)}
      onMovePlaybookProject={handleMovePlaybookProject}
      onOpenProjectShortcuts={(projectId) => openProjectNav(projectId, { openShortcuts: true })}
      onToolToSchedule={(tool, input) => {
        openNewScheduleModal();
        setSchedTitle(tool.title);
        setSchedToolId(tool.id);
        setSchedToolDraft(initialToolDraft(tool, input ? JSON.stringify(input) : ""));
      }}
      onShareTool={(tool) => openTemplateShareModal({ toolIds: [tool.id] })}
      onShareToolSurface={isTauri() ? openShareViewModal : undefined}
      onSharePlaybook={(playbook) => openTemplateShareModal({ playbookIds: [playbook.id] })}
    />
  );

  const browserAwaitingTakeoverCount = useMemo(
    () => (browserSnapshot?.tabs ?? []).filter((tab) => tab.controlState === "awaiting_human").length,
    [browserSnapshot?.tabs],
  );

  const renderBrowserWorkspace = (partnerContent?: ReactNode) => (
    <BrowserWorkspaceView
      orgId={activeOrgId ?? undefined}
      snapshot={browserSnapshot}
      onSnapshotChange={setBrowserSnapshot}
      preferredTabId={preferredBrowserTabId}
      occluded={browserOccluded}
      agents={bundle?.agents ?? []}
      matters={toolMatters}
      recentMatterId={workbench.recentMatterId}
      tools={bundle?.tools ?? []}
      onSelectBrowserMatter={(matter) => {
        setBrowserSidebarMatterId(matter.task.id);
        void loadMatterXray(matter.task.id, { silent: true });
      }}
      onSelectBrowserPartner={(agent) => {
        setBrowserSidebarPartnerId(agent.id);
      }}
      onCreateBrowserTask={activeAgents.length > 0 ? (ownerId) => openNewTaskModal(ownerId) : undefined}
      onOpenGlobalTools={openGlobalToolsPage}
      onToolsChanged={() => { void loadBundle(); }}
      onOpenLink={openExternalLink}
      onOpenSettings={openBrowserSettings}
      onSidebarPartnerVisibleChange={setBrowserSidebarPartnerVisible}
      onWorkbenchSourceChange={setBrowserMainSurface}
      browserTask={browserLiveMatter ? {
        matterId: browserLiveMatter.task.id,
        viewKey: `browser:${browserLiveMatter.task.id}`,
        content: renderMatterDetailView(browserLiveMatter.task.id, {
          fallbackMatter: browserLiveMatter,
          embedded: true,
        }),
        onOpen: () => {
          openMatterXray(browserLiveMatter.task.id);
        },
        onClose: () => {
          setBrowserSidebarMatterId(null);
        },
        onReference: () => {},
      } : undefined}
      browserPartner={browserPartner ? {
        agentId: browserPartner.id,
        viewKey: `browser:${browserPartner.id}`,
        channelId: toolChatId,
        content: partnerContent ?? (toolChannelError || (embeddedChannel && bundleErrorRef.current) ? (
          <div className="agent-empty">
            <p>{toolChannelError || tr("无法读取对话记录。", "Could not load conversation history.")}</p>
            <Button variant="glass" onClick={() => {
              if (embeddedChannel) void loadBundle(embeddedChannel.id);
              else setToolChannelError("");
            }}>{tr("重试", "Retry")}</Button>
          </div>
        ) : <AgentLoading label={tr("正在读取对话记录…", "Loading conversation history…")} />),
        onOpen: () => { if (toolChatId) openChannelTarget({ channelId: toolChatId }); },
        onClose: () => { setBrowserSidebarPartnerId(null); },
        onReference: () => {},
      } : undefined}
    />
  );

  const isPrimarySidebarCollapsed = isUnifiedDesktopShell && !effectivePrimarySidebarOpen;

  return (
    <ProactiveActions.Provider value={{
      openTask: focusMatterById,
      editTrigger: async (kind,id) => {
        const latest=await loadBundle();
        if (!latest || latest.activeOrgId!==activeOrgId) return;
        if (kind==="watcher") {
          const watcher=latest.watchers?.find(r=>r.id===id && r.orgId===activeOrgId);
          if (watcher) openEditWatcherModal(watcher);
          else showWorkspaceNotice(tr("原文件夹监听已不可用","Folder watcher unavailable"));
        } else openAutomationsNav({ruleKey:formatAutomationRuleKey(kind,id),viewMode:"tasks",
          ...(kind==="signal_flow"?{editFlowId:id}:{})});
      },
      editSchedule: async (id) => {
        const latest = await loadBundle();
        if (!latest || latest.activeOrgId !== activeOrgId) return;
        const rule = latest.schedules?.find(r => r.id === id && r.orgId === activeOrgId);
        if (rule) openEditScheduleModal(rule, latest);
        else showWorkspaceNotice(tr("原定时任务已删除或不可用", "Original schedule is unavailable"));
      },
      saved: () => { void loadBundle(); },
      open: (kind, id, reuse) => {
        void (async () => {
          const current = await loadBundle();
          if (!current || current.activeOrgId !== activeOrgId) return;
          if (kind === "partner") {
            const agent = current.agents.find(a => a.id === id && !a.archived);
            if (!agent) return;
            const direct = findCanonicalDirectChannel(current.channels, id);
            openChannelTarget({ channelId: direct?.id ?? await ensureDirectChannel(agent) });
          } else if (kind === "watcher" || kind === "schedule") {
            openAutomationsNav({ ruleKey: formatAutomationRuleKey(kind, id), viewMode: "tasks" });
          } else if (kind === "shortcut") {
            const action = current.quickActions?.find(a => a.id === id);
            if (!action) {
              setError(tr("找不到原指令，请刷新", "Shortcut unavailable. Refresh and try again."));
              return;
            }
            if (reuse) {
              // Always let the user review inputs, including a zero-variable template.
              const params = resolveShortcutReuse(action, reuse, current);
              if (params) setPendingPlaybookRun(params);
              else setError(tr("原项目或执行伙伴不可用，请重新选择指令。", "Project or partner unavailable. Select the shortcut again."));
              return;
            }
            setToolsLaunchRequest(null);
            setPendingToolsShortcuts(true);
            setSection("tools");
            openEditPlaybookDraft(action);
          } else if (kind === "skill") manageResource({ kind, id });
          else setActiveMicroToolId(id);
        })().catch(failure => setError(errorText(failure)));
      },
    }}>
    <KeylineMarkdownWorkspaceProvider
      agents={bundle?.agents ?? []}
      matters={markdownMatters}
      partnerCreation={partnerCardActions}
      tools={bundle?.tools ?? []}
      busyByAgent={effectiveActiveRunCounts.byAgent}
      onOpenToolInSidebar={canOpenToolInSidebar ? openToolInConversationSidebar : undefined}
      resolveBrowserLinkUrl={resolveBrowserLinkUrl}
      onShareInlineTool={isTauri() ? ({ toolId, toolSlug, toolTitle, surface }) => {
        openShareViewModal({
          kind: "tool_surface",
          toolId,
          toolSlug,
          toolTitle,
          surface,
        });
      } : undefined}
    >
    <div
      ref={bindDeskRef}
      className="pp-desk"
      data-windows-layout={winNav.layout}
      data-sidebar-layout={isUnifiedDesktopShell ? "single" : "dual"}
      data-sidebar-collapsed={isPrimarySidebarCollapsed ? "true" : undefined}
      data-sidebar-resizing={unifiedSidebarResizing ? "true" : undefined}
      data-full-bleed={hideSidebar ? "true" : undefined}
      data-onboarding-canvas={isOnboardingCard ? "true" : undefined}
      data-workspace-loading={isWorkspaceLoading ? "true" : undefined}
      style={isUnifiedDesktopShell ? ({ "--pp-unified-sidebar-width": `${unifiedSidebarBudget.width}px` } as CSSProperties) : undefined}
    >
      {/* Floating Rounded Sidebar Card (macOS System Settings Grammar) */}
      {!hideSidebar && (
        <aside
          className="pp-sidebar"
          data-layout-mode={isUnifiedDesktopShell ? "single" : "dual"}
          data-unified-tasks={showUnifiedSidebarTree ? "true" : undefined}
          data-collapsed={isPrimarySidebarCollapsed ? "true" : undefined}
          aria-hidden={isPrimarySidebarCollapsed || undefined}
          inert={isPrimarySidebarCollapsed || undefined}
          {...winNav.sidebarProps}
          aria-label={tr("Keyline 主导航", "Keyline Main Navigation")}
        >
          <div className="pp-sidebar-traffic-drag" data-tauri-drag-region>
            {platformCaps.isDev && (
              <Tooltip
                className="pp-sidebar-dev-anchor"
                placement="down"
                content={platformCaps.yieldingToRelease
                  ? tr("Keyline Dev · 共存避让中（闪派热键与右键手势由正式版接管，数据目录独立隔离）", "Keyline Dev · Yielding to Release (Quick Dispatch hotkeys and context gestures are handled by the release app; data directory is isolated)")
                  : tr("Keyline Dev · 独立运行中（独立数据目录 dev.keyline.launcher.dev，不影响正式版）", "Keyline Dev · Standalone Mode (isolated data directory dev.keyline.launcher.dev; does not affect the release app)")}
                renderAnchor={(tooltipProps) => (
                  <span
                    {...tooltipProps}
                    className="pp-sidebar-dev-pill"
                    data-yielding={platformCaps.yieldingToRelease ? "true" : undefined}
                  >
                    <span className="pp-sidebar-dev-dot" aria-hidden="true" />
                    <span className="pp-sidebar-dev-label">DEV</span>
                    {platformCaps.yieldingToRelease && (
                      <>
                        <span className="pp-sidebar-dev-sep" aria-hidden="true" />
                        <span className="pp-sidebar-dev-state">{tr("避让", "Yielding")}</span>
                      </>
                    )}
                  </span>
                )}
              />
            )}
            {isUnifiedDesktopShell && (
              <DeskListSidebarToggle
                open={true}
                onToggle={handleToggleUnifiedSidebar}
                label={tr("侧边栏", "Sidebar")}
                className="pp-sidebar-collapse-toggle"
              />
            )}
          </div>

        <nav className="pp-sidebar-nav" aria-label={tr("主功能导航", "Primary Navigation")}>
          <div className="pp-sidebar-nav-primary">
            <button
              type="button"
              className="pp-nav-item pp-nav-item-lobby"
              data-tour-target="lobby"
              title={tr("{name} · 随时直接对话，不占任务列表", "{name} · Chat directly anytime without cluttering tasks", { name: globalLobbyLabel })}
              aria-current={!showFirstAgentOnboarding && section === "lobby" ? "page" : undefined}
              disabled={activeAgents.length === 0}
              onClick={openGlobalLobbyNav}
            >
              {globalLobbyAgent ? (
                <PartnerAvatar
                  agent={globalLobbyAgent}
                  size="xs"
                  className="pp-nav-lobby-avatar"
                />
              ) : (
                <NavIcon kind="lobby" />
              )}
              <span className="pp-nav-label">{globalLobbyLabel}</span>
              {globalLobbyRunning && (
                <span
                  className="pp-nav-live-dot"
                  data-status="running"
                  aria-label={tr("运行中", "Running")}
                />
              )}
            </button>

            <div className="pp-sidebar-nav-divider" role="separator" aria-hidden="true" />

            {(() => {
              const taskBadgeCount = (tasksNavBadge.decisionCount + tasksNavBadge.newReplyCount) > 0
                ? tasksNavBadge.decisionCount + tasksNavBadge.newReplyCount
                : tasksNavBadge.total;
              const taskBadgeWarn = tasksNavBadge.decisionCount > 0 || tasksNavBadge.hasUrgent;
              const isTasksCurrent = !showFirstAgentOnboarding
                && section === "tasks"
                && (isUnifiedDesktopShell || taskProjectFilter === "all" || taskProjectFilter === "unassigned");
              const handleTasksNavClick = firstPartnerTask
                ? () => void focusCreatedMatter(firstPartnerTask)
                : openTasksNav;
              return (
                <div className="pp-nav-item-row" data-active={isTasksCurrent ? "true" : undefined}>
                  <button
                    type="button"
                    className="pp-nav-item pp-nav-item-tasks"
                    data-tour-target="tasks"
                    title={attentionCounts
                      ? tr("任务 · {counts} ({shortcut}1)", "Tasks · {counts} ({shortcut}1)", { counts: attentionCounts, shortcut: macShortcut })
                      : tr("全部任务总盘面 ({shortcut}1)", "All Tasks Overview ({shortcut}1)", { shortcut: macShortcut })}
                    aria-label={attentionCounts ? tr("任务 · {counts}", "Tasks · {counts}", { counts: attentionCounts }) : undefined}
                    aria-current={isTasksCurrent ? "page" : undefined}
                    disabled={activeAgents.length === 0 && !firstPartnerTask}
                    onClick={handleTasksNavClick}
                  >
                    <NavIcon kind="tasks" />
                    <span className="pp-nav-label">{tr("任务", "Tasks")}</span>
                  </button>
                  <Tooltip
                    content={activeAgents.length === 0
                      ? tr("请先添加第一位伙伴", "Add your first Partner to this workspace first")
                      : tr("新建任务", "New Task")}
                    placement="right"
                    renderAnchor={(tooltipProps) => (
                      <button
                        {...tooltipProps}
                        type="button"
                        className="pp-nav-row-add"
                        data-tour-target="new-task"
                        aria-label={tr("新建任务", "New Task")}
                        disabled={activeAgents.length === 0}
                        onClick={() => openNewTaskModal()}
                      >
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          aria-hidden="true"
                        >
                          <path d="M8 3.25v9.5M3.25 8h9.5" />
                        </svg>
                      </button>
                    )}
                  />
                  {taskBadgeCount > 0 && (
                    <span
                      className="pp-tab-badge pp-nav-row-badge"
                      data-tone={taskBadgeWarn ? "warn" : undefined}
                      aria-hidden="true"
                      onClick={activeAgents.length === 0 && !firstPartnerTask ? undefined : handleTasksNavClick}
                    >
                      {Math.min(99, taskBadgeCount)}{taskBadgeCount > 99 && "+"}
                    </span>
                  )}
                </div>
              );
            })()}

            <button
              type="button"
              className="pp-nav-item"
              data-tour-target="tools"
              title={tr("工具 ({shortcut}2)", "Tools ({shortcut}2)", { shortcut: macShortcut })}
              aria-current={section === "tools" ? "page" : undefined}
              onClick={() => {
                setXrayMatterId(null);
                setPartnerConfigMode(null);
                setToolsRailRevealSeq((n) => n + 1);
                setSection("tools");
              }}
            >
              <NavIcon kind="tools" />
              <span className="pp-nav-label">{tr("工具", "Tools")}</span>
            </button>

            <button
              type="button"
              className="pp-nav-item"
              data-tour-target="automations"
              title={automationsNavActivity.tooltipSuffix
                ? tr("自动化 · {suffix} ({shortcut}3)", "Automations · {suffix} ({shortcut}3)", { suffix: automationsNavActivity.tooltipSuffix, shortcut: macShortcut })
                : tr("自动化 ({shortcut}3)", "Automations ({shortcut}3)", { shortcut: macShortcut })}
              aria-current={!showFirstAgentOnboarding && section === "automations" ? "page" : undefined}
              disabled={activeAgents.length === 0 && !canReviewSchedules}
              onClick={() => openAutomationsNav()}
            >
              <NavIcon kind="automations" />
              <span className="pp-nav-label">{tr("自动化", "Automations")}</span>
              {automationsNavActivity.attentionCount > 0 ? (
                <span className="pp-tab-badge" data-tone="warn">
                  {automationsNavActivity.attentionCount}
                </span>
              ) : automationsNavActivity.unseenReviewCount > 0 ? (
                <span className="pp-tab-badge">
                  {automationsNavActivity.unseenReviewCount}
                </span>
              ) : automationsNavActivity.status === "running" ? (
                <span
                  className="pp-nav-live-dot"
                  data-status="running"
                  aria-label={automationsNavActivity.tooltipSuffix}
                />
              ) : null}
            </button>

            <button
              type="button"
              className="pp-nav-item"
              data-tour-target="browser"
              title={tr("浏览器 ({shortcut}4)", "Browser ({shortcut}4)", { shortcut: macShortcut })}
              aria-current={!showFirstAgentOnboarding && section === "browser" ? "page" : undefined}
              onClick={() => openBrowserNav()}
            >
              <NavIcon kind="browser" />
              <span className="pp-nav-label">{tr("浏览器", "Browser")}</span>
              {browserAwaitingTakeoverCount > 0 && (
                <span className="pp-tab-badge" data-tone="warn">
                  {browserAwaitingTakeoverCount}
                </span>
              )}
            </button>

            <button
              type="button"
              className="pp-nav-item"
              data-tour-target="external"
              title={allExternalChannels.length > 0
                ? tr("外部消息 ({shortcut}5)", "External Messages ({shortcut}5)", { shortcut: macShortcut })
                : tr("外部消息（尚未接入频道，点击前往外部连接）", "External Messages (no channels connected yet — click to open Connections)")}
              aria-current={!showFirstAgentOnboarding && section === "chat" && !partnerConfigMode ? "page" : undefined}
              disabled={activeAgents.length === 0}
              onClick={openExternalMessagesNav}
            >
              <NavIcon kind="chat" />
              <span className="pp-nav-label">{tr("外部消息", "External")}</span>
              {externalPendingApprovalsCount > 0 ? (
                <span
                  className="pp-nav-live-dot"
                  data-status="warn"
                  aria-label={tr("有待审批的外部消息", "External messages awaiting approval")}
                />
              ) : hasExternalRunning ? (
                <span
                  className="pp-nav-live-dot"
                  data-status="running"
                  aria-label={tr("运行中", "Running")}
                />
              ) : hasExternalUnread ? (
                <span
                  className="pp-nav-live-dot"
                  data-status="unread"
                  aria-label={tr("有未读外部消息", "Unread external messages")}
                />
              ) : null}
            </button>

            <button
              type="button"
              className="pp-nav-item"
              data-tour-target="marketplace"
              title={tr("模板广场 ({shortcut}6)", "Template Marketplace ({shortcut}6)", { shortcut: macShortcut })}
              aria-current={!showFirstAgentOnboarding && section === "marketplace" ? "page" : undefined}
              onClick={() => openMarketplace()}
            >
              <NavIcon kind="marketplace" />
              <span className="pp-nav-label">{tr("广场", "Marketplace")}</span>
            </button>
          </div>

          {!showFirstAgentOnboarding && activeAgents.length > 0 && (
            <div className="pp-sidebar-sections-scroll">
              {showUnifiedSidebarTree ? (
                <div className="pp-unified-tasks-slot">
                  <UnifiedSidebarTasksTree
                    matters={matters}
                    providersById={providersById}
                    projects={projects}
                    agents={bundle?.agents ?? []}
                    channels={bundle?.channels ?? []}
                    sideChatChannels={bundle?.sideChatChannels ?? []}
                    externalChannelLinks={bundle?.externalChannelLinks ?? []}
                    inboxItems={inboxItems}
                    approvals={pendingApprovals}
                    activeMatterId={section === "tasks" && !projectWikiActive && !projectShortcutsActive && !projectSkillsActive && !selectedExternalTaskItemId ? (xrayMatterId ?? selectedTaskId) : null}
                    activeExternalItemId={section === "tasks" && !projectWikiActive && !projectShortcutsActive && !projectSkillsActive ? selectedExternalTaskItemId : null}
                    activeSpaceStageProjectId={section === "tasks" && (projectWikiActive || projectShortcutsActive || projectSkillsActive) && taskProjectFilter !== "all" && taskProjectFilter !== "unassigned" ? taskProjectFilter : null}
                    agentFilter={taskAgentFilter}
                    onAgentFilterChange={setTaskAgentFilter}
                    projectFilter={taskProjectFilter}
                    onProjectFilterChange={setTaskProjectFilter}
                    taskDropHoverProjectId={taskProjectDrag.hoverProjectId}
                    draggingTaskCurrentProjectId={taskProjectDrag.dragState?.currentProjectId ?? null}
                    draggingMatterId={taskProjectDrag.draggingMatterId}
                    onTaskRowPointerDown={taskProjectDrag.handleTaskPointerDown}
                    consumeSuppressedTaskClick={taskProjectDrag.consumeSuppressedClick}
                    onSelectMatter={(matterId) => {
                      setSelectedExternalTaskItemId(null);
                      setPartnerConfigMode(null);
                      setProjectWikiActive(false);
                      setProjectShortcutsActive(false);
                      setProjectSkillsActive(false);
                      const remoteTarget = resolveTaskRemoteTarget(matterId);
                      setFocusedMatterFile(null);
                      setFocusedApprovalId(null);
                      setSelectedTaskId(matterId);
                      setXrayMatterId(matterId);
                      if (section !== "tasks") setSection("tasks");
                      if (remoteTarget && !remoteTarget.online) {
                        showDotWhisper(tr(
                          "「{name}」离线，当前为本地只读缓存摘要，打开该电脑端 Keyline 后可查看完整详情。",
                          "“{name}” is offline. Showing cached summary only — open Keyline on that computer for full details.",
                          { name: remoteTarget.deviceName },
                        ));
                        return;
                      }
                      void loadMatterXray(matterId);
                    }}
                    onSelectExternalItem={(itemId) => {
                      setPartnerConfigMode(null);
                      setProjectWikiActive(false);
                      setProjectShortcutsActive(false);
                      setProjectSkillsActive(false);
                      setSelectedExternalTaskItemId(itemId);
                      if (section !== "tasks") setSection("tasks");
                    }}
                    onOpenMatterXray={openMatterXray}
                    onCreateProject={() => setProjectModal({ mode: "create" })}
                    onCreateProjectForMatter={(matterId) => setProjectModal({ mode: "create", assignMatterId: matterId })}
                    onEditProject={(project) => setProjectModal({ mode: "edit", project })}
                    onToggleProjectArchived={handleToggleProjectArchived}
                    onSetMatterDisposition={handleSetMatterDisposition}
                    onCompleteMatters={handleCompleteMatters}
                    onRequestWaitMatter={(m) => setWaitModalRequest({ matter: m })}
                    onMoveMatterToProject={handleMoveMatterToProject}
                    onRenameMatter={handleRenameMatter}
                    onDeleteMatter={(matter) => setPendingDeleteMatter(matter)}
                    onCreateTask={(assigneeId, projectId) => openNewTaskModal(assigneeId, undefined, projectId)}
                  />
                </div>
              ) : (
              <div className="pp-sidebar-projects" data-tour-target="projects" aria-label={tr("工作空间", "Spaces")}>
              <div className="pp-sidebar-section-head">
                <span className="pp-sidebar-section-title">{tr("空间", "Spaces")}</span>
                <Tooltip content={tr("新建空间（独立文件夹可选、Wiki 与按需只读关联来源）", "New Space (optional folder, Wiki & on-demand read-only links)")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-sidebar-section-add"
                    aria-label={tr("新建空间", "New Space")}
                    onClick={() => setProjectModal({ mode: "create" })}
                  >
                    +
                  </button>
                )} />
              </div>

              {activeProjects.length === 0 ? (
                <>
                  <button
                    type="button"
                    className="pp-sidebar-project-empty"
                    onClick={() => setProjectModal({ mode: "create" })}
                  >
                    <span aria-hidden="true">+</span>
                    <span>{tr("新建空间", "New Space")}</span>
                  </button>
                  <p className="pp-sidebar-project-hint">
                    {tr("按业务或流程建干净空间 · 可选绑定文件夹 · 按需关联其他空间", "Clean context per project or workflow · Optional folder · Link peer spaces on demand")}
                  </p>
                </>
              ) : (
                <div
                  ref={projectDrag.listRef}
                  className="pp-sidebar-project-list"
                  data-reorderable={activeProjects.length > 1 || undefined}
                  data-dragging={projectDrag.isDragging || undefined}
                >
                  {activeProjects.map((proj, projIndex) => {
                    const isSelected = section === "tasks" && taskProjectFilter === proj.id;
                    const activity = projectNavActivity.get(proj.id);
                    const dotStatus = activity?.tone ?? "idle";
                    const statusSummary = formatProjectNavStatusSummary(activity);
                    const linkedCount = proj.contextScopeMode === "linked"
                      ? (proj.linkedProjectIds?.length ?? 0) + (proj.linkedChannelIds?.length ?? 0)
                      : 0;
                    const projectTooltip = [
                      statusSummary,
                      linkedCount > 0 ? tr("关联 {count} 个只读来源", "{count} linked read-only sources", { count: linkedCount }) : "",
                      proj.summary || proj.defaultCwd || proj.name,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    const isDraggingSelf = projectDrag.draggingAgentId === proj.id;
                    const isTaskDropHovered = taskProjectDrag.hoverProjectId === proj.id;
                    const isTaskDropTarget = isTaskDropHovered
                      && !isSameTaskProject(taskProjectDrag.dragState?.currentProjectId, proj.id);
                    const isTaskDropCurrent = isTaskDropHovered && !isTaskDropTarget;
                    return (
                      <div
                        key={proj.id}
                        ref={(node) => projectDrag.setItemRef(proj.id, node)}
                        className="pp-project-nav-wrap"
                        data-project-drop-id={proj.id}
                        data-selected={isSelected || undefined}
                        data-dragging={isDraggingSelf || undefined}
                        data-drop-target={isTaskDropTarget || undefined}
                        data-drop-current={isTaskDropCurrent || undefined}
                        style={projectDrag.getItemDragStyle(proj.id, projIndex)}
                      >
                        <button
                          type="button"
                          className="pp-nav-item pp-project-nav-item"
                          aria-current={isSelected ? "page" : undefined}
                          aria-label={statusSummary ? tr("{name}（{status}）", "{name} ({status})", { name: proj.name, status: statusSummary }) : undefined}
                          title={projectTooltip}
                          draggable={false}
                          onDragStart={(e) => {
                            if (activeProjects.length > 1) e.preventDefault();
                          }}
                          onPointerDown={(e) => projectDrag.handleRowPointerDown(proj.id, e)}
                          onKeyDown={(e) => projectDrag.handleRowKeyDown(proj.id, e)}
                          onClick={() => {
                            if (projectDrag.consumeSuppressedClick()) return;
                            openProjectNav(proj.id);
                          }}
                        >
                          <span
                            className="pp-project-nav-dot"
                            data-status={dotStatus}
                            aria-hidden="true"
                          />
                          {proj.icon && proj.icon !== "📁" && proj.icon !== "folder" && (
                            <span style={{ fontSize: 13, lineHeight: 1, flexShrink: 0 }} aria-hidden="true">{proj.icon}</span>
                          )}
                          <span className="pp-nav-label">{proj.name}</span>
                          {linkedCount > 0 && (
                            <span
                              style={{ fontSize: 10, opacity: 0.65, flexShrink: 0, marginLeft: "auto", paddingRight: 2 }}
                              aria-hidden="true"
                            >
                              ↗{linkedCount}
                            </span>
                          )}
                        </button>
                        <Tooltip content={tr("空间设置 · {name}", "Space Settings · {name}", { name: proj.name })} placement="down" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-project-nav-edit"
                            aria-label={tr("编辑空间 {name}", "Edit Space {name}", { name: proj.name })}
                            onClick={(e) => {
                              e.stopPropagation();
                              setProjectModal({ mode: "edit", project: proj });
                            }}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                              <circle cx="12" cy="12" r="3" />
                            </svg>
                          </button>
                        )} />
                      </div>
                    );
                  })}
                </div>
              )}

              {archivedProjects.length > 0 && (
                <div className="pp-sidebar-archived-wrap">
                  <button
                    type="button"
                    className="pp-sidebar-archived-toggle"
                    aria-expanded={archivedProjectsOpen}
                    onClick={() => setArchivedProjectsOpen((v) => !v)}
                  >
                    <svg
                      width="9.5"
                      height="9.5"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      style={{ transform: archivedProjectsOpen ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                      aria-hidden="true"
                    >
                      <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                    </svg>
                    <span>{tr("已归档 ({count})", "Archived ({count})", { count: archivedProjects.length })}</span>
                  </button>
                  {archivedProjectsOpen && (
                    <div className="pp-sidebar-project-list">
                      {archivedProjects.map((proj) => {
                        const isSelected = section === "tasks" && taskProjectFilter === proj.id;
                        const activity = projectNavActivity.get(proj.id);
                        const dotStatus = activity?.tone ?? "idle";
                        const statusSummary = formatProjectNavStatusSummary(activity);
                        const archivedTooltip = [tr("已归档", "Archived"), proj.name, statusSummary]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <div key={proj.id} className="pp-project-nav-wrap" data-selected={isSelected || undefined} data-archived="true">
                            <button
                              type="button"
                              className="pp-nav-item pp-project-nav-item"
                              aria-current={isSelected ? "page" : undefined}
                              aria-label={statusSummary ? tr("已归档 {name}（{status}）", "Archived {name} ({status})", { name: proj.name, status: statusSummary }) : undefined}
                              title={archivedTooltip}
                              onClick={() => openProjectNav(proj.id)}
                            >
                              <span
                                className="pp-project-nav-dot"
                                data-status={dotStatus}
                                aria-hidden="true"
                              />
                              <span className="pp-nav-label">{proj.name}</span>
                            </button>
                            <Tooltip content={tr("空间设置 · {name}", "Space Settings · {name}", { name: proj.name })} placement="down" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-project-nav-edit"
                                aria-label={tr("编辑空间 {name}", "Edit Space {name}", { name: proj.name })}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setProjectModal({ mode: "edit", project: proj });
                                }}
                              >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </button>
                            )} />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
              )}
            </div>
          )}

        </nav>

        {/* Bottom App Controls: Updates + Unified Single-Row Footer (Account + Devices / Settings) */}
        <div className="pp-sidebar-foot">
          <RuntimeBackgroundUpdateCard />
          <StagedUpdateBanner
            updateState={effectiveUpdateState}
            busyAction={updateBannerBusy}
            onToggleDrain={(enabled) => { void handleToggleUpdateDrain(enabled); }}
            onApplyNow={() => { void handleApplyStagedUpdateNow(); }}
            onDismiss={() => { void handleDismissStagedUpdate(); }}
            appUpdate={startupAppUpdate}
            appUpdateBusy={startupAppUpdateBusy}
            onApplyAppUpdate={() => { void handleApplyStartupAppUpdate(); }}
            onDismissAppUpdate={handleDismissStartupAppUpdate}
          />
          {!showFirstAgentOnboarding && activeAgents.length > 0 && !workspaceExploreState.stripDismissed && !exploreProgress.allDone && (
            <SidebarExploreStrip
              done={exploreProgress.done}
              total={exploreProgress.total}
              onOpen={() => setGuideModalTab("concepts")}
              onDismiss={() => updateWorkspaceExploreState((prev) => dismissWorkspaceExploreStrip(prev))}
            />
          )}
          <div className="pp-sidebar-foot-bar" data-has-account={showSidebarAccountDock || undefined}>
            {showSidebarAccountDock && (
              <div className="pp-sidebar-account-slot">
                <SidebarAccountDock
                  compact
                  onOpenServices={() => { setSettingsPage("services"); setSection("settings"); }}
                  onOpenTeams={openTeams}
                  onOpenGuide={() => {
                    setGuideInitialStep("flash_launcher");
                    setGuideModalTab(!exploreProgress.allDone ? "concepts" : !quickStartState.dismissed && !quickStartProgress.allDone ? "quickstart" : "shortcuts");
                  }}
                  guideShortcut={macShortcut}
                  cloudStatus={cloudStatus}
                  isAccountSettingsActive={isCloudSignedIn && section === "settings" && settingsPage === "account"}
                  onCloudStatusChange={setCloudStatus}
                  onSignIn={isTauri() ? () => openRemoteAccessSignIn() : undefined}
                  onOpenAccountSettings={() => {
                    setSettingsPage("account");
                    setSection("settings");
                  }}
                />
              </div>
            )}
            <div
              className="pp-sidebar-foot-utilities"
              data-compact={(showSidebarAccountDock || Boolean(sidebarComputerMenu)) || undefined}
              role="group"
              aria-label={sidebarComputerMenu ? tr("设备与设置", "Devices & Settings") : tr("系统设置", "Settings")}
            >
              {sidebarComputerMenu && renderWorkspaceSwitcher("up", "icon")}
              <Tooltip
                content={tr("系统设置 ({shortcut},)", "Settings ({shortcut},)", { shortcut: macShortcut })}
                placement="up"
                renderAnchor={(anchorProps) => (
                  <button
                    {...anchorProps}
                    type="button"
                    className="pp-foot-util-btn"
                    aria-label={tr("系统设置", "Settings")}
                    aria-current={settingsActive ? "page" : undefined}
                    onClick={() => {
                      if (settingsActive) {
                        setSection("tasks");
                      } else {
                        setSettingsPage("general");
                        setSection("settings");
                      }
                    }}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                    {!showSidebarAccountDock && !sidebarComputerMenu && (
                      <span className="pp-foot-util-label">{tr("设置", "Settings")}</span>
                    )}
                  </button>
                )}
              />
            </div>
          </div>
        </div>
        {isUnifiedDesktopShell && !isPrimarySidebarCollapsed && (
          <div
            className="pp-sidebar-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label={tr("拖拽调节侧边栏宽度", "Drag to resize sidebar")}
            title={tr("拖拽调节宽度，双击恢复默认", "Drag to resize; double-click to reset")}
            data-dragging={unifiedSidebarResizing || undefined}
            onPointerDown={handleUnifiedSidebarResizeDown}
            onPointerMove={handleUnifiedSidebarResizeMove}
            onPointerUp={finishUnifiedSidebarResize}
            onPointerCancel={finishUnifiedSidebarResize}
            onDoubleClick={resetUnifiedSidebarWidth}
          />
        )}
      </aside>
      )}

        {/* Right Content Column: Clean Opaque Canvas + Top Bar + Main Stage */}
        {winNav.open && !hideSidebar && (
          <div className="pp-win-nav-shade" aria-hidden="true" onClick={() => {
            winNav.setExpanded(false);
            requestAnimationFrame(() => winNav.trigger.current?.focus());
          }} />
        )}
        <div ref={contentColumnRef} className="pp-content-column" inert={(winNav.open && !hideSidebar) || undefined}>
          <div className="pp-primary-column">
          <header className="pp-shell-header" data-tauri-drag-region>
            {winNav.compact && !hideSidebar && (
              <button type="button" ref={winNav.trigger} className="pp-topbar-icon-btn pp-win-navigation"
                aria-label={tr("打开主导航", "Open navigation")} aria-controls="windows-primary-nav"
                aria-expanded={winNav.open} onClick={() => winNav.setExpanded(true)}>
                <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                  strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
                  <path d="M2 3.5h12M2 8h12M2 12.5h12" />
                </svg>
              </button>
            )}
            {(hideSidebar || isPrimarySidebarCollapsed) && (
              <div className="pp-shell-traffic-spacer" data-tauri-drag-region aria-hidden="true" />
            )}
            {isPrimarySidebarCollapsed && !hideSidebar && (
              <div className="pp-shell-collapsed-toggle">
                <DeskListSidebarToggle
                  open={false}
                  onToggle={handleToggleUnifiedSidebar}
                  label={tr("侧边栏", "Sidebar")}
                />
              </div>
            )}
            {hideSidebar && computerMenu && renderWorkspaceSwitcher("down")}
            <div className="pp-shell-header-slot" ref={setHeaderSlotEl} data-tauri-drag-region />
          </header>

          {workstationNotice && <div className="kl-remote-notice" role="status">{workstationNotice}</div>}
          <SpacePeerActiveBanner
            calls={bundle?.snapshot.activeSpacePeerCalls ?? bundle?.activeSpacePeerCalls ?? []}
            busy={spacePeerStopBusy}
            onEmergencyStop={(spaceKey) => { void handleEmergencyStopSpacePeer(spaceKey); }}
          />
          <main className="pp-main" data-tauri-drag-region={isWorkspaceLoading ? "" : undefined}>
            <DeskHeaderProvider
              slot={headerSlotEl}
              sideColumnSlot={sideColumnSlotEl}
              pinnedSlot={pinnedHeaderSlotEl}
              contentColumnWidth={contentColumnWidth}
            >
              <ToolWorkbenchProvider orgId={activeOrgId} transfer={workbenchTransfer}>
        {isOnboardingCard && (
          <FirstUseStage
            key={isTauri() ? "desktop/" + activeOrg?.id : teamAccount + "/" + cloudStatus?.workstationId}
            queuedTitles={matters.filter(m => m.task.cloudQueued).slice(0, 3).map(m => m.task.title)}
            orgId={activeOrg?.id}
            providers={bundle?.providers ?? []}
            cloudStatus={cloudStatus}
            onOpenTeams={openTeams}
            onResumeCreation={firstPartnerTask ? () => void focusCreatedMatter(firstPartnerTask) : undefined}
            legacy={activeOrg && !computerMenu && !workstationOffline ? {
              workspaces: organizations, active: activeOrg,
              select: (id) => { void handleSelectOrg(id); },
              edit: setEditingOrg,
            } : undefined}
            onSettings={page => {
              setSettingsPage(page);
              setSection("settings");
            }}
            onOpenDevice={openRemoteDevice}
            onReady={async ({ orgId, agentId }) => {
              const next = await loadBundle("", orgId);
              if (!next) return;
              const direct = agentId ? findCanonicalDirectChannel(next.channels, agentId)
                : resolveActiveDirectChannel(next.channels, "", next.agents);
              setFirstChatId(agentId ? direct?.id : undefined);
              setChannelId(direct?.id ?? "");
              setSection("tasks");
              setXrayMatterId(null);
              setSelectedTaskId(null);
              const resolvedAgentId = agentId ?? next.secretaryAgentId ?? next.agents.find((a) => !a.archived)?.id;
              requestAnimationFrame(() => {
                openNewTaskModal(resolvedAgentId, undefined, undefined, { overrideAgents: next.agents });
              });
            }}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "lobby" && (
          <div className="pp-lobby-stage">
            {activeLobbyMatterId ? (
              renderMatterDetailView(activeLobbyMatterId, {})
            ) : (
              <div className="pp-lobby-loading">
                {tr("正在打开与{name}的对话…", "Opening chat with {name}…", { name: globalLobbyLabel })}
              </div>
            )}
          </div>
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "tasks" && (
          <TasksView
            matters={matters}
            providersById={providersById}
            projects={projects}
            playbooks={agentPlaybooks}
            agents={bundle?.agents ?? []}
            channels={bundle?.channels ?? []}
            sideChatChannels={bundle?.sideChatChannels ?? []}
            externalChannelLinks={bundle?.externalChannelLinks ?? []}
            inboxItems={inboxItems}
            approvals={pendingApprovals}
            selectedMatterId={xrayMatterId ?? selectedTaskId}
            selectedMatterDetail={xrayByMatter[xrayMatterId ?? selectedTaskId ?? ""]?.matter}
            onSelectMatter={(matterId) => {
              const remoteTarget = resolveTaskRemoteTarget(matterId);
              setFocusedMatterFile(null);
              setFocusedApprovalId(null);
              setSelectedTaskId(matterId);
              setXrayMatterId(matterId);
              if (remoteTarget && !remoteTarget.online) {
                showDotWhisper(tr(
                  "「{name}」离线，当前为本地只读缓存摘要，打开该电脑端 Keyline 后可查看完整详情。",
                  "“{name}” is offline. Showing cached summary only — open Keyline on that computer for full details.",
                  { name: remoteTarget.deviceName },
                ));
                return;
              }
              void loadMatterXray(matterId);
            }}
            showWiki={projectWikiActive}
            onShowWikiChange={(show) => setProjectWikiActive(show)}
            showShortcuts={projectShortcutsActive}
            onShowShortcutsChange={setProjectShortcutsActive}
            showSpaceSkills={projectSkillsActive}
            onShowSpaceSkillsChange={setProjectSkillsActive}
            spaceSkillCountByProject={spaceSkillCountByProject}
            onSkillsCatalogChanged={syncSpaceSkillCounts}
            wikiRevealRequest={wikiRevealRequest}
            onConsumeWikiRevealRequest={() => setWikiRevealRequest(null)}
            onOpenLink={openExternalLink}
            onCreateTaskFromWiki={({ projectId, initialText }) => openNewTaskModal(undefined, initialText, projectId)}
            onCreatePlaybook={(projectId) => {
              setPlaybookEditorDraft({
                projectId,
                defaultMode: "task",
                showInContext: true,
                acceptsInput: "any",
              });
            }}
            onRunPlaybook={(playbook) => triggerPlaybook(playbook)}
            onEditPlaybook={(playbook) => openEditPlaybookDraft(playbook)}
            onDeletePlaybook={handleDeletePlaybook}
            onPlaybookToSchedule={(playbook) => openScheduleFromPlaybook(playbook)}
            onMovePlaybookProject={handleMovePlaybookProject}
            onProjectsChanged={() => { void loadBundle(); }}
            emptyGuide={!quickStartState.dismissed ? (
              <QuickStartGuideCard
                onDismiss={() => updateQuickStartState((prev) => ({ ...prev, dismissed: true }))}
                onOpenConcepts={() => setGuideModalTab("concepts")}
                onOpenGuide={(stepId) => {
                  setGuideInitialStep(stepId ?? "flash_launcher");
                  setGuideModalTab("quickstart");
                }}
                onOpenShortcuts={() => setGuideModalTab("shortcuts")}
                onStartTour={startWorkspaceTour}
                onCreateProject={() => setProjectModal({ mode: "create" })}
                onOpenTools={() => {
                  setXrayMatterId(null);
                  setPartnerConfigMode(null);
                  setToolsRailRevealSeq((n) => n + 1);
                  setSection("tools");
                }}
              />
            ) : undefined}
            projectScopedBySidebar={taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"}
            sidebarLayoutMode={isUnifiedDesktopShell ? "single" : "dual"}
            unifiedSidebarOpen={effectivePrimarySidebarOpen}
            onToggleUnifiedSidebar={handleToggleUnifiedSidebar}
            selectedExternalItemId={selectedExternalTaskItemId}
            onSelectedExternalItemIdChange={setSelectedExternalTaskItemId}
            revealListSeq={tasksRailRevealSeq}
            renderMatterDetail={renderMatterDetailView}
            agentFilter={taskAgentFilter}
            onAgentFilterChange={setTaskAgentFilter}
            projectFilter={taskProjectFilter}
            onProjectFilterChange={setTaskProjectFilter}
            onCreateProject={() => setProjectModal({ mode: "create" })}
            onCreateProjectForMatter={(matterId) => setProjectModal({ mode: "create", assignMatterId: matterId })}
            onEditProject={(project) => setProjectModal({ mode: "edit", project })}
            onBootstrapProject={handleBootstrapProject}
            onToggleProjectArchived={handleToggleProjectArchived}
            onOpenMatterXray={openMatterXray}
            onOpenChannel={openChannelTarget}
            onSetMatterDisposition={handleSetMatterDisposition}
            onCompleteMatters={handleCompleteMatters}
            onRequestWaitMatter={(m) => setWaitModalRequest({ matter: m })}
            onMoveMatterToProject={handleMoveMatterToProject}
            onRenameMatter={handleRenameMatter}
            onDeleteMatter={(matter) => setPendingDeleteMatter(matter)}
            draggingMatterId={taskProjectDrag.draggingMatterId}
            onTaskRowPointerDown={taskProjectDrag.handleTaskPointerDown}
            consumeSuppressedTaskClick={taskProjectDrag.consumeSuppressedClick}
            onResolveApproval={(id, status, chosenOptionId, note, extra) =>
              resolveApproval(id, status, chosenOptionId, note, extra)
            }
            onCreateTask={(assigneeId, projectId) => openNewTaskModal(assigneeId, undefined, projectId)}
            externalChannelsCount={allExternalChannels.length}
            externalPendingApprovals={externalPendingApprovalsCount}
            externalHasUnread={hasExternalUnread}
            externalHasRunning={hasExternalRunning}
            onOpenExternalMessages={openExternalMessagesNav}
          />
        )}

        {isWorkspaceLoading && <WorkspaceLoading />}

        {!bundle && error && section !== "settings" && (
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              padding: 32,
              textAlign: "center",
              color: "var(--text-secondary)",
            }}
          >
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)" }}>
              {tr("工作区未能完成连接", "Could not connect to workspace")}
            </div>
            <div style={{ fontSize: 13, maxWidth: 420, lineHeight: 1.55 }}>
              {error}
            </div>
            <Button variant="filled" onClick={() => { void loadBundle(); }}>
              {tr("重新连接", "Reconnect")}
            </Button>
          </div>
        )}

        {section === "settings" && (
          <SettingsView
            location={settingsLocation}
            projects={projects}
            onOpenProjectSkills={(projectId) => openProjectNav(projectId, { openSkills: true })}
            cloudStatus={cloudStatus}
            cloudInactive={cloudInactive}
            onOpenCloudSignIn={isTauri() ? () => openRemoteAccessSignIn() : undefined}
            primaryPartner={chiefAgent ?? activeAgents[0] ?? null}
            onPartnerUpdated={() => { void loadBundle(); }}
            onOpenChannel={(targetChannelId) => {
              setPartnerConfigMode(null);
              setChannelId(targetChannelId);
              setSection("chat");
            }}
            partnerConnections={(agentId) => activeAgents.some(agent => agent.id === agentId) ? () => {
              setSettingsPage("connections", "channels");
              setSection("settings");
            } : undefined}
            partnerSettingsNode={(() => {
              const targetPartner = (partnerConfigMode?.mode === "edit"
                ? activeAgents.find((a) => a.id === partnerConfigMode.agentId)
                : undefined) ?? chiefAgent ?? activeAgents[0];
              const { initialSection: resolvedInitialSection, sectionRequestSeq: resolvedSectionSeq } =
                resolvePartnerSettingsNavigation<PartnerSettingSectionId>({
                  partnerConfigMode,
                  location: resolvedSettingsLocation,
                  settingsNavSeq,
                  validSections: ["appearance", "instructions", "memory", "general", "prompt", "workspace"],
                });
              return (
                <PartnerSettingsView
                  key={partnerConfigMode?.mode === "create" ? "settings:create" : `settings:edit:${targetPartner?.id ?? "none"}`}
                  inSettingsPage
                  organization={activeOrg ?? null}
                  onRevisionSaved={() => { void loadBundle(); }}
                  agents={activeAgents}
                  providers={bundle?.providers ?? []}
                  activeRunCounts={effectiveActiveRunCounts}
                  matterCountByAgent={matterCountByAgent}
                  probingCli={probing}
                  targetAgentId={targetPartner?.id}
                  initialSection={resolvedInitialSection}
                  sectionRequestSeq={resolvedSectionSeq}
                  focusTarget={partnerConfigMode?.mode === "edit" ? partnerConfigMode.focusTarget : undefined}
                  initialMemoryFilter={partnerConfigMode?.mode === "edit" ? partnerConfigMode.initialMemoryFilter : undefined}
                  startInCreateMode={partnerConfigMode?.mode === "create" || activeAgents.length === 0}
                  initialArchitectDraft={partnerConfigMode?.mode === "create" ? partnerConfigMode.initialDraft : undefined}
                  initialProviderId={partnerConfigMode?.mode === "create" ? partnerConfigMode.initialProviderId : undefined}
                  initialModelId={partnerConfigMode?.mode === "create" ? partnerConfigMode.initialModelId : undefined}
                  onClose={closePartnerConfig}
                  onSavedAgent={(_saved, wasCreating) => {
                    if (wasCreating) {
                      setPartnerConfigMode(null);
                    }
                  }}
                  onSaveAgent={handleSavePartner}
                  onArchiveAgent={handleArchiveAgent}
                  onDiscoverCli={handleDiscoverCli}
                  onOpenAgentChat={(agentId) => {
                    setPartnerConfigMode(null);
                    openNewTaskModal(agentId);
                  }}
                  onOpenChannel={(targetChannelId) => {
                    setPartnerConfigMode(null);
                    setChannelId(targetChannelId);
                    setSection("chat");
                  }}
                  onOpenNewTask={(agentId) => {
                    setPartnerConfigMode(null);
                    setSection("tasks");
                    openNewTaskModal(agentId);
                  }}
                  onViewPartnerTasks={(agentId) => {
                    setPartnerConfigMode(null);
                    openPartnerTasks(agentId);
                  }}
                  onShareAgent={(agent) => openTemplateShareModal({ agentIds: [agent.id] })}
                  onOpenRemoteApprovalSettings={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("notifications", "mobile-approval");
                    setSection("settings");
                  }}
                  onOpenRuntimeSettings={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("runtimes");
                    setSection("settings");
                  }}
                  onOpenGlobalConnections={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("connections");
                    setSection("settings");
                  }}
                />
              );
            })()}
            onChangePage={(nextPage, nextTarget) => {
              setPartnerConfigMode((prev) => clearPartnerConfigModeOnSettingsNavigate(prev, nextPage, nextTarget));
              setSettingsPage(nextPage, nextTarget);
            }}
            localWorkspace={activeOrg && !workstationOffline ? {
              name: activeOrg.name, computerName: computerMenu?.shortName,
              onManage: () => setEditingOrg(activeOrg),
            } : undefined}
            backLabel={needsFirstOrg || needsFirstAgent ? tr("返回欢迎页", "Back to welcome") : undefined}
            onBack={(needsFirstOrg || needsFirstAgent) ? () => setSection("chat") : undefined}
            onOpenShortcuts={() => {
              setPendingToolsShortcuts(true);
              setSection("tools");
            }}
            onContentVisibilityChanged={() => { void loadBundle(); }}
            pendingRuntimeLoginRequest={pendingRuntimeLoginRequest}
            onConsumePendingRuntimeLogin={() => setPendingRuntimeLoginRequest(null)}
            pendingConnectorConnectRequest={pendingConnectorConnectRequest}
            onConsumePendingConnectorConnect={() => setPendingConnectorConnectRequest(null)}
            onRequestConnectorConnect={(platform) => {
              setPendingConnectorConnectRequest({ platform, nonce: Date.now() });
              setSettingsPage("connections");
            }}
            onOpenMarketplace={openMarketplace}
            focusResource={settingsResource}
            onConsumeResource={() => setSettingsResource(null)}
            onManagePlugin={id => manageResource({ kind: "plugin", id })}
            onSharePlugin={slug => openTemplateShareModal({ pluginSlugs: [slug] })}
            onUpdatePlugin={setMarketplaceInspectTarget}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "marketplace" && (() => {
          const remoteTargetDevice = !isTauri()
            ? cloudStatus?.devices.find((d) => d.deviceId === cloudStatus.workstationId)
            : undefined;
          const isHeadlessAdmin = Boolean(
            remoteTargetDevice
            && remoteTargetDevice.capabilities?.hostMode === "headless"
            && remoteTargetDevice.capabilities?.remoteAdminEnabled === true,
          );
          return (
            <MarketplaceWorkspaceView
              canShare={!cloudInactive}
              canRemoteInstall={isHeadlessAdmin}
              deviceContext={
                !isTauri()
                  ? {
                      isRemote: true,
                      deviceName: remoteTargetDevice?.remark?.trim() || remoteTargetDevice?.name || tr("远程设备", "Remote device"),
                      isHeadlessAdmin,
                      online: remoteTargetDevice ? Boolean(remoteTargetDevice.online) : true,
                    }
                  : undefined
              }
              inventory={inventory}
              serverUrl={cloudStatus?.serverUrl}
              onManage={manageResource} onStart={launchPack}
              cloudSignedIn={Boolean(cloudStatus?.signedIn)}
              onOpenTeams={openTeams}
              directory={directory}
              refreshSeq={marketplaceRefreshSeq}
              initialKind={marketplaceInitialKind ?? undefined}
              onConsumeInitialKind={() => setMarketplaceInitialKind(null)}
              onOpenInspect={(target) => setMarketplaceInspectTarget(target)}
              onOpenShare={(initial) => openTemplateShareModal(initial)}
              onOpenCloudSignIn={() => setAccountAuthModal({ open: true, nativeDialog: true })}
            />
          );
        })()}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "automations" && (
          <AutomationsWorkspaceView
            providers={bundle?.providers ?? []}
            onOpenRuntimeSettings={() => { setSettingsPage("runtimes"); setSection("settings"); }}
            onSetupSource={(page) => {
              setSettingsResource(null);
              setSettingsPage(page === "plugins" ? "plugins" : "connections");
              setSection("settings");
            }}
            onDiscover={() => openMarketplace("automation")}
            onShareSchedule={schedule => openTemplateShareModal({ scheduleIds: [schedule.id] })}
            orgId={activeOrgId}
            matters={matters}
            recentBackgroundTasks={bundle.allTasks ?? []}
            agents={bundle?.agents ?? []}
            projects={projects}
            schedules={bundle?.schedules ?? []}
            watchers={bundle?.watchers ?? []}
            repositoryWatchers={bundle?.githubWatchers ?? []}
            signalFlows={bundle?.signalFlows ?? []}
            tools={bundle?.tools ?? []}
            connectors={bundle?.connectors ?? []}
            endpoints={bundle?.endpoints ?? []}
            onSignalFlowsChanged={async () => { await loadBundle(); }}
            activeChannelId={currentChannel?.id ?? DEFAULT_CHANNEL}
            revealListSeq={automationsRailRevealSeq}
            launchRequest={automationsLaunchRequest}
            onConsumeLaunchRequest={() => setAutomationsLaunchRequest(null)}
            selectedMatterId={xrayMatterId}
            onSelectMatter={(matterId) => {
              setXrayMatterId(matterId);
              if (matterId) {
                void loadMatterXray(matterId);
              }
            }}
            onOpenMatterXray={openMatterXray}
            onCompleteMatters={handleCompleteMatters}
            renderMatterDetail={renderMatterDetailView}
            onCreateSchedule={() => openNewScheduleModal()}
            onEditSchedule={(schedule) => openEditScheduleModal(schedule)}
            onRunScheduleNow={(scheduleId, opts) => handleRunScheduleNow(scheduleId, opts)}
            onToggleSchedule={(scheduleId, enabled) => {
              void workspaceRpc("schedule_set_enabled", { scheduleId, enabled })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteSchedule={(scheduleId) => {
              void workspaceRpc("schedule_delete", { scheduleId })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onEditWatcher={(watcher) => openEditWatcherModal(watcher)}
            onToggleWatcher={(watcherId, enabled) => {
              void workspaceRpc("watcher_set_enabled", { watcherId, enabled })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteWatcher={(watcherId) => {
              void workspaceRpc("watcher_delete", { watcherId })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onScanWatcherNow={(watcherId) => handleScanWatcherNow(watcherId)}
            {...watcherActions}
            onAutomationApplied={async () => { await loadBundle(); }}
            onFineTuneAutomationDraft={openFineTuneAutomationDraft}
          />
        )}

        {bundle && !showOrgOnboarding && (section === "tools" || section === "browser" || (section === "chat" && !showFirstAgentOnboarding)) && (() => {
          const embedded = section === "tools" || section === "browser";
          if (section === "tools" && (!toolChatId || !directPartnerChat || currentChannel?.primaryAgentId !== toolPartner?.id)) {
            return renderToolsWorkspace();
          }
          if (section === "browser" && (!toolChatId || !directPartnerChat || currentChannel?.primaryAgentId !== browserPartner?.id)) {
            return renderBrowserWorkspace();
          }
          const editingPartner = partnerConfigMode?.mode === "edit"
            ? (agentsById.get(partnerConfigMode.agentId) ?? primaryAgent)
            : undefined;
          const isConfigOpen = partnerConfigMode !== null;
          const activeChannelRun = runningRun
            ?? (celebratingRunId ? bundle?.snapshot.runs.find((r) => r.id === celebratingRunId) : undefined)
            ?? (recentTerminalRunId ? bundle?.snapshot.runs.find((r) => r.id === recentTerminalRunId) : undefined);
          const activeChannelReplies = activeChannelRun && bundle
            ? bundle.snapshot.messages.filter(
              (m) => m.runId === activeChannelRun.id && m.role === "assistant" && m.text.trim().length > 0,
            )
            : [];
          const liveChatScene = derivePartnerCompanionScene({
            run: activeChannelRun,
            cliLogs: activeChannelRun ? logsByRun[activeChannelRun.id] : undefined,
            finalReplyText: activeChannelReplies.map((m) => m.text).join("\n\n"),
            hasVisibleReply: activeChannelReplies.length > 0,
            pendingApprovalCount: currentChannelApprovals.length,
            sending,
            composerHasText,
            justCompleted: Boolean(celebratingRunId && activeChannelRun?.id === celebratingRunId),
          });
          const snapshotChannel = bundle.snapshot.channelId
            ? bundle.channels.find((ch) => ch.id === bundle.snapshot.channelId)
            : undefined;
          const stageChannel = snapshotChannel ?? currentChannel;
          const stagePrimaryAgent = stageChannel?.primaryAgentId
            ? agentsById.get(stageChannel.primaryAgentId)
            : undefined;
          const stagePartner = stagePrimaryAgent ?? secretaryAgent;
          const stageChannelId = stageChannel?.id ?? channelId;
          const isStageExternal = Boolean(stageChannel && externalChannels.some((ch) => ch.id === stageChannel.id));
          const showFirstChatStarters = Boolean(
            !embedded
            && !isStageExternal
            && (
              (firstChatId && stageChannelId === firstChatId)
              || (!hasRuns && activeAgents.length === 1 && matters.length === 0 && projects.length === 0 && (bundle?.tools?.length ?? 0) === 0)
            ),
          );
          const stageRailOrderIndex = (() => {
            if (stageChannel) {
              const extIdx = externalChannels.findIndex((ch) => ch.id === stageChannel.id);
              if (extIdx >= 0) return directChatAgents.length + extIdx;
              const topicIdx = localTopicChannels.findIndex((ch) => ch.id === stageChannel.id);
              if (topicIdx >= 0) return directChatAgents.length + externalChannels.length + topicIdx;
            }
            if (stagePartner) {
              const directIdx = directChatAgents.findIndex((ag) => ag.id === stagePartner.id);
              if (directIdx >= 0) return directIdx;
            }
            return 0;
          })();
          const handleDotPartnerPoke = () => {
            if (liveChatScene === "thinking" || liveChatScene === "tooling" || liveChatScene === "responding") {
              showDotWhisper(tr("正在加紧处理中，稍等一下就好～", "Working on it right now, hang tight~"));
              return;
            }
            if (liveChatScene === "waiting") {
              showDotWhisper(tr("下方有待你确认的事项哦", "There's something below waiting for your confirmation"));
              return;
            }
            if (liveChatScene === "completed") {
              showDotWhisper(tr("刚刚做完啦，快看看结果～", "All done! Take a look at the results~"));
              return;
            }
            if (liveChatScene === "failed") {
              showDotWhisper(tr("刚才卡了一下，可以再让我试试", "Hit a snag just now—feel free to let me try again"));
              return;
            }
            const lines = [
              tr("我在听，随时交代～", "I'm listening—just let me know~"),
              tr("今天想一起推进哪件事？", "What shall we work on today?"),
              tr("双击我可以给我换身新装扮", "Double-click me to customize my look"),
              tr("复杂事项也可以直接派发后台任务", "You can also dispatch complex matters as background tasks"),
            ];
            const idx = dotPokeCountRef.current % lines.length;
            dotPokeCountRef.current += 1;
            showDotWhisper(lines[idx]!);
          };

          const promoteExternalChannelToTask = (ch: Channel) => {
            const link = externalChannelLinksById.get(ch.id);
            const info = formatExternalChannelBadge(ch, link);
            const latestMsg = bundle?.snapshot.channelId === ch.id
              ? [...bundle.snapshot.messages]
                  .reverse()
                  .find((m) => typeof m.text === "string" && m.text.trim().length > 0)
                  ?.text?.trim()
              : undefined;
            const rawExcerpt = latestMsg || ch.description?.trim() || "";
            const normalizedExcerpt = rawExcerpt.replace(/\s+/g, " ").trim();
            const excerpt = normalizedExcerpt && normalizedExcerpt !== info.cleanTitle
              ? (normalizedExcerpt.length > 180 ? `${normalizedExcerpt.slice(0, 179)}…` : normalizedExcerpt)
              : "";
            const header = tr(
              "跟进外部消息「{title}」（{scope}）：",
              'Follow up on external chat "{title}" ({scope}):',
              { title: info.cleanTitle, scope: info.channelScopeLabel },
            );
            const prefill = excerpt ? `${header}\n> ${excerpt}\n\n` : `${header} `;
            setSection("tasks");
            openNewTaskModal(ch.primaryAgentId, prefill, undefined, { preserveExistingDraft: true });
          };

          const renderExternalRailRow = (ch: Channel) => {
            const isSelected = !isConfigOpen && isExternalChannelSelected(currentChannel, ch.id);
            const extInfo = formatChannelExternalBadge(ch);
            const extPendingCount = pendingChatApprovalsByChannel.get(ch.id) ?? 0;
            const extChatRun = resolveChannelLiveChatRun(ch.id, effectiveLiveRuns);
            const unread = isExternalChannelUnread(ch);
            const timeLabel = formatExternalChannelShortTime(ch.lastActivityAt, tr);
            const preview = resolveExternalChannelPreviewText(ch, extInfo.cleanTitle);
            return (
              <button
                key={ch.id}
                type="button"
                className="pp-ext-rail-item"
                aria-current={isSelected ? "true" : undefined}
                data-selected={isSelected || undefined}
                data-unseen={(unread || extPendingCount > 0) || undefined}
                title={extInfo.tooltip}
                onClick={() => {
                  setPartnerConfigMode(null);
                  setChannelId(ch.id);
                }}
              >
                <span
                  className="pp-ext-rail-icon"
                  data-platform={extInfo.platformKey}
                  data-scope={extInfo.scopeKind}
                  aria-hidden="true"
                >
                  <ExternalPlatformIcon
                    platformKey={extInfo.platformKey}
                    scopeKind={extInfo.scopeKind}
                    iconUrl={extInfo.platformKey !== "external" ? connectorPlatformsByKey.get(extInfo.platformKey)?.iconDataUrl : undefined}
                    size={16}
                  />
                  {unread && <span className="pp-ext-rail-unread-dot" />}
                </span>
                <span className="pp-ext-rail-copy">
                  <span className="pp-ext-rail-top">
                    <span className="pp-ext-rail-title">{extInfo.cleanTitle}</span>
                    {timeLabel && <span className="pp-ext-rail-time">{timeLabel}</span>}
                  </span>
                  <span className="pp-ext-rail-sub">
                    {extPendingCount > 0 ? (
                      <>
                        <span className="pp-task-rail-tag" data-tone="warn">
                          {tr("{count} 待批", "{count} pending", { count: extPendingCount })}
                        </span>
                        <span className="pp-ext-rail-scope">{extInfo.channelScopeLabel}</span>
                      </>
                    ) : extChatRun ? (
                      <>
                        <span className="pp-conv-live-pill" data-kind="chat">
                          <span className="pp-conv-live-dot" aria-hidden="true" />
                          <span>{formatLiveChatPhaseLabel(extChatRun.phase)}</span>
                        </span>
                        <span className="pp-ext-rail-scope">{extInfo.channelScopeLabel}</span>
                      </>
                    ) : (
                      <span className="pp-ext-rail-scope">
                        {preview ? `${extInfo.channelScopeLabel} · ${preview}` : extInfo.channelScopeLabel}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            );
          };

          const showExternalRailSearch = allExternalChannels.length > 5 || Boolean(convQuery);
          const showExternalPlatformFilters = externalRailPartition.platformOptions.length > 1;

          const renderPartnersPage = (chat: ReactNode) => {
          if (!isConfigOpen && allExternalChannels.length === 0) return null;
          return (
          <div className="pp-view-shell">
            {isConfigOpen ? (
              <DeskHeader
                leading={(
                  <Button variant="glass" onClick={closePartnerConfig}>
                    {tr("← 返回", "← Back")}
                  </Button>
                )}
                actions={partnerCategories.single ? (
                  <DeskListSidebarToggle open={partnerCategories.open} onToggle={partnerCategories.toggle}
                    label={tr("配置分类", "Categories")} />
                ) : undefined}
                title={partnerConfigMode.mode === "create"
                  ? tr("配置伙伴", "Configure Partner")
                  : tr("{name} · 配置", "{name} · Settings", { name: editingPartner?.name ?? tr("伙伴", "Partner") })}
              />
            ) : (
            <DeskHeader
              leading={(
                <DeskListSidebarToggle
                  open={partnerListRail.open}
                  onToggle={togglePartnerListRail}
                  label={tr("外部消息", "External Messages")}
                />
              )}
              title={currentExternalHeaderBadge
                ? currentExternalHeaderBadge.cleanTitle
                : (currentChannel?.title ?? tr("外部消息", "External Messages"))}
              badge={currentExternalHeaderBadge ? (
                <span
                  className="pp-ext-header-origin"
                  data-platform={currentExternalHeaderBadge.platformKey}
                  data-scope={currentExternalHeaderBadge.scopeKind}
                >
                  <ExternalPlatformIcon
                    platformKey={currentExternalHeaderBadge.platformKey}
                    scopeKind={currentExternalHeaderBadge.scopeKind}
                    iconUrl={currentExternalHeaderBadge.platformKey !== "external" ? connectorPlatformsByKey.get(currentExternalHeaderBadge.platformKey)?.iconDataUrl : undefined}
                    size={12}
                  />
                  <span>{currentExternalHeaderBadge.channelScopeLabel}</span>
                </span>
              ) : undefined}
              actions={(
                <>
                  {chatShareSelectMode ? (
                    <Button
                      variant="filled"
                      size="small"
                      onClick={() => setChatShareSelectMode(false)}
                    >
                      {tr("取消选择", "Cancel")}
                    </Button>
                  ) : (
                    <>
                      {currentChannel && isExternalChannel(currentChannel) && currentExternalLink && (
                        currentExternalLink.trustScope === "owner" ? (
                          <Tooltip
                            content={tr("主人私聊默认可访问本机全部空间与外部频道", "Owner DM can read all local Spaces and External Channels")}
                            placement="down"
                            renderAnchor={(props) => (
                              <span {...props} className="pp-phase-pill" style={{ fontSize: 12 }}>
                                {tr("全部空间", "All Spaces")}
                              </span>
                            )}
                          />
                        ) : (
                          <div className="pp-header-more" style={{ position: "relative" }}>
                            <Tooltip
                              content={tr("外部群聊默认遵循最小暴露原则，仅可只读访问此处勾选的空间", "External groups follow minimum exposure and can only read linked Spaces checked here")}
                              placement="down"
                              renderAnchor={(props) => (
                                <Button
                                  {...props}
                                  variant="glass"
                                  size="small"
                                  disabled={savingExternalSpaceLinks}
                                  onClick={() => setExternalSpacePopoverOpen((open) => !open)}
                                >
                                  {(currentExternalLink.linkedProjectIds?.length ?? 0) > 0
                                    ? tr("关联空间 ({count})", "Linked Spaces ({count})", { count: currentExternalLink.linkedProjectIds!.length })
                                    : tr("关联空间", "Link Spaces")}
                                </Button>
                              )}
                            />
                            {externalSpacePopoverOpen && (
                              <div
                                className="pp-header-menu"
                                role="dialog"
                                aria-label={tr("外部频道可只读访问的空间", "Spaces readable by this External Channel")}
                                style={{ minWidth: 220, padding: 10, right: 0 }}
                              >
                                <div className="pp-header-menu-title" style={{ marginBottom: 6 }}>
                                  {tr("允许本群只读访问的空间", "Readable Spaces for this group")}
                                </div>
                                {activeProjects.length === 0 ? (
                                  <div style={{ fontSize: 12, opacity: 0.7, padding: "4px 2px" }}>
                                    {tr("暂无可用空间", "No active Spaces")}
                                  </div>
                                ) : (
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                    {activeProjects.map((sp) => {
                                      const linked = (currentExternalLink.linkedProjectIds ?? []).includes(sp.id);
                                      return (
                                        <label
                                          key={sp.id}
                                          style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, padding: "4px 6px", borderRadius: 6, cursor: "pointer" }}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={linked}
                                            disabled={savingExternalSpaceLinks}
                                            onChange={() => {
                                              const prevIds = currentExternalLink.linkedProjectIds ?? [];
                                              const nextIds = linked
                                                ? prevIds.filter((id) => id !== sp.id)
                                                : [...prevIds, sp.id];
                                              setSavingExternalSpaceLinks(true);
                                              void workspaceRpc("connector_channel_set_linked_projects", {
                                                channelId: currentExternalLink.channelId,
                                                linkedProjectIds: nextIds,
                                              })
                                                .then(() => loadBundle(currentChannel.id, undefined, { silent: true }))
                                                .catch((err) => setError(errorText(err)))
                                                .finally(() => setSavingExternalSpaceLinks(false));
                                            }}
                                          />
                                          <span aria-hidden="true">{sp.icon && sp.icon !== "folder" ? sp.icon : "📁"}</span>
                                          <span>{sp.name}</span>
                                        </label>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      )}
                      {currentChannel && isExternalChannel(currentChannel) && (
                        <Button
                          variant="glass"
                          size="small"
                          onClick={() => promoteExternalChannelToTask(currentChannel)}
                        >
                          {tr("转为任务", "Promote to Task")}
                        </Button>
                      )}
                      <div className="pp-header-more" ref={chatMenuRef}>
                        <Tooltip content={tr("更多操作", "More actions")} placement="down" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-topbar-icon-btn"
                            data-active={chatMenuOpen || undefined}
                            aria-label={tr("更多操作", "More actions")}
                            aria-haspopup="menu"
                            aria-expanded={chatMenuOpen}
                            onClick={() => setChatMenuOpen((open) => !open)}
                          >
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                              <circle cx="8" cy="4.25" r="1.05" />
                              <circle cx="8" cy="8" r="1.05" />
                              <circle cx="8" cy="11.75" r="1.05" />
                            </svg>
                          </button>
                        )} />
                        {chatMenuOpen && (
                          <div className="pp-header-menu" role="menu" aria-label={tr("外部消息操作", "External message actions")}>
                            <button
                              type="button"
                              role="menuitem"
                              className="pp-header-menu-item"
                              onClick={() => {
                                setChatMenuOpen(false);
                                setSettingsPage("connections");
                                setSection("settings");
                              }}
                            >
                              <span className="pp-header-menu-icon" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                  <line x1="2.5" y1="4.5" x2="13.5" y2="4.5" />
                                  <circle cx="6" cy="4.5" r="1.5" fill="currentColor" stroke="none" />
                                  <line x1="2.5" y1="8" x2="13.5" y2="8" />
                                  <circle cx="10.5" cy="8" r="1.5" fill="currentColor" stroke="none" />
                                  <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
                                  <circle cx="5" cy="11.5" r="1.5" fill="currentColor" stroke="none" />
                                </svg>
                              </span>
                              <span className="pp-header-menu-copy">
                                <span className="pp-header-menu-title">{tr("外部连接设置", "Connection Settings")}</span>
                                <span className="pp-header-menu-sub">{tr("管理已接入平台、机器人与外发策略", "Manage connected platforms, bots & outbound policy")}</span>
                              </span>
                            </button>
                            {isTauri() && currentChannel && hasRuns && (
                              <button
                                type="button"
                                role="menuitem"
                                className="pp-header-menu-item"
                                onClick={() => {
                                  setChatMenuOpen(false);
                                  enterChatShareSelectMode();
                                }}
                              >
                                <span className="pp-header-menu-icon" aria-hidden="true">
                                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M8 2.5v7.2" />
                                    <path d="m5.2 5.3 2.8-2.8 2.8 2.8" />
                                    <path d="M3.2 9.5v2.8a1.2 1.2 0 0 0 1.2 1.2h7.2a1.2 1.2 0 0 0 1.2-1.2V9.5" />
                                  </svg>
                                </span>
                                <span className="pp-header-menu-copy">
                                  <span className="pp-header-menu-title">{tr("分享记录", "Share Thread")}</span>
                                  <span className="pp-header-menu-sub">{tr("勾选消息并生成只读分享链接", "Select messages to create a read-only share link")}</span>
                                </span>
                              </button>
                            )}
                            <div className="pp-header-menu-sep" role="separator" />
                            <button
                              type="button"
                              role="menuitem"
                              className="pp-header-menu-item"
                              disabled={!canRestart}
                              onClick={() => {
                                setChatMenuOpen(false);
                                void handleRestartChannel();
                              }}
                            >
                              <span className="pp-header-menu-icon" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M2.8 8a5.2 5.2 0 1 0 1.4-3.55L2.8 5.8" />
                                  <path d="M2.8 2.8v3h3" />
                                </svg>
                              </span>
                              <span className="pp-header-menu-copy">
                                <span className="pp-header-menu-title">{tr("清空本地上下文", "Clear Local Context")}</span>
                                <span className="pp-header-menu-sub">{tr("保留同步记录，重新开始本地上下文", "Reset local context while keeping synced messages")}</span>
                              </span>
                              <span className="pp-header-menu-kbd">/new</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            />
            )}
            <div
              ref={chatLayoutRef}
              className="pp-chat-layout"
              data-config-open={isConfigOpen || undefined}
              data-show-categories={(isConfigOpen && partnerCategories.open) || undefined}
            >
              {isConfigOpen ? (
                <PartnerSettingsView
                  key={partnerConfigMode.mode === "create" ? "create" : `edit:${editingPartner?.id ?? ""}`}
                  embedded
                  onSectionSelected={partnerCategories.single ? partnerCategories.close : undefined}
                  organization={activeOrg ?? null}
                  onRevisionSaved={() => { void loadBundle(); }}
                  agents={activeAgents}
                  providers={bundle?.providers ?? []}
                  activeRunCounts={effectiveActiveRunCounts}
                  matterCountByAgent={matterCountByAgent}
                  probingCli={probing}
                  targetAgentId={editingPartner?.id}
                  initialSection={partnerConfigMode.mode === "edit" ? partnerConfigMode.initialSection : undefined}
                  sectionRequestSeq={partnerConfigMode.mode === "edit" ? partnerConfigMode.sectionRequestSeq : undefined}
                  focusTarget={partnerConfigMode.mode === "edit" ? partnerConfigMode.focusTarget : undefined}
                  initialMemoryFilter={partnerConfigMode.mode === "edit" ? partnerConfigMode.initialMemoryFilter : undefined}
                  startInCreateMode={partnerConfigMode.mode === "create"}
                  initialArchitectDraft={partnerConfigMode.mode === "create" ? partnerConfigMode.initialDraft : undefined}
                  initialProviderId={partnerConfigMode.mode === "create" ? partnerConfigMode.initialProviderId : undefined}
                  initialModelId={partnerConfigMode.mode === "create" ? partnerConfigMode.initialModelId : undefined}
                  onClose={closePartnerConfig}
                  onSavedAgent={(_saved, wasCreating) => {
                    if (wasCreating) {
                      closePartnerConfig();
                    }
                  }}
                  onSaveAgent={handleSavePartner}
                  onArchiveAgent={handleArchiveAgent}
                  onDiscoverCli={handleDiscoverCli}
                  onOpenAgentChat={(agentId) => {
                    closePartnerConfig();
                    openNewTaskModal(agentId);
                  }}
                  onOpenChannel={(targetChannelId) => {
                    setPartnerConfigMode(null);
                    setChannelId(targetChannelId);
                    setSection("chat");
                  }}
                  onOpenNewTask={(agentId) => {
                    setPartnerConfigMode(null);
                    setSection("tasks");
                    openNewTaskModal(agentId);
                  }}
                  onViewPartnerTasks={(agentId) => {
                    setPartnerConfigMode(null);
                    openPartnerTasks(agentId);
                  }}
                  onShareAgent={(agent) => openTemplateShareModal({ agentIds: [agent.id] })}
                  onOpenRemoteApprovalSettings={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("notifications", "mobile-approval");
                    setSection("settings");
                  }}
                  onOpenRuntimeSettings={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("runtimes");
                    setSection("settings");
                  }}
                  onOpenGlobalConnections={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("connections");
                    setSection("settings");
                  }}
                />
              ) : (
              <>
              {/* Flat External Messages Rail (lives conceptually inside Tasks) */}
              <DeskListSidebar
                open={partnerListRail.open}
                width={chatPaneLayout.leftWidth}
                minWidth={210}
                maxWidth={chatPaneLayout.maxLeft}
                resizing={partnerListRail.resizing}
                onResizeWidth={partnerListRail.setWidth}
                onResetWidth={partnerListRail.resetWidth}
                onResizingChange={handlePartnerRailResizingChange}
                onRequestClose={() => partnerListRail.setOpen(false)}
                ariaLabel={tr("外部消息列表", "External Messages")}
                header={(
                  <div className="pp-ext-rail-header">
                    <div className="pp-ext-rail-nav-row">
                      <span className="pp-ext-rail-heading" style={{ textAlign: "left" }}>{tr("外部消息", "External Messages")}</span>
                      <Tooltip content={tr("外部连接设置", "Connection Settings")} placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="pp-task-rail-filter-trigger"
                          aria-label={tr("外部连接设置", "Connection Settings")}
                          onClick={() => {
                            setSettingsPage("connections");
                            setSection("settings");
                          }}
                        >
                          <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                        </button>
                      )} />
                    </div>

                    {showExternalRailSearch && (
                      <label className="pp-chat-search">
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                          <circle cx="7.2" cy="7.2" r="4.6" />
                          <path d="m10.7 10.7 2.8 2.8" />
                        </svg>
                        <input
                          ref={convSearchRef}
                          type="text"
                          value={convQuery}
                          aria-label={tr("搜索外部消息", "Search external messages")}
                          placeholder={tr("搜索外部会话…", "Search external chats…")}
                          onChange={(e) => setConvQuery(e.target.value)}
                        />
                        {convQuery && (
                          <Tooltip content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                            <button {...props} type="button" className="pp-chat-search-clear" aria-label={tr("清空搜索", "Clear search")}
                              onClick={() => setConvQuery("")}>
                              ×
                            </button>
                          )} />
                        )}
                      </label>
                    )}

                    {showExternalPlatformFilters && (
                      <div className="pp-ext-rail-platforms" role="tablist" aria-label={tr("按平台筛选", "Filter by platform")}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={extPlatformFilter === "all"}
                          className="pp-ext-rail-platform-chip"
                          data-active={extPlatformFilter === "all" || undefined}
                          onClick={() => setExtPlatformFilter("all")}
                        >
                          {tr("全部", "All")}
                        </button>
                        {externalRailPartition.platformOptions.map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            role="tab"
                            aria-selected={extPlatformFilter === opt.key}
                            className="pp-ext-rail-platform-chip"
                            data-active={extPlatformFilter === opt.key || undefined}
                            onClick={() => setExtPlatformFilter(opt.key)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              >
                {externalRailPartition.totalCount === 0 ? (
                  <div className="pp-task-rail-empty">
                    <span>
                      {normalizedQuery || extPlatformFilter !== "all"
                        ? tr("没有匹配的外部会话", "No matching external chats")
                        : tr("暂无外部消息", "No external messages")}
                    </span>
                    {(normalizedQuery || extPlatformFilter !== "all") && (
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          setConvQuery("");
                          setExtPlatformFilter("all");
                        }}
                      >
                        {tr("清空筛选", "Clear filters")}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="pp-task-rail-groups">
                    {externalRailPartition.attentionChannels.length > 0 && (
                      <div className="pp-rail-group">
                        <DeskRailSectionHeader
                          title={tr("待处理", "Needs Attention")}
                          count={externalRailPartition.attentionChannels.length}
                        />
                        <div className="pp-ext-rail-list">
                          {externalRailPartition.attentionChannels.map(renderExternalRailRow)}
                        </div>
                      </div>
                    )}
                    {externalRailPartition.regularChannels.length > 0 && (
                      <div
                        className="pp-rail-group"
                        data-separated={externalRailPartition.attentionChannels.length > 0 || undefined}
                      >
                        {externalRailPartition.attentionChannels.length > 0 && (
                          <DeskRailSectionHeader
                            title={tr("全部会话", "All Chats")}
                            count={externalRailPartition.regularChannels.length}
                          />
                        )}
                        <div className="pp-ext-rail-list">
                          {externalRailPartition.regularChannels.map(renderExternalRailRow)}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </DeskListSidebar>

              {chat}
              </>
              )}
            </div>
          </div>
          );
          };

          const isExternalReader = !embedded && !isConfigOpen;
          const renderChatHistoryStream = (renderHeroCompanion?: () => ReactNode) => (
            <>
              <div
                className="agent-history"
                ref={chatScroll.streamRef}
                role="region"
                aria-label={tr("对话记录", "Conversation history")}
                tabIndex={0}
                onScroll={chatScroll.handleScroll}
              >
                <div
                  ref={chatScroll.contentRef}
                  key={hasRuns ? `runs-${stageChannelId}` : "empty-stage"}
                  className={`agent-history-inner${hasRuns ? " pp-conv-stream-enter" : ""}`}
                >
                  {cloudConversationPages && !awaitingChatHistory && <ConversationHistoryTop
                    key={stageChannelId}
                    scroll={chatScroll}
                    loadEarlier={chatPage?.hasEarlier ? loadEarlierTurns : undefined}
                    historyLimited={chatPage?.historyLimited}
                  />}
                  {awaitingChatHistory ? (
                    error && error === bundleErrorRef.current ? (
                      <div className="agent-empty">
                        <p>{tr("无法读取对话记录。", "Could not load conversation history.")}</p>
                        <Button variant="glass" onClick={() => { void loadBundle(channelId); }}>
                          {tr("重试", "Retry")}
                        </Button>
                      </div>
                    ) : <AgentLoading label={tr("正在读取对话记录…", "Loading conversation history…")} />
                  ) : !bundle && !error ? (
                    <AgentLoading variant="minimal" label={tr("正在连接工作区…", "Connecting to workspace…")} />
                  ) : !hasRuns ? (
                    isExternalReader ? (
                      <div className="agent-empty pp-ext-reader-empty">
                        <div className="pp-ext-reader-empty-icon" aria-hidden="true">
                          <ExternalPlatformIcon
                            platformKey={currentExternalHeaderBadge?.platformKey ?? "external"}
                            scopeKind={currentExternalHeaderBadge?.scopeKind ?? "dm"}
                            iconUrl={currentExternalHeaderBadge && currentExternalHeaderBadge.platformKey !== "external"
                              ? connectorPlatformsByKey.get(currentExternalHeaderBadge.platformKey)?.iconDataUrl
                              : undefined}
                            size={24}
                          />
                        </div>
                        <div key={stageChannelId} className="pp-empty-copy-enter">
                          <h2>{currentExternalHeaderBadge?.cleanTitle ?? stageChannel?.title ?? tr("外部消息", "External Messages")}</h2>
                          <p>
                            {tr(
                              "暂无同步记录。外部平台收到新消息后会自动汇总显示在这里。",
                              "No synced messages yet. New messages from this external chat will appear here automatically.",
                            )}
                          </p>
                        </div>
                      </div>
                    ) : (
                      <div className="agent-empty">
                        {renderHeroCompanion?.()}
                        <div key={stageChannelId} className="pp-empty-copy-enter">
                          <h2>
                            {stageChannel && isTopicChannel(stageChannel)
                              ? stageChannel.title
                              : (stagePrimaryAgent?.name ? tr("与 {name} 对话", "Chat with {name}", { name: stagePrimaryAgent.name }) : (stageChannel?.title ?? tr("你好，有什么可以帮你？", "Hi, how can I help?")))}
                          </h2>
                          {directPartnerChat && bundle?.snapshot.presence?.ambient && (
                            <div
                              className="pp-presence-ambient-pill"
                              data-mood={bundle.snapshot.presence.ambient.mood}
                              role="status"
                            >
                              <span className="pp-presence-ambient-dot" aria-hidden="true" />
                              <span>{bundle.snapshot.presence.ambient.label}</span>
                            </div>
                          )}
                          {showFirstChatStarters ? (
                            <FirstChatStarters
                              onPrefill={prefillChatPrompt}
                              onCreateMicroTool={(brief) => openNewMicroToolTask({ brief })}
                              onCreateProject={() => setProjectModal({ mode: "create" })}
                              onCreateTask={(initialText) => openNewTaskModal(stagePrimaryAgent?.id, initialText)}
                              onStartTour={startWorkspaceTour}
                              onOpenDesktopGuide={() => {
                                setGuideInitialStep("flash_launcher");
                                setGuideModalTab("quickstart");
                              }}
                            />
                          ) : <>
                            <p>
                              {stagePrimaryAgent?.description || tr("直接提问或交代需求；也可以在左侧建立不同「空间」来隔离项目与流程上下文。", "Ask a question or describe what you need; create Spaces in the sidebar anytime to isolate contexts.")}
                            </p>
                            <div className="pp-starter-chips">
                              {starterPrompts.map((prompt) => (
                                <button key={prompt} type="button" className="pp-starter-chip"
                                  onClick={() => prefillChatPrompt(prompt)}>
                                  {prompt}
                                </button>
                              ))}
                            </div>
                          </>}
                        </div>
                      </div>
                    )
                  ) : (
                      <MatterReplyInteractionProvider
                        busy={sending || Boolean(runningRun) || restarting}
                        onSendPrompt={(prompt) => {
                          const clean = prompt.trim();
                          if (!clean || sending || Boolean(runningRun) || restarting || !currentChannel) return;
                          return handleComposerSubmit({
                            ...emptyAgentDraft(),
                            text: clean,
                            requestId: crypto.randomUUID(),
                          });
                        }}
                        onPrefillPrompt={prefillChatPrompt}
                      >
                      {snapshotRuns?.map((run: Run, runIdx: number, allRuns: Run[]) => {
                        const runMessages = messagesByRun.get(run.id) ?? EMPTY_RUN_MESSAGES;
                        const runAgent = (run.agentId ? agentsById.get(run.agentId) : undefined) ?? primaryAgent ?? secretaryAgent;
                        const agentProvider = runAgent?.runtimeProviderId ? providersById.get(runAgent.runtimeProviderId) : undefined;
                        const runProvider = (run.runtimeProviderId ? providersById.get(run.runtimeProviderId) : undefined)
                          ?? (agentProvider && (!run.runtimeKind || agentProvider.kind === run.runtimeKind) ? agentProvider : undefined);
                        const runMatters = mattersBySourceRun.get(run.id) ?? EMPTY_RUN_MATTERS;
                        const runDocs = docsBySourceRun.get(run.id) ?? EMPTY_RUN_DOCS;
                        const turnCopiedMsgId = copiedMsgId && runMessages.some((m) => m.id === copiedMsgId)
                          ? copiedMsgId
                          : null;
                        const activePartnerTab = getActiveSidebarTab(partnerSidebarTabGroup);
                        const activePartnerFilesState = activePartnerTab?.extensionId === "files"
                          ? activePartnerTab.filesState
                          : null;
                        const activePartnerSharedSelection = resolveActiveSidebarSharedSelection(
                          activePartnerFilesState,
                          shouldUseFilesSplitView(workspaceSidebarFullscreen, chatPaneLayout.rightWidth),
                        );
                        const resolvedPartnerActiveDocId = activePartnerFilesState
                          ? activePartnerSharedSelection.docId
                          : activeDocId;
                        const resolvedPartnerActiveArtifactId = activePartnerFilesState
                          ? activePartnerSharedSelection.artifactId
                          : (activeSidebarArtifact?.id ?? null);
                        const turnActiveDocId = docSidebarOpen
                          && workspaceSidebarTab === "files"
                          && resolvedPartnerActiveDocId
                          && runDocs.some((d) => d.id === resolvedPartnerActiveDocId)
                          ? resolvedPartnerActiveDocId
                          : null;
                        const turnActiveArtifactId = docSidebarOpen
                          && workspaceSidebarTab === "files"
                          && resolvedPartnerActiveArtifactId
                          && run.artifacts.some((a) => a.id === resolvedPartnerActiveArtifactId)
                          ? resolvedPartnerActiveArtifactId
                          : null;
                        const turnActiveTaskId = docSidebarOpen
                          && workspaceSidebarTab === "tasks"
                          && sidebarTaskId
                          && runMatters.some((m) => m.task.id === sidebarTaskId)
                          ? sidebarTaskId
                          : null;
                        const turnSentExternal = canManualSendToExternal
                          ? sentExternalMsgIds
                          : EMPTY_SENT_EXTERNAL_MAP;
                        return (
                          <ChatTurnRow
                            key={run.id}
                            run={run}
                            runMessages={runMessages}
                            runAgent={runAgent}
                            runProvider={runProvider}
                            runMatters={runMatters}
                            runDocs={runDocs}
                            logs={logsByRun[run.id]}
                            agents={bundle?.agents}
                            agentsById={agentsById}
                            playbooks={agentPlaybooks}
                            skills={availableComposerSkills}
                            copiedMsgId={turnCopiedMsgId}
                            activeDocId={turnActiveDocId}
                            activeSidebarArtifactId={turnActiveArtifactId}
                            activeSidebarTaskId={turnActiveTaskId}
                            currentExternalLink={currentExternalLink}
                            currentExternalHeaderBadge={currentExternalHeaderBadge}
                            canManualSendToExternal={canManualSendToExternal}
                            currentExternalBotLabel={currentExternalBotLabel}
                            sentExternalMsgIds={turnSentExternal}
                            guidanceMessageIds={secretGuidanceIdsByRun.get(run.id)}
                            isHistorical={allRuns.length >= 16 && runIdx < allRuns.length - 8 && run.status !== "running"}
                            isLatestRun={runIdx === allRuns.length - 1}
                            canRecoverRun={
                              runIdx === allRuns.length - 1
                              && (run.status === "interrupted" || run.status === "failed")
                              && !sending
                              && !runningRun
                              && !restarting
                              && currentChannelApprovals.length === 0
                            }
                            onRecoverRun={(failedRun, originalUserText) => {
                              if (sending || Boolean(runningRun) || restarting || !currentChannel) return;
                              const status = failedRun.status === "failed" ? "failed" : "interrupted";
                              const prompt = buildDirectChatResumePrompt(status, originalUserText);
                              return handleComposerSubmit({
                                ...emptyAgentDraft(),
                                text: prompt,
                                requestId: crypto.randomUUID(),
                              });
                            }}
                            canEditResend={
                              !sending
                              && !runningRun
                              && !restarting
                              && currentChannelApprovals.length === 0
                              && run.status !== "running"
                            }
                            subsequentTurnCount={Math.max(0, allRuns.length - 1 - runIdx)}
                            onEditResend={async (targetRun, nextText) => {
                              if (sending || Boolean(runningRun) || restarting || !currentChannel) return;
                              const trimmed = nextText.trim();
                              if (!trimmed) return;
                              await invoke("agent_workspace_rpc", {
                                method: "channel_rewind_to_run",
                                args: { channelId: currentChannel.id, runId: targetRun.id },
                              });
                              await loadBundle(currentChannel.id);
                              await handleComposerSubmit({
                                ...emptyAgentDraft(),
                                text: trimmed,
                                requestId: crypto.randomUUID(),
                              });
                            }}
                            onOpenAgentById={embedded && toolView
                              ? agentId => navigate({ type: "partner", view: toolView, agentId }) : handleOpenAgentById}
                            onOpenLink={openExternalLink}
                            onCopyMessage={handleCopyMessage}
                            onLoadLogs={loadRunLogs}
                            onPreviewArtifact={openChatArtifactPreview}
                            onPreviewToolImage={setChatPreviewToolImage}
                            onOpenDocumentInSidebar={embedded && toolChatId
                              ? doc => openChannelTarget({ channelId: toolChatId, documentId: doc.id }) : openDocumentInSidebar}
                            onOpenMatterInSidebar={isExternalReader || directPartnerChat ? openMatterXray : openMatterInSidebar}
                            onRequestExternalSend={handleRequestExternalSend}
                            shareSelect={chatShareSelectProp}
                          />
                        );
                      })}
                      {activeOrgId && currentChannel?.kind === "direct" && !currentExternalLink && !sending && !runningRun && !restarting
                        && !currentChannelDirectAsyncCommands.some(c => c.wakeOnComplete)
                        && !currentChannelDirectAsyncSubagents.some(s => s.wakeOnComplete)
                        && !currentChannelApprovals.length && lastSnapshotRun?.status === "completed" && (
                          <ProactiveHelp key={lastSnapshotRun.id} draftKey={chatDraftPersistenceKey} stream={chatScroll.streamEl} orgId={activeOrgId} runId={lastSnapshotRun.id} />
                        )}
                      </MatterReplyInteractionProvider>
                    )}
                    {legacySecretGuidanceApprovals.map((ap) => {
                      const apAgent = agentsById.get(ap.agentId) ?? primaryAgent;
                      const actionUrl = typeof ap.detail?.actionUrl === "string" ? ap.detail.actionUrl : undefined;
                      const actionLabel = typeof ap.detail?.actionLabel === "string" ? ap.detail.actionLabel : undefined;
                      const bodyMd = formatSecretGuidanceMarkdown({
                        summary: ap.summary,
                        actionUrl,
                        actionLabel,
                      });
                      if (!bodyMd) return null;
                      const copyKey = `legacy-secret-guide:${ap.id}`;
                      return (
                        <div key={copyKey} className="agent-turn pp-paperclip-turn">
                          <div className="agent-reply pp-assistant-turn" aria-label={apAgent?.name ?? tr("伙伴", "Partner")}>
                            <article className="pp-assistant-msg" aria-label={apAgent?.name ?? tr("伙伴", "Partner")}>
                              <div className="pp-assistant-header">
                                <PartnerAvatar agent={apAgent} size="xs" fallbackLabel="AI" />
                                <strong className="pp-assistant-name">{apAgent?.name ?? tr("伙伴", "Partner")}</strong>
                                <span className="pp-handoff-kind-pill" data-tone="warn">{tr("配置指引", "Setup Guide")}</span>
                              </div>
                              {ap.title && (
                                <div className="pp-thread-item-title">{ap.title}</div>
                              )}
                              <div className="pp-assistant-body">
                                <AgentMarkdown text={bodyMd} incomplete={false} onOpenLink={openExternalLink} />
                              </div>
                              <div className="pp-assistant-foot">
                                <div className="pp-assistant-actions">
                                  <Tooltip
                                    content={copiedMsgId === copyKey ? tr("已复制", "Copied") : tr("复制", "Copy")}
                                    placement="up"
                                    renderAnchor={(props) => (
                                      <button
                                        {...props}
                                        type="button"
                                        className="pp-msg-action-btn pp-msg-icon-btn"
                                        data-copied={copiedMsgId === copyKey || undefined}
                                        aria-label={copiedMsgId === copyKey ? tr("已复制", "Copied") : tr("复制", "Copy")}
                                        onClick={() => { void handleCopyMessage(copyKey, bodyMd); }}
                                      >
                                        <CopyActionIcon copied={copiedMsgId === copyKey} />
                                      </button>
                                    )}
                                  />
                                </div>
                              </div>
                            </article>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                    {!awaitingChatHistory && <ConversationNavigator
                      key={stageChannelId}
                      turns={chatTurns}
                      scroll={chatScroll}
                      onLoadEarlier={!cloudConversationPages && chatPage?.hasEarlier ? loadEarlierTurns : undefined}
                    />}
                    {!awaitingChatHistory && chatScroll.showLatest && hasRuns && (
                      <ScrollToBottomButton onClick={() => chatScroll.scrollToBottom("smooth")} />
                    )}
                    <ConversationSelectionQuoteBar
                      container={chatScroll.streamEl}
                      disabled={awaitingChatHistory || !hasRuns || chatShareSelectMode}
                      primaryAction={{
                        label: tr("引用", "Quote"),
                        shortcutKey: "L",
                        onSelect: (quotedText) => {
                          updateDraft((prev) => addAgentDraftQuote(prev, { text: quotedText }));
                          requestAnimationFrame(() => {
                            applyPrefillFocusToComposer(composerRef.current, chatDraftStore.getSnapshot().text.length);
                          });
                        },
                      }}
                    />
            </>
          );

          const renderChatComposer = (extOverrides?: ExternalLocalComposerOverrides) => (
            <IsolatedAgentComposer
              className={extOverrides?.className}
              statusBanner={extOverrides?.statusBanner}
              onEscape={extOverrides?.onEscape}
              composer={composerRef}
              draftStore={chatDraftStore}
              workbenchContext={chatContext.menu}
              returnOrgId={activeOrgId ?? undefined}
              currentAgentId={primaryAgent?.id}
              browserScopeId={currentChannel ? "channel:" + currentChannel.id : undefined}
              mentionAgents={[]}
              mentionPartnerMap={agentsById}
              slashCommands={SUGGESTED_SLASH_COMMANDS}
              playbooks={agentPlaybooks}
              projects={projects}
              availableSkills={availableComposerSkills}
              mentionDocuments={composerMentionDocs}
              onSearchWorkspaceFiles={primaryAgent ? handleSearchWorkspaceFiles : undefined}
              onExecuteSlashAction={executeSlashAction}
              onSelectPlaybook={(playbook, remainingText) => triggerPlaybook(playbook, remainingText)}
              onOpenLink={openExternalLink}
              onPreviewOpenChange={setChatComposerPreviewOpen}
              showCommandButtons
              leadingAction={!isExternalReader && (bundle?.providers?.length ?? 0) > 0 ? (
                <div className="pp-composer-leading-group">
                  <ComposerRuntimePicker
                    providers={bundle?.providers ?? []}
                    value={chatRuntimeOverride}
                    partner={primaryAgent ?? null}
                    scopeLabel={tr("当前对话", "Current chat")}
                    disabled={sending || Boolean(runningRun)}
                    onChange={(next) => setChatRuntimeOverride(next)}
                    onResetToDefault={() => setChatRuntimeOverride(null)}
                    onOpenRuntimeSettings={() => { setSettingsPage("runtimes"); setSection("settings"); }}
                  />
                </div>
              ) : undefined}
              label={tr("消息", "Message")}
              placeholder={currentExternalHeaderBadge
                ? tr("就这段{platform}记录在本地问 AI（不会发回{platform}）…", "Ask AI locally about this {platform} thread (won't post back to {platform})…", {
                    platform: currentExternalHeaderBadge.platformLabel,
                  })
                : !runningRun && currentChannelDirectAsyncSubagents.some((s) => s.wakeOnComplete)
                  ? tr("跨引擎子代理运行中，完成后自动唤醒 {partner}；也可随时发送新消息…", "Sub-agent running; will auto-wake {partner} when done. You can still send a new message…", { partner: primaryAgent?.name ?? tr("伙伴", "Partner") })
                  : !runningRun && currentChannelDirectAsyncCommands.some((c) => c.wakeOnComplete)
                    ? tr("后台命令执行中，完成后自动唤醒 {partner}；也可随时发送新消息…", "Background command running; will auto-wake {partner} when done. You can still send a new message…", { partner: primaryAgent?.name ?? tr("伙伴", "Partner") })
                    : tr("给 {partner} 发消息，输入 / 唤起指令，@ 引用空间、文件与技能…", "Message {partner} — type / for commands, @ to reference Spaces, files, and skills…", { partner: primaryAgent?.name ?? tr("伙伴", "Partner") })}
              pending={sending}
              available={Boolean(bundle && currentChannel && !sending && !runningRun && !restarting)}
              notice={embedded ? undefined : error || undefined}
              onDismissNotice={() => setError("")}
              showStop={Boolean(runningRun)}
              onSubmit={handleComposerSubmit}
              onOpenTask={isExternalReader || directPartnerChat ? openMatterXray : openMatterInSidebar}
              onOpenMessage={() => {}}
              runActions={runningRun ? (
                <Tooltip
                  content={stopping ? tr("正在停止", "Stopping") : tr("停止", "Stop")}
                  placement="up"
                  renderAnchor={(props) => (
                    <Button {...props} variant="filled" iconOnly disabled={stopping}
                      aria-label={stopping ? tr("正在停止", "Stopping") : tr("停止", "Stop")}
                      onClick={() => { void handleStop(runningRun.id); }}>
                      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                        <rect x="4" y="4" width="8" height="8" rx="1.5" />
                      </svg>
                    </Button>
                  )}
                />
              ) : undefined}
            />
          );

          const chat = isConfigOpen ? null : (
              <div
                className="pp-chat-main agent-view"
                ref={embedded ? toolChatRef : chatMainRef}
                data-compact-stream={isCompactChatStream || undefined}
                data-external-reader={isExternalReader || undefined}
              >
              {isExternalReader ? (
                <div className="agent-conversation pp-ext-reader-stage">
                  {renderChatHistoryStream()}
                </div>
              ) : (
                <ChatConversationStage
                  partner={stagePartner}
                  channelId={stageChannelId}
                  hasRuns={hasRuns}
                  railOrderIndex={stageRailOrderIndex}
                  scene={liveChatScene}
                  whisper={dotWhisper}
                  gazeContainerRef={chatMainRef}
                  onPetTap={handleDotPartnerPoke}
                  onPetDoubleClick={stagePartner ? () => {
                    openPartnerConfig(stagePartner.id, { initialSection: "appearance" });
                  } : undefined}
                  title={stagePartner ? tr("点击与 {name} 互动 · 双击自定义形象", "Click to interact with {name} · Double-click to customize avatar", { name: stagePartner.name }) : undefined}
                >
                  {({ renderHeroCompanion }) => renderChatHistoryStream(renderHeroCompanion)}
                </ChatConversationStage>
              )}

              {currentChannel && primaryAgent && <CapabilityDock key={currentChannel.id} workspace={partnerCapabilities}
                onOpenTab={tabId => openEmbeddedBrowserRef.current({tabId,channelId:currentChannel.id,agentId:primaryAgent.id})} />}
              {currentChannelApprovals.length > 0 && (
                <div className="pp-chat-approval-dock-wrap">
                  <ComposerApprovalDock
                    approvals={currentChannelApprovals}
                    agentsById={agentsById}
                    focusedApprovalId={focusedApprovalId}
                    onConsumeFocusedApproval={() => setFocusedApprovalId(null)}
                    onResolve={(id, status, chosenOptionId, note, extra) => resolveApproval(id, status, chosenOptionId, note, extra)}
                    onSecretSubmitted={async () => {
                      await loadBundle();
                      if (selectedTaskId) await loadMatterXray(selectedTaskId);
                      if (sidebarTaskId && sidebarTaskId !== selectedTaskId) await loadMatterXray(sidebarTaskId);
                    }}
                    onOpenLink={openExternalLink}
                  />
                </div>
              )}

              {currentChannelDirectAsyncSubagents.length > 0 && (
                <div className="pp-chat-async-dock-wrap">
                  <ActiveAsyncSubagentDock
                    subagents={currentChannelDirectAsyncSubagents}
                    onCancelSubagent={(jobId) => handleCancelAsyncSubagent(jobId)}
                    onFetchStatus={handleFetchAsyncSubagentStatus}
                  />
                </div>
              )}

              {currentChannelDirectAsyncCommands.length > 0 && (
                <div className="pp-chat-async-dock-wrap">
                  <ActiveAsyncCommandDock
                    commands={currentChannelDirectAsyncCommands}
                    partnerName={primaryAgent?.name}
                    onCancelCommand={(jobId) => handleCancelAsyncCommand(jobId)}
                    onFetchStatus={handleFetchAsyncCommandStatus}
                  />
                </div>
              )}

              {currentChannelDirectWakeupWatches.length > 0 && (
                <div className="pp-chat-async-dock-wrap">
                  <ActiveWakeupWatchDock
                    watches={currentChannelDirectWakeupWatches}
                    partnerName={primaryAgent?.name}
                    onCancelWatch={(watchId, triggerId) => handleCancelWakeupWatch(watchId, undefined, triggerId)}
                    onCheckWatchNow={(watchId, triggerId) => handleCheckWakeupWatchNow(watchId, undefined, triggerId)}
                    onTriggerWatchNow={(watchId) => handleTriggerWakeupWatchNow(watchId)}
                  />
                </div>
              )}

              {visibleRemotePendingApprovals.length > 0 && (
                <div className="pp-cloud-banner-stack">
                  {visibleRemotePendingApprovals.slice(0, 2).map((ap) => (
                    <div key={ap.approvalId} className="pp-cloud-banner is-approval" role="region" aria-label={tr("异机待办审批", "Remote device pending approval")}>
                      <div className="pp-cloud-banner-copy">
                        <span className="pp-cloud-badge is-warm">{tr("异机审批 · {device}", "Remote Approval · {device}", {
                          device: deviceNameForId(cloudStatus, ap.requestDeviceId, ap.requestDeviceName),
                        })}</span>
                        <span className="pp-cloud-banner-title">{ap.title}</span>
                        {ap.summary && <span className="pp-cloud-banner-sub">{ap.summary}</span>}
                      </div>
                      <div className="pp-cloud-banner-actions">
                        {ap.actionKind === "secret_input" ? (
                          <span className="pp-cloud-badge">{tr("需在发起设备安全录入", "Requires secure entry on originating device")}</span>
                        ) : (
                          <>
                            <Button
                              variant="filled"
                              size="small"
                              disabled={resolvingRemoteApprovalId === ap.approvalId}
                              onClick={() => void handleResolveWorkspaceRemoteApproval(ap, "approved", pickRemoteApproveOptionId(ap.options))}
                            >
                              {tr("批准", "Approve")}
                            </Button>
                            <Button
                              variant="capsule"
                              size="small"
                              disabled={resolvingRemoteApprovalId === ap.approvalId}
                              onClick={() => void handleResolveWorkspaceRemoteApproval(ap, "rejected", pickRemoteRejectOptionId(ap.options))}
                            >
                              {tr("拒绝", "Reject")}
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {primaryAgentEngineConsistency?.silentDowngradeBlocked && !activeSingleTurnOverride && (
                <div className="pp-cloud-banner-stack">
                  <div className="pp-cloud-banner is-guardrail" role="alert">
                    <div className="pp-cloud-banner-copy">
                      {primaryProvider && isKeylineRuntime(primaryProvider) ? (
                        <KeylineAiAccess provider={primaryProvider} onRefresh={handleDiscoverCli} refreshing={probing} />
                      ) : (
                        <>
                          <span className="pp-cloud-banner-title">
                            {tr("这台电脑暂时用不了「{provider}」", "“{provider}” is unavailable on this computer", { provider: primaryAgentEngineConsistency.primaryProviderName })}
                          </span>
                          <span className="pp-cloud-banner-sub">
                            {tr("请在「设置 → AI 与模型」检查配置。未经你确认，伙伴不会切换引擎。", "Check Settings → AI & Models. Your partner will only switch runtimes with your approval.")}
                          </span>
                          {isKeylineRuntime(primaryAgentEngineConsistency.localAlternatives[0]) && (
                            <span className="pp-cloud-banner-sub">{keylineAiDisclosure()}</span>
                          )}
                        </>
                      )}
                    </div>
                    <div className="pp-cloud-banner-actions">
                      {primaryAgentEngineConsistency.matchingRemoteDevices[0] && (() => {
                        const target = onlinePeerWorkstations.find(
                          d => d.deviceId === primaryAgentEngineConsistency.matchingRemoteDevices[0]!.deviceId,
                        );
                        return target ? (
                          <Button
                            variant="filled"
                            size="small"
                            onClick={() => openRemoteDevice(target)}
                          >
                            {tr("打开「{device}」工作台", "Open \"{device}\"", { device: deviceDisplayName(target) })}
                          </Button>
                        ) : null;
                      })()}
                      {primaryAgentEngineConsistency.canInstallLocally && !isKeylineRuntime(primaryProvider) && (
                        <Button
                          variant="capsule"
                          size="small"
                          onClick={() => runtimeInstallManager.openModal()}
                        >
                          {tr("本机安装 / 登录", "Install / Sign In Locally")}
                        </Button>
                      )}
                      {currentChannel && primaryAgentEngineConsistency.localAlternatives[0] && (
                        <Button
                          variant="text"
                          size="small"
                          onClick={() => setSingleTurnRuntimeOverride({
                            channelId: currentChannel.id,
                            providerId: primaryAgentEngineConsistency.localAlternatives[0]!.id,
                            providerName: primaryAgentEngineConsistency.localAlternatives[0]!.name,
                          })}
                        >
                          {tr("仅本次改用 {name}", "Use {name} for this turn only", { name: primaryAgentEngineConsistency.localAlternatives[0]!.name })}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {(onlinePeerWorkstations.length > 0 || activeSingleTurnOverride) && (
                <div className="pp-cloud-workstation-bar" role="region" aria-label={tr("在线电脑工作台", "Online computer workstations")}>
                  <span className="pp-cloud-workstation-label">
                    {tr("工作台：本机", "Workstation: Local")}
                  </span>
                  {onlinePeerWorkstations.length > 0 && (
                    <div className="pp-cloud-workstation-pills">
                      {onlinePeerWorkstations.map((dev) => (
                        <button
                          key={dev.deviceId}
                          type="button"
                          className="pp-cloud-workstation-pill"
                          onClick={() => openRemoteDevice(dev)}
                        >
                          <span className="pp-cloud-online-dot" aria-hidden="true" />
                          {deviceDisplayName(dev)}
                        </button>
                      ))}
                    </div>
                  )}
                  {activeSingleTurnOverride && (
                    <span className="pp-cloud-override-pill">
                      {tr("仅本次临时改用：{name}", "One-turn override: {name}", { name: activeSingleTurnOverride.providerName })}
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => setSingleTurnRuntimeOverride(null)}
                      >
                        {tr("取消", "Cancel")}
                      </button>
                    </span>
                  )}
                </div>
              )}

              {chatShareSelectMode ? (
                <ConversationShareSelectBar
                  selectedCount={validChatShareSelectedCount}
                  totalCount={allChatShareMsgIds.length}
                  hasLatestPreset={latestChatShareMsgIds.length > 0 && latestChatShareMsgIds.length < allChatShareMsgIds.length}
                  onSelectAll={() => setChatShareSelectedIds(allChatShareMsgIds)}
                  onSelectLatest={() => setChatShareSelectedIds(latestChatShareMsgIds)}
                  onClear={() => setChatShareSelectedIds([])}
                  onCancel={() => setChatShareSelectMode(false)}
                  onConfirm={confirmChatShareSelection}
                />
              ) : isExternalReader ? (
                <ExternalMessagesReaderBar
                  key={stageChannelId}
                  mode={extInputMode}
                  onModeChange={setExtInputMode}
                  platformLabel={currentExternalHeaderBadge?.platformLabel ?? tr("外部平台", "External Platform")}
                  chatTitle={currentExternalHeaderBadge?.cleanTitle ?? currentChannel?.title ?? tr("外部会话", "External Chat")}
                  botLabel={currentExternalBotLabel || tr("机器人", "Bot")}
                  canReplyExternally={canManualSendToExternal}
                  isRunning={Boolean(runningRun)}
                  stopping={stopping}
                  onStopRun={() => {
                    if (runningRun) void handleStop(runningRun.id);
                  }}
                  onSendExternalReply={handleSendExternalReply}
                  renderLocalComposer={renderChatComposer}
                />
              ) : (
                <>
                  {(() => {
                    const activePresenceCue = bundle?.snapshot.presence?.activeCue ?? null;
                    if (!directPartnerChat || !activePresenceCue || runningRun || sending) return null;
                    return (
                      <PresenceCueBar
                        cue={activePresenceCue}
                        partnerName={primaryAgent?.name}
                        yielding={composerHasText}
                        busy={presenceRespondBusy}
                        onQuickReply={(cue: PresenceCue, opt: PresenceQuickReply) => {
                          setPresenceRespondBusy(true);
                          void workspaceRpc<{
                            materializedMessageId?: string | null;
                            replyText?: string | null;
                          }>("presence_respond", {
                            cueId: cue.id,
                            action: opt.action,
                            replyLabel: opt.label,
                            snoozeMinutes: opt.snoozeMinutes,
                          })
                            .then(async (res) => {
                              if (opt.action === "reply" && res?.replyText && currentChannel) {
                                await handleComposerSubmit({
                                  ...emptyAgentDraft(),
                                  text: res.replyText,
                                  requestId: crypto.randomUUID(),
                                  ...(res.materializedMessageId
                                    ? {
                                      replyTo: {
                                        id: res.materializedMessageId,
                                        role: "assistant" as const,
                                        excerpt: cue.text,
                                      },
                                    }
                                    : {}),
                                });
                              }
                            })
                            .catch(() => {})
                            .finally(() => { setPresenceRespondBusy(false); });
                        }}
                        onDismiss={(cue: PresenceCue) => {
                          void workspaceRpc("presence_respond", {
                            cueId: cue.id,
                            action: "dismiss",
                          }).catch(() => {});
                        }}
                      />
                    );
                  })()}
                  {renderChatComposer()}
                </>
              )}
              </div>
          );
          return section === "tools"
            ? renderToolsWorkspace(chat)
            : section === "browser"
              ? renderBrowserWorkspace(chat)
              : renderPartnersPage(chat);
        })()}
              </ToolWorkbenchProvider>
            </DeskHeaderProvider>
      </main>
          </div>
          <div className="pp-side-column-slot" ref={setSideColumnSlotEl} />
          <div className="pp-shell-pinned-slot" ref={setPinnedHeaderSlotEl} />
      </div>

      {/* Artifact & Tool Image Preview Modals from Chat */}
      {chatPreviewArtifact && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={chatPreviewArtifact.name}
          onCancel={() => setChatPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            artifact={chatPreviewArtifact}
            onClose={() => setChatPreviewArtifact(null)}
            onOpenLink={openExternalLink}
          />
        </Modal>
      )}
      {chatPreviewToolImage && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={chatPreviewToolImage.name}
          onCancel={() => setChatPreviewToolImage(null)}
        >
          <ToolImagePreview
            target={chatPreviewToolImage}
            onClose={() => setChatPreviewToolImage(null)}
            onOpenLink={openExternalLink}
          />
        </Modal>
      )}

      {/* Frameless Quick Task Composer Overlay (Shares AgentComposer directly without outer modal chrome) */}
      {modal === "task" && (
        <Modal
          open
          className="pp-quick-task-modal"
          data-state={taskModalClosing ? "closing" : "open"}
          title={taskModalIntent === "micro_tool" ? tr("新建小工具", "New Micro-Tool") : tr("新建任务", "New Task")}
          onCancel={closeNewTaskModal}
          onPointerDown={(event) => {
            taskModalBackdropDownRef.current = event.target === event.currentTarget;
          }}
          onClick={(event) => {
            const clickedBackdrop = taskModalBackdropDownRef.current && event.target === event.currentTarget;
            taskModalBackdropDownRef.current = false;
            if (clickedBackdrop) {
              closeNewTaskModal();
            }
          }}
        >
          <IsolatedAgentComposer
            className="pp-task-composer"
            composer={taskComposerRef}
            draftStore={taskDraftStore}
            workbenchContext={newTaskContext.menu}
            mentionAgents={[]}
            mentionPartnerMap={agentsById}
            slashCommands={taskSlashCommands}
            availableSkills={taskComposerSkills}
            mentionDocuments={composerMentionDocs}
            onSearchWorkspaceFiles={taskTargetAgent ? handleSearchTaskWorkspaceFiles : undefined}
            onOpenLink={openExternalLink}
            showCommandButtons
            popoverPlacement="down"
            submitLabel={submittingTask ? tr("派发中…", "Dispatching…") : (taskModalIntent === "micro_tool" ? tr("交给伙伴制作", "Assign to Partner") : tr("派发任务", "Dispatch Task"))}
            label={taskModalIntent === "micro_tool" ? tr("小工具需求", "Micro-Tool Spec") : tr("任务内容", "Task Details")}
            placeholder={taskModalIntent === "micro_tool"
              ? tr("描述你想做的本地小工具（可附样例文件或截图），伙伴会开发、测试并直接放进「工具」…", "Describe the local Micro-Tool you want (attach samples or screenshots). Your Partner will build, test, and add it directly to Tools…")
              : tr("直接写下要推进的事、背景或交付要求，输入 / 或 @ 引用空间、文件与技能…", "Describe the task, background, or deliverables. Type / or @ to reference Spaces, files, and skills…")}
            pending={submittingTask}
            available={Boolean(bundle && activeAgents.length > 0 && !submittingTask)}
            showStop={false}
            onSubmit={submitTaskDraft}
            onOpenTask={() => setSection("tasks")}
            onOpenMessage={() => {}}
            leadingAction={(
              <div className="pp-quick-task-chips">
                {taskModalIntent === "task" && activeProjects.length > 0 && (
                  <CapsuleSelect
                    id="task-project"
                    className="pp-quick-task-chip"
                    variant="compact"
                    aria-label={tr("所属项目", "Project")}
                    title={selectedTaskProject?.name ?? (taskProjectId === "auto" ? tr("自动归类", "Auto-categorize") : tr("未分类", "Unassigned"))}
                    selectedLabel={selectedTaskProject?.name ?? (taskProjectId === "auto" ? tr("自动归类", "Auto-categorize") : tr("未分类", "Unassigned"))}
                    value={selectedTaskProject ? taskProjectId : (taskProjectId === "auto" ? "auto" : "")}
                    onChange={(e) => {
                      setTaskProjectId(e.target.value);
                    }}
                  >
                    <option value="auto">{tr("自动归类", "Auto-categorize")}</option>
                    <option value="">{tr("未分类", "Unassigned")}</option>
                    {activeProjects.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </CapsuleSelect>
                )}
                {(() => {
                  const targetTaskAgent = chiefAgent ?? secretaryAgent ?? activeAgents[0];
                  const effectiveNewTaskRuntime = resolveRuntimeInheritance({
                    providers: bundle?.providers ?? [],
                    override: newTaskRuntimeOverride,
                    space: selectedTaskProject ?? null,
                    partner: targetTaskAgent ?? null,
                  });
                  return (
                    <>
                      <ExecutionSafetyModePicker
                        mode={newTaskSafetyOverride}
                        lockedReadonly={targetTaskAgent?.executionSafetyMode === "readonly"}
                        scopeLabel={tr("当前任务", "This task")}
                        provider={effectiveNewTaskRuntime.effectiveProvider ?? (targetTaskAgent ? providersById.get(targetTaskAgent.runtimeProviderId) : undefined)}
                        disabled={submittingTask}
                        onSelectMode={(mode) => setNewTaskSafetyOverride(mode)}
                        onResetToDefault={() => setNewTaskSafetyOverride(null)}
                      />
                      {(bundle?.providers?.length ?? 0) > 0 && (
                        <ComposerRuntimePicker
                          providers={bundle?.providers ?? []}
                          value={newTaskRuntimeOverride}
                          pinSelectedModel
                          space={selectedTaskProject ?? null}
                          partner={targetTaskAgent ?? null}
                          scopeLabel={tr("当前任务", "This task")}
                          popoverPlacement="down"
                          disabled={submittingTask}
                          onChange={(next) => setNewTaskRuntimeOverride(next)}
                          onResetToDefault={() => setNewTaskRuntimeOverride(null)}
                          onOpenRuntimeSettings={() => {
                            setModal(null);
                            setSettingsPage("runtimes");
                            setSection("settings");
                          }}
                        />
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          />
        </Modal>
      )}

      {modal === "schedule" && schedModel && (() => {
        const previewNextAt = scheduleTimeValid() ? computeStartsAtFromDraft(schedTiming) : undefined;

        const selectedSchedTool = schedTools.find(t => t.id === schedToolId);
        const sourceShortcut = agentPlaybooks.find(p => p.id === schedPlaybookId);

        const cadenceLabels: Record<TaskScheduleCadence, string> = {
          once: tr("单次", "Once"),
          hourly: tr("每小时", "Hourly"),
          daily: tr("每天", "Daily"),
          weekdays: tr("工作日", "Weekdays"),
          weekly: tr("每周", "Weekly"),
        };
        const weekdayLabels = [
          tr("周日", "Sun"),
          tr("周一", "Mon"),
          tr("周二", "Tue"),
          tr("周三", "Wed"),
          tr("周四", "Thu"),
          tr("周五", "Fri"),
          tr("周六", "Sat"),
        ];
        const schedRuntimeLabel = schedRuntimeProviderId
          ? (() => {
              const p = providersById.get(schedRuntimeProviderId);
              return p ? providerDisplayLabel(p) : "";
            })()
          : "";
        const advancedSummary = [schedText.trim() && selectedSchedAgent?.name, selectedSchedProject?.name, schedRuntimeLabel,
          schedNotifyBindingId && schedDestinationLabel, schedOnlyOnChange && tr("仅变化时提醒", "Changes only")].filter(Boolean).join(" · ");
        const firstIssue = schedIssues[0];
        const focusIssue = () => {
          if (!firstIssue) return;
          if (["sched-agent", "sched-project", "sched-connector"].includes(firstIssue.target)) setSchedShowMore(true);
          requestAnimationFrame(() => {
            const field = document.getElementById(firstIssue.target);
            field?.focus({ preventScroll: true });
            field?.scrollIntoView({ block: "center" });
          });
        };
        const effectiveSchedTitle = deriveScheduleTitle(schedTitle, schedText, selectedSchedTool?.title);
        const canSubmitSchedule = Boolean(effectiveSchedTitle && (schedText.trim() || schedToolId)
          && !submittingSchedule && !schedIssues.length && (!editingScheduleId || editingSchedule));

        if (viewScheduleHistory && editingSchedule && activeOrgId) {
          return <Modal open className="pp-org-modal sr-modal"
            title={tr("「{name}」的版本记录","History of {name}",{name:editingSchedule.title})}
            onCancel={()=>{ if(!historyBusy)setViewScheduleHistory(false); }}>
            <ScheduleRevision key={editingSchedule.id} id={editingSchedule.id} orgId={activeOrgId}
              onBusy={setHistoryBusy} onClose={()=>setViewScheduleHistory(false)}
              onChanged={({current})=>{
                setViewScheduleHistory(false);setEditingScheduleId(null);setModal(null);
                void loadBundle();
                showWorkspaceNotice(current.enabled ? tr("已恢复配置，未补跑或重发","Settings restored without replay")
                  : tr("已恢复配置，规则仍暂停","Settings restored. Schedule remains paused."));
              }}/>
          </Modal>;
        }

        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal pp-schedule-editor"
            title={editingScheduleId ? tr("编辑定时执行", "Edit Schedule") : tr("新建定时执行", "New Schedule")}
            onCancel={() => {
              if (submittingSchedule) return;
              setEditingScheduleId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                {firstIssue ? (
                  <button type="button" className="pp-sched-jump" onClick={focusIssue} title={firstIssue.message}>
                    <span aria-live="polite">{firstIssue.message}</span><span aria-hidden="true">›</span>
                  </button>
                ) : staysPaused ? (
                  <small className="pp-sched-state">{tr("保存后仍暂停", "Stays paused after saving")}</small>
                ) : !editingScheduleId && (
                  <small className="pp-sched-state">{tr("创建后自动开启", "Enabled on creation")}</small>
                )}
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingSchedule}
                  onClick={() => {
                    setEditingScheduleId(null);
                    setModal(null);
                  }}
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitSchedule}
                  onClick={() => { void submitScheduleForm(); }}
                >
                  {submittingSchedule ? tr("保存中…", "Saving…") : editingScheduleId ? tr("保存", "Save") : tr("创建", "Create")}
                </button>
              </div>
            )}
          >
            <form className="pp-org-modal-form" onSubmit={(e) => { void submitScheduleForm(e); }}>
              {editingSchedule && !editingSchedule.setupRequired?.length && activeOrgId && !toolScheduleDraft && (
                <div className="sr-history-link">
                  <button type="button" className="pp-text-link" disabled={submittingSchedule || !!unsavedSchedule}
                    onClick={()=>setViewScheduleHistory(true)}>{tr("版本记录","Version history")}</button>
                  {unsavedSchedule && <span>{tr("保存更改后可查看和恢复旧版", "Save changes to view or restore earlier versions")}</span>}
                </div>
              )}
              {editingSchedule && priorScheduleBindings(editingSchedule, bundle?.schedules ?? []).map(({ prior, projectId, input, variables }) => {
                const toolInput = schedToolId === editingSchedule.toolId && input;
                const settings = [projectId && activeProjects.some(p => p.id === projectId) && tr("关联空间", "linked space"),
                  toolInput && tr("工具输入", "tool input"), Object.keys(variables).length > 0 && tr("变量", "variables")].filter(Boolean);
                return <div key={prior.id} className="pp-onboard-field">
                  <span className="pp-onboard-label">
                    {prior.enabled ? tr("「{name}」正在运行。相同数据只能开启一份。", "{name} is active. Only one copy can use the same data.", { name: prior.title })
                      : tr("本机已有「{name}」", "On this device · {name}", { name: prior.title })}
                  </span>
                  {settings.length > 0 && <button type="button" className="pp-org-ghost-btn" onClick={() => {
                    if (projectId && activeProjects.some(p => p.id === projectId)) setSchedProjectId(projectId);
                    if (toolInput) setSchedToolDraft(initialToolDraft(selectedSchedTool, toolInput));
                    setSchedVariables(prev => ({ ...prev, ...variables }));
                    setSchedShowMore(true);
                    showDotWhisper(tr("已填入本机设置，检查后再保存", "Local settings filled in. Review before saving."));
                  }}>{tr("沿用{fields}", "Reuse {fields}", { fields: settings.join(tr("、", ", ")) })}</button>}
                </div>;
              })}
              {toolScheduleDraft && !editingSchedule?.setupRequired?.some(f => f !== "input") ? (
                <div className="pp-sched-note" role="status">{tr("已带入工具输入。请核对时间和内容，保存后到「自动化」开启。", "Tool input filled in. Check the time and details, then enable the saved rule in Automations.")}</div>
              ) : editingSchedule?.setupRequired?.length ? <ScheduleSetupNote fields={editingSchedule.setupRequired} /> : null}
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="sched-title">
                  {tr("名称", "Name")}
                  <span className="pp-onboard-optional">{tr("选填，留空自动生成", "Optional, auto-generated if empty")}</span>
                </label>
                <input
                  id="sched-title"
                  type="text"
                  autoFocus
                  className="pp-onboard-input"
                  value={schedTitle}
                  placeholder={tr("例如：工作日晨报", "e.g. Weekday Morning Briefing")}
                  onChange={(e) => setSchedTitle(e.target.value)}
                />
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="sched-cadence">
                  {tr("执行时间", "Schedule")}
                </label>
                <div className="pp-sched-timing-row">
                  <CapsuleSelect
                    id="sched-cadence"
                    className="pp-onboard-select pp-sched-cadence-select"
                    variant="compact"
                    selectedLabel={cadenceLabels[schedTiming.cadence]}
                    value={schedTiming.cadence}
                    onChange={e => {
                      const cadence = e.target.value as TaskScheduleCadence;
                      setSchedTiming(prev => ({ ...prev, cadence, timeOfDay: prev.timeOfDay || "09:00" }));
                    }}
                  >
                    <option value="daily">{cadenceLabels.daily}</option>
                    <option value="weekdays">{cadenceLabels.weekdays}</option>
                    <option value="weekly">{cadenceLabels.weekly}</option>
                    <option value="hourly">{cadenceLabels.hourly}</option>
                    <option value="once">{cadenceLabels.once}</option>
                  </CapsuleSelect>
                  {schedTiming.cadence === "once" && (
                    <input
                      id="sched-date"
                      type="date"
                      aria-label={tr("执行日期", "Run date")}
                      className="pp-onboard-input pp-sched-date-input"
                      value={schedTiming.dateStr}
                      onChange={(e) => setSchedTiming((prev) => ({ ...prev, dateStr: e.target.value }))}
                    />
                  )}
                  {schedTiming.cadence === "hourly" ? (
                    <CapsuleSelect id="sched-minute" className="pp-onboard-select pp-sched-minute" variant="compact"
                      aria-label={tr("每小时触发分钟", "Minute past each hour")}
                      value={schedTiming.timeOfDay.slice(3, 5)}
                      selectedLabel={tr("{min} 分", ":{min}", { min: schedTiming.timeOfDay.slice(3, 5) })}
                      onChange={(e) => {
                        const minute = e.target.value;
                        setSchedTiming(prev => ({ ...prev, timeOfDay: prev.timeOfDay.slice(0, 3) + minute }));
                      }}>
                      {Array.from({ length: 60 }, (_, index) => {
                        const min = String(index).padStart(2, "0");
                        return <option key={min} value={min}>{tr("{min} 分", ":{min}", { min })}</option>;
                      })}
                    </CapsuleSelect>
                  ) : <input
                    id="sched-time"
                    type="time"
                    aria-label={tr("执行时间", "Run time")}
                    className="pp-onboard-input pp-sched-time-input"
                    value={schedTiming.timeOfDay}
                    onChange={(e) => {
                      const timeOfDay = e.target.value;
                      setSchedTiming(prev => ({ ...prev, timeOfDay }));
                    }}
                  />}
                </div>
                {schedTiming.cadence === "weekly" && (
                  <div className="pp-sched-weekday-row" role="radiogroup" aria-label={tr("选择每周执行日", "Select day of week")}>
                    {([1, 2, 3, 4, 5, 6, 0] as const).map((dayIdx) => (
                      <button
                        key={dayIdx}
                        type="button"
                        role="radio"
                        aria-checked={schedTiming.weekday === dayIdx}
                        className="pp-sched-weekday-pill"
                        onClick={() => setSchedTiming((prev) => ({ ...prev, weekday: dayIdx }))}
                      >
                        {weekdayLabels[dayIdx]}
                      </button>
                    ))}
                  </div>
                )}
                <span className="pp-sched-next-hint">
                  {!previewNextAt ? scheduleTimeHint : staysPaused
                    ? tr("若现在开启，首次执行 {time}", "If enabled now, first run {time}", { time: formatNextRunLabel(previewNextAt) })
                    : tr("下次执行 {time}", "Next run {time}", { time: formatNextRunLabel(previewNextAt) })}
                </span>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="sched-text">
                  {tr("做什么", "What to run")}
                  {sourceShortcut && (
                    <span className="pp-auto-linked-chip">
                      {tr("来自「{title}」 · 独立保存", "Saved copy of {title}", { title: sourceShortcut.title })}
                    </span>
                  )}
                </label>
                <textarea
                  id="sched-text"
                  className="pp-onboard-textarea"
                  rows={3}
                  required={!schedToolId}
                  value={schedText}
                  placeholder={schedToolId
                    ? tr("选填：补充需要伙伴进一步分析或整理的要求", "Optional: add extra instructions for your Partner to analyze or summarize")
                    : tr("例如：汇总昨日重要消息与代码进展，整理成简报", "e.g. Summarize yesterday's key messages and code progress into a briefing")}
                  onChange={(e) => setSchedText(e.target.value)}
                />
              </div>

              <ScheduleSteps tools={schedTools} toolId={schedToolId} model={schedModel}
                draft={schedToolDraft} onDraft={setSchedToolDraft} mode={schedToolGateMode} onMode={setSchedToolGateMode}
                onTool={id => {
                  if (schedToolId) schedDrafts.current.set(schedToolId, schedToolDraft);
                  setSchedToolId(id);
                  setSchedToolDraft(schedDrafts.current.get(id) ?? initialToolDraft(schedTools.find(t => t.id === id)));
                }}
                withPrompt={Boolean(schedText.trim())}
                onVariable={(key, value) => setSchedVariables(prev => ({ ...prev, [key]: value }))} />

              <div className="pp-project-advanced-wrap">
                <button
                  type="button"
                  className="pp-project-advanced-toggle"
                  aria-expanded={schedShowMore}
                  onClick={() => setSchedShowMore((v) => !v)}
                >
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ transform: schedShowMore ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                    aria-hidden="true"
                  >
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>{tr("更多设置", "More Settings")}</span>
                  {!schedShowMore && advancedSummary && (
                    <span className="pp-auto-advanced-badge" title={advancedSummary}>{advancedSummary}</span>
                  )}
                </button>

                {schedShowMore && (
                  <div className="pp-project-advanced-body">
                    {(activeProjects.length > 0 || schedProjectId) && (
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="sched-project">
                          {tr("关联空间", "Linked Space")}
                          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                        </label>
                        <CapsuleSelect
                          id="sched-project"
                          className="pp-onboard-select"
                          variant="compact"
                          selectedLabel={selectedSchedProject?.name ?? (schedProjectId ? tr("空间不可用", "Space unavailable") : tr("不关联空间", "None"))}
                          value={schedProjectId}
                          onChange={(e) => setSchedProjectId(e.target.value)}
                        >
                          <option value="">{tr("不关联空间", "None")}</option>
                          {schedProjectId && !selectedSchedProject && <option disabled value={schedProjectId}>{tr("空间不可用", "Space unavailable")}</option>}
                          {projects.filter((p) => !p.archived || p.id === selectedSchedProject?.id).map((p) => (
                            <option key={p.id} value={p.id}>{p.archived ? tr("{name}（已归档）", "{name} (Archived)", { name: p.name }) : p.name}</option>
                          ))}
                        </CapsuleSelect>
                      </div>
                    )}

                    {(bundle?.providers ?? []).some(isExternalRuntimeProvider) && (
                      <div className="pp-onboard-field">
                        <div className="pp-space-runtime-header">
                          <label className="pp-onboard-label">
                            {tr("执行引擎与基模", "Runtime & Model")}
                            <span className="pp-onboard-optional">{tr("选填 · 留空跟随关联空间或全局主力", "Optional · Follows linked Space or global default")}</span>
                          </label>
                        </div>
                        <RuntimeSelectionPicker
                          providers={(bundle?.providers ?? []).filter(isExternalRuntimeProvider)}
                          space={selectedSchedProject ?? null}
                          partner={secretaryAgent ?? activeAgents[0] ?? null}
                          variant="field"
                          popoverPlacement="down"
                          scopeLabel={tr("此定时任务", "this schedule")}
                          value={{
                            runtimeProviderId: schedRuntimeProviderId || null,
                            runtimeModel: schedRuntimeModel || null,
                            reasoningEffort: schedReasoningEffort || null,
                          }}
                          onChange={(next) => {
                            setSchedRuntimeProviderId(next.runtimeProviderId ?? "");
                            setSchedRuntimeModel(next.runtimeModel ?? "");
                            setSchedReasoningEffort(next.reasoningEffort ?? "");
                          }}
                          onResetToDefault={() => {
                            setSchedRuntimeProviderId("");
                            setSchedRuntimeModel("");
                            setSchedReasoningEffort("");
                          }}
                          onOpenRuntimeSettings={() => {
                            setModal(null);
                            setSettingsPage("runtimes");
                            setSection("settings");
                          }}
                        />
                      </div>
                    )}

                    {!schedDestinations.length && !schedNotifyBindingId && editingSchedule?.setupRequired?.includes("notification") && (
                      <small className="pp-sched-state">{tr("当前没有可用的推送连接，结果将仅保留在工作台。", "No push connection is available. Results stay in your workspace.")}</small>
                    )}
                    {(schedDestinations.length > 0 || schedNotifyBindingId) && (
                      <div className={schedNotifyBindingId && selectedSchedEndpoint && !connectionMeta(selectedSchedEndpoint.platform)?.defaultPushTarget ? "pp-auto-modal-grid" : undefined}>
                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="sched-connector">{tr("完成后推送", "Notify on completion")}</label>
                          <CapsuleSelect
                            id="sched-connector"
                            className="pp-onboard-select"
                            variant="compact"
                            selectedLabel={schedDestinationLabel}
                            value={selectedSchedDestination?.id ?? schedNotifyBindingId}
                            onChange={(e) => { setSchedNotifyBindingId(e.target.value); setSchedNotifyChatId(""); }}
                          >
                            <option value="">{tr("仅保留在工作台", "Workspace only")}</option>
                            {schedNotifyBindingId && !selectedSchedEndpoint && <option disabled value={schedNotifyBindingId}>{schedDestinationLabel}</option>}
                            {schedDestinations.map(dest => (
                              <option key={dest.id} value={dest.id}>{dest.label}</option>
                            ))}
                          </CapsuleSelect>
                        </div>
                        {schedNotifyBindingId && selectedSchedEndpoint && !connectionMeta(selectedSchedEndpoint.platform)?.defaultPushTarget && (
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="sched-chat-id">
                              {tr("指定群 / 会话 ID", "Target Group / Chat ID")}
                              <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                            </label>
                            <input
                              id="sched-chat-id"
                              type="text"
                              className="pp-onboard-input"
                              value={schedNotifyChatId}
                              placeholder={tr("留空尝试发至已确认的本人私聊", "Leave blank to use your verified DM if available")}
                              onChange={(e) => setSchedNotifyChatId(e.target.value)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    <div className="pp-auto-flat-switch">
                      <div className="pp-auto-flat-switch-copy">
                        <span className="pp-auto-flat-switch-title">{tr("仅结果有变化时提醒", "Notify only when results change")}</span>
                        <span className="pp-auto-flat-switch-sub">{tr("比较最终回复，内容相同就静默。此项不控制 AI 调用。", "Mute identical final replies. This does not skip AI runs.")}</span>
                      </div>
                      <Switch
                        checked={schedOnlyOnChange}
                        aria-label={tr("仅结果有变化时提醒", "Notify only when results change")}
                        onChange={(e) => setSchedOnlyOnChange(e.target.checked)}
                      />
                    </div>

                  </div>
                )}
              </div>
              <SchedulePreview tool={selectedSchedTool?.title} project={selectedSchedProject?.name}
                prompt={previewNextAt && !schedIssues.length && schedText.includes("{{")
                  ? scheduleBrief({ text: schedText, useSavedPrompt: true, variableValues: schedModel.variableValues }, previewNextAt, tr("〔本次小工具结果〕", "[Tool output]"))
                  : undefined}
                when={cadenceLabels[schedTiming.cadence] + " · " + formatNextRunLabel(previewNextAt)}
                agent={schedText.trim() ? selectedSchedAgent?.name || tr("自动指派", "Auto-assign") : undefined}
                gate={schedToolGateMode} onlyChanges={schedOnlyOnChange}
                destination={selectedSchedEndpoint && !connectionMeta(selectedSchedEndpoint.platform)?.defaultPushTarget
                  ? [schedDestinationLabel, schedNotifyChatId.trim() || tr("本人私聊（需已确认）", "Your verified DM")].join(" · ")
                  : schedDestinationLabel} />
            </form>
          </Modal>
        );
      })()}

      {/* Folder Auto-Watcher Modal — 3 primary fields + flat disclosure for advanced options */}
      {modal === "watcher" && (() => {

        const microTools = (bundle?.tools ?? []).filter((t) => t.enabled && t.sourceKind !== "builtin");
        const selectedWatchAgent = (bundle?.agents ?? []).find((a) => a.id === watchAgentId);
        const selectedWatchTool = watchToolId
          ? microTools.find((t) => t.id === watchToolId)
          : undefined;
        const selectedWatchEndpoint = watchNotifyBindingId
          ? (pushEndpoints.find((ep) => ep.id === watchNotifyBindingId)
            ?? (bundle?.connectors ?? []).find((c) => c.binding.id === watchNotifyBindingId)?.endpoint)
          : undefined;

        const normalizedExtKey = normalizeExtensionListKey(watchExtensionsText);
        const hasCustomExt = Boolean(watchExtensionsText.trim() && !isPresetWatcherExtensions(watchExtensionsText));
        const advancedCount = countWatcherAdvancedOptions({
          extensionsText: watchExtensionsText,
          globPattern: watchGlobPattern,
          recursive: watchRecursive,
          notifyConnectorBindingId: watchNotifyBindingId,
          toolId: watchToolId,
        });
        const canSubmitWatcher = Boolean(watchFolderPath.trim() && !submittingWatcher);

        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal"
            title={editingWatcherId ? tr("编辑文件夹触发", "Edit Folder Watcher") : tr("新建文件夹触发", "New Folder Watcher")}
            onCancel={() => {
              setEditingWatcherId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingWatcher}
                  onClick={() => {
                    setEditingWatcherId(null);
                    setModal(null);
                  }}
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitWatcher}
                  onClick={() => { void submitWatcherForm(); }}
                >
                  {submittingWatcher ? tr("保存中…", "Saving…") : editingWatcherId ? tr("保存", "Save") : tr("开启", "Enable")}
                </button>
              </div>
            )}
          >
            <form className="pp-org-modal-form" onSubmit={(e) => { void submitWatcherForm(e); }}>
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="watch-folder">
                  {tr("监听文件夹", "Watched Folder")}
                  <span className="pp-onboard-optional">{tr("仅处理之后新增的文件", "Only processes files added after enabling")}</span>
                </label>
                <div className="pp-project-dir-row">
                  <input
                    id="watch-folder"
                    type="text"
                    required
                    className="pp-onboard-input"
                    value={watchFolderPath}
                    placeholder={tr("选择本地文件夹", "Choose a local folder")}
                    onChange={(e) => setWatchFolderPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pp-org-ghost-btn pp-project-dir-btn"
                    disabled={pickingWatchDir || submittingWatcher}
                    onClick={() => { void pickWatcherDirectory(); }}
                  >
                    {pickingWatchDir ? tr("选择中…", "Choosing…") : tr("选择目录", "Browse")}
                  </button>
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label">{tr("文件类型", "File Types")}</label>
                <div className="pp-ext-preset-row">
                  {WATCHER_EXTENSION_PRESETS.map((preset) => {
                    const presetLabel = preset.value === ""
                      ? tr("全部文件", "All Files")
                      : preset.value === ".pdf, .docx, .md, .txt"
                        ? tr("PDF 文档", "Documents")
                        : preset.value === ".png, .jpg, .jpeg, .webp"
                          ? tr("图片", "Images")
                          : preset.value === ".csv, .xlsx, .xls"
                            ? tr("表格", "Spreadsheets")
                            : preset.label;
                    return (
                      <button
                        key={preset.value || "all"}
                        type="button"
                        className="pp-vibe-idea-chip"
                        data-active={normalizedExtKey === normalizeExtensionListKey(preset.value) || undefined}
                        onClick={() => setWatchExtensionsText(preset.value)}
                      >
                        {presetLabel}
                      </button>
                    );
                  })}
                  {hasCustomExt && (
                    <button
                      type="button"
                      className="pp-vibe-idea-chip"
                      data-active="true"
                      onClick={() => setWatchShowMore(true)}
                    >
                      {tr("自定义", "Custom")}
                    </button>
                  )}
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="watch-prompt">
                  {tr("有新文件时做什么", "Action on new files")}
                  {selectedWatchTool && (
                    <span className="pp-auto-linked-chip">
                      {tr("小工具：{title}", "Micro-Tool: {title}", { title: selectedWatchTool.title })}
                    </span>
                  )}
                </label>
                <textarea
                  id="watch-prompt"
                  className="pp-onboard-textarea"
                  rows={3}
                  value={watchPrompt}
                  placeholder={watchToolId
                    ? tr("选填：补充需要伙伴进一步分析的要求", "Optional: add extra instructions for your Partner to analyze")
                    : tr("例如：提取发票金额、开票日期与抬头并整理成清单", "e.g. Extract invoice amount, date, and vendor into a summary list")}
                  onChange={(e) => setWatchPrompt(e.target.value)}
                />
              </div>

              {selectedWatchTool && watchPrompt.trim() && <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="watch-gate">{tr("何时请伙伴分析","When to ask the partner")}</label>
                <select id="watch-gate" className="pp-onboard-input" value={watchToolGateMode}
                  onChange={e=>setWatchToolGateMode(e.target.value as AutomationToolGateMode)}>
                  <option value="always">{tr("每次都分析","Every check")}</option>
                  <option value="on_non_empty">{tr("有有效结果时分析","Only on matches")}</option>
                  <option value="on_change">{tr("同一文件的有效结果变化时分析","Only on changes to the same file")}</option>
                </select>
              </div>}

              <div className="pp-project-advanced-wrap">
                <button
                  type="button"
                  className="pp-project-advanced-toggle"
                  aria-expanded={watchShowMore}
                  onClick={() => setWatchShowMore((v) => !v)}
                >
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ transform: watchShowMore ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                    aria-hidden="true"
                  >
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>{tr("更多设置", "More Settings")}</span>
                  {!watchShowMore && advancedCount > 0 && (
                    <span className="pp-auto-advanced-badge">{tr("已设 {count} 项", "{count} configured", { count: advancedCount })}</span>
                  )}
                </button>

                {watchShowMore && (
                  <div className="pp-project-advanced-body">
                    <div className="pp-auto-modal-grid">
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-title">
                          {tr("规则名称", "Rule Name")}
                          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                        </label>
                        <input
                          id="watch-title"
                          type="text"
                          className="pp-onboard-input"
                          value={watchTitle}
                          placeholder={tr("留空按文件夹自动命名", "Leave blank to name after folder")}
                          onChange={(e) => setWatchTitle(e.target.value)}
                        />
                      </div>
                    </div>

                    {(activeProjects.length > 0 || selectedWatchProject) && (
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-project">
                          {tr("关联空间", "Linked Space")}
                          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                        </label>
                        <CapsuleSelect
                          id="watch-project"
                          className="pp-onboard-select"
                          variant="compact"
                          selectedLabel={selectedWatchProject ? selectedWatchProject.name : tr("不关联空间", "None")}
                          value={selectedWatchProject ? watchProjectId : ""}
                          onChange={(e) => setWatchProjectId(e.target.value)}
                        >
                          <option value="">{tr("不关联空间", "None")}</option>
                          {projects.filter((p) => !p.archived || p.id === selectedWatchProject?.id).map((p) => (
                            <option key={p.id} value={p.id}>{p.archived ? tr("{name}（已归档）", "{name} (Archived)", { name: p.name }) : p.name}</option>
                          ))}
                        </CapsuleSelect>
                      </div>
                    )}

                    {(bundle?.providers ?? []).some(isExternalRuntimeProvider) && (
                      <div className="pp-onboard-field">
                        <div className="pp-space-runtime-header">
                          <label className="pp-onboard-label">
                            {tr("执行引擎与基模", "Runtime & Model")}
                            <span className="pp-onboard-optional">{tr("选填 · 留空跟随关联空间或全局主力", "Optional · Follows linked Space or global default")}</span>
                          </label>
                        </div>
                        <RuntimeSelectionPicker
                          providers={(bundle?.providers ?? []).filter(isExternalRuntimeProvider)}
                          space={selectedWatchProject ?? null}
                          partner={secretaryAgent ?? activeAgents[0] ?? null}
                          variant="field"
                          popoverPlacement="down"
                          scopeLabel={tr("此监听规则", "this watcher")}
                          value={{
                            runtimeProviderId: watchRuntimeProviderId || null,
                            runtimeModel: watchRuntimeModel || null,
                            reasoningEffort: watchReasoningEffort || null,
                          }}
                          onChange={(next) => {
                            setWatchRuntimeProviderId(next.runtimeProviderId ?? "");
                            setWatchRuntimeModel(next.runtimeModel ?? "");
                            setWatchReasoningEffort(next.reasoningEffort ?? "");
                          }}
                          onResetToDefault={() => {
                            setWatchRuntimeProviderId("");
                            setWatchRuntimeModel("");
                            setWatchReasoningEffort("");
                          }}
                          onOpenRuntimeSettings={() => {
                            setModal(null);
                            setSettingsPage("runtimes");
                            setSection("settings");
                          }}
                        />
                      </div>
                    )}

                    <div className="pp-auto-modal-grid">
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-exts">
                          {tr("自定义文件后缀", "Custom Extensions")}
                          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                        </label>
                        <input
                          id="watch-exts"
                          type="text"
                          className="pp-onboard-input"
                          value={watchExtensionsText}
                          placeholder={tr("例如 .pdf, .csv, .png", "e.g. .pdf, .csv, .png")}
                          onChange={(e) => setWatchExtensionsText(e.target.value)}
                        />
                      </div>
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-glob">
                          {tr("文件名匹配", "Filename Pattern")}
                          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                        </label>
                        <input
                          id="watch-glob"
                          type="text"
                          className="pp-onboard-input"
                          value={watchGlobPattern}
                          placeholder={tr("例如 invoice-*.pdf", "e.g. invoice-*.pdf")}
                          onChange={(e) => setWatchGlobPattern(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="pp-auto-flat-switch">
                      <div className="pp-auto-flat-switch-copy">
                        <span className="pp-auto-flat-switch-title">{tr("包含子文件夹", "Include Subfolders")}</span>
                        <span className="pp-auto-flat-switch-sub">{tr("同时监听下一级子目录中的新文件", "Also watch new files in nested subdirectories")}</span>
                      </div>
                      <Switch
                        checked={watchRecursive}
                        aria-label={tr("包含子文件夹", "Include Subfolders")}
                        onChange={(e) => setWatchRecursive(e.target.checked)}
                      />
                    </div>

                    {pushEndpoints.length > 0 && (
                      <div className={watchNotifyBindingId && selectedWatchEndpoint && !connectionMeta(selectedWatchEndpoint.platform)?.defaultPushTarget ? "pp-auto-modal-grid" : undefined}>
                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="watch-connector">{tr("完成后推送", "Notify on completion")}</label>
                          <CapsuleSelect
                            id="watch-connector"
                            className="pp-onboard-select"
                            variant="compact"
                            selectedLabel={selectedWatchEndpoint ? `${platformShort(selectedWatchEndpoint.platform)} · ${selectedWatchEndpoint.label}` : tr("仅保留在工作台", "Workspace only")}
                            value={selectedWatchEndpoint?.id ?? watchNotifyBindingId}
                            onChange={(e) => { setWatchNotifyBindingId(e.target.value); setWatchNotifyChatId(""); }}
                          >
                            <option value="">{tr("仅保留在工作台", "Workspace only")}</option>
                            {pushEndpoints.map((ep) => (
                              <option key={ep.id} value={ep.id}>
                                {platformShort(ep.platform)} · {ep.label}
                              </option>
                            ))}
                          </CapsuleSelect>
                        </div>
                        {watchNotifyBindingId && selectedWatchEndpoint && !connectionMeta(selectedWatchEndpoint.platform)?.defaultPushTarget && (
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="watch-chat-id">
                              {tr("指定群 / 会话 ID", "Target Group / Chat ID")}
                              <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
                            </label>
                            <input
                              id="watch-chat-id"
                              type="text"
                              className="pp-onboard-input"
                              value={watchNotifyChatId}
                              placeholder={tr("留空发给最近会话", "Leave blank to send to most recent chat")}
                              onChange={(e) => setWatchNotifyChatId(e.target.value)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {selectedWatchTool && (
                      <div className="pp-auto-readonly-link">
                        <span className="pp-auto-readonly-link-copy">
                          {tr("已挂接小工具：{title}", "Linked Micro-Tool: {title}", { title: selectedWatchTool.title })}
                        </span>
                        <button
                          type="button"
                          className="pp-text-link"
                          onClick={() => {
                            setWatchToolId("");
                            setWatchToolGateMode("always");
                          }}
                        >
                          {tr("解除", "Unlink")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </form>
          </Modal>
        );
      })()}

      {watcherDialog}

      {linkScope && (
        <BrowserLinkMenu
          key={linkScope.kind === "matter" ? "task:" + linkScope.taskId : "channel:" + linkScope.channelId}
          resolvePage={resolveLinkPage}
          onOpenLink={(url, once) => openExternalLinkImplRef.current(url, once)}
          onError={setError}
        />
      )}
      {commandPaletteOpen && (
        <CommandPaletteModal
          open
          onClose={() => setCommandPaletteOpen(false)}
          organizations={organizations}
          activeOrgId={activeOrg?.id}
          agents={bundle?.agents ?? []}
          projects={projects}
          matters={matters}
          documents={channelDocs}
          playbooks={agentPlaybooks}
          schedules={bundle?.schedules ?? []}
          tools={bundle?.tools ?? []}
          petOpen={desktopPetVisible}
          cloudSignedIn={isCloudSignedIn}
          cloudSessionExpired={isCloudSessionExpired}
          onOpenCloudSignIn={isTauri() && cloudStatus && !cloudStatus.signedIn ? () => openRemoteAccessSignIn() : undefined}
          sidebarLayoutMode={sidebarLayoutMode}
          resolvedSidebarLayoutMode={resolvedSidebarLayoutMode}
          onSetSidebarLayoutMode={!isMobileWeb && !winNav.compact ? setSidebarLayoutMode : undefined}
          onToggleSidebarLayoutMode={!isMobileWeb && !winNav.compact ? toggleSidebarLayoutMode : undefined}
          onOpenBrowser={() => openEmbeddedBrowser()}
          onOpenCheatsheet={() => setGuideModalTab("shortcuts")}
          onOpenQuickStart={() => {
            updateQuickStartState((prev) => reopenQuickStartGuide(prev));
            updateWorkspaceExploreState((prev) => reopenWorkspaceExploreStrip(prev));
            setGuideInitialStep("flash_launcher");
            setGuideModalTab("concepts");
          }}
          onSelectOrg={(orgId) => { void handleSelectOrg(orgId); }}
          onOpenTeams={openTeams}
          onSelectAgent={(agentId) => {
            const target = agentsById.get(agentId);
            if (!target) return;
            setSection("tasks");
            openNewTaskModal(target.id);
          }}
          onSelectProject={(projectId, opts) => openProjectNav(projectId, opts)}
          onSelectMatter={(taskId) => openMatterXray(taskId)}
          onSelectDocument={(doc) => {
            setSection("chat");
            setPartnerConfigMode(null);
            setActiveDocId(doc.id);
            setActiveSidebarArtifact(null);
            setWorkspaceSidebarTab("files");
            setSidebarDocOpenSeq((n) => n + 1);
            setDocSidebarVisible(true);
          }}
          onRunPlaybook={(playbook) => triggerPlaybook(playbook)}
          onSelectSchedule={(schedule) => {
            openAutomationsNav({
              ruleKey: formatAutomationRuleKey("schedule", schedule.id),
              viewMode: "tasks",
            });
          }}
          onRunTool={(tool) => {
            if (section === "tools") {
              setToolsLaunchRequest({ toolId: tool.id, nonce: Date.now() });
            } else {
              setActiveMicroToolId(tool.id);
            }
          }}
          onSelectMessage={(hit) => {
            setSection("chat");
            setPartnerConfigMode(null);
            setXrayMatterId(null);
            const targetAgent = hit.agentId ? agentsById.get(hit.agentId) : undefined;
            if (hit.channelId) {
              setChannelId(hit.channelId);
            } else if (targetAgent) {
              void ensureDirectChannel(targetAgent);
            }
            if (hit.messageId) {
              window.setTimeout(() => {
                const target = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(hit.messageId)}"]`);
                if (target) {
                  chatScroll.unpin();
                  target.scrollIntoView({ behavior: "smooth", block: "center" });
                }
              }, 220);
            }
          }}
          onSelectMemory={(hit) => {
            const isGlobal = hit.scope === "global" || !hit.scope.startsWith("agent:");
            const scopedAgentId = hit.scope.startsWith("agent:") ? hit.scope.slice(6) : undefined;
            const targetAgent = (scopedAgentId ? agentsById.get(scopedAgentId) : undefined) ?? chiefAgent ?? activeAgents[0];
            if (!targetAgent) return;
            openPartnerConfig(targetAgent.id, {
              initialSection: "memory",
              focusTarget: "memory",
              initialMemoryFilter: isGlobal ? "global" : "partner",
            });
          }}
          onNewTask={() => openNewTaskModal()}
          onNewProject={() => setProjectModal({ mode: "create" })}
          onNewPartner={() => openCreatePartner()}
          onNewSchedule={() => openNewScheduleModal()}
          onNewPlaybook={() => openSavePlaybookEditor("", "", primaryAgent?.id, "chat")}
          onNewMicroTool={() => openNewMicroToolTask()}
          onNavigate={(nextSection, nextSettingsPage) => {
            setPartnerConfigMode(null);
            if (nextSection === "inbox") {
              setXrayMatterId(null);
              setSelectedTaskId(null);
              setTasksRailRevealSeq((n) => n + 1);
              setSection("tasks");
              return;
            }
            if (nextSection === "tasks") {
              openTasksNav();
              return;
            }
            if (nextSection === "automations") {
              openAutomationsNav();
              return;
            }
            if (nextSection === "chat") {
              if (allExternalChannels.length > 0) {
                openExternalMessagesNav();
              } else if (chiefAgent && !hideSidebar) {
                setChiefPopoverOpen(true);
              } else {
                openTasksNav();
              }
              return;
            }
            if (nextSection === "settings") {
              setSettingsPage(nextSettingsPage ?? "general");
            }
            setSection(nextSection);
          }}
          onTogglePet={() => { void handleToggleDesktopPet(); }}
        />
      )}

      {toolPreview && toolPreview.orgId === activeOrgId && (
        <Modal open title={tr("试用小工具", "Try micro-tool")} onCancel={() => setToolPreview(undefined)}>
          <ProactiveTool orgId={toolPreview.orgId} suggestion={{
            kind: "tool", key: toolPreview.id, title: toolPreview.title, brief: toolPreview.brief,
            reason: "", evidence: [toolPreview.id],
          }} onClose={() => setToolPreview(undefined)}
            onOpen={id => { setToolPreview(undefined); setActiveMicroToolId(id); }}
            onSaved={id => {
              setToolPreview(undefined);
              void loadBundle().then(() => { if (id) setActiveMicroToolId(id); });
            }} />
        </Modal>
      )}

      {activeMicroToolId && (
        <MicroToolRunnerModal
          tool={(bundle?.tools ?? []).find((t) => t.id === activeMicroToolId) ?? null}
          onClose={() => setActiveMicroToolId(null)}
          onChanged={() => { void loadBundle(); }}
          onOpenTool={(nextToolId, initialInput) => {
            void openPinnedToolWindow({ toolId: nextToolId, initialInput });
          }}
          onOpenLink={openExternalLink}
        />
      )}

      <PlaybookEditorModal
        orgId={activeOrgId ?? undefined}
        onRevisionSaved={detail => {
          setPlaybookEditorDraft(prev => prev?.id === detail.id ? { ...prev, promptTemplate: detail.body } : prev);
          void loadBundle();
        }}
        open={Boolean(playbookEditorDraft)}
        initial={playbookEditorDraft}
        agents={bundle?.agents ?? []}
        projects={projects}
        onClose={() => setPlaybookEditorDraft(null)}
        onSaved={(saved) => {
          void loadBundle();
          const proj = saved.projectId ? projects.find((p) => p.id === saved.projectId) : undefined;
          showDotWhisper(
            proj
              ? tr("已保存「{name}」的快捷指令", "Project Quick Action saved to \"{name} · Quick Actions\"", { name: proj.name })
              : tr("快捷指令已保存，在对话 / 与闪派中均可调用", "Quick Action saved — available in chat (/) and Quick Dispatch"),
          );
        }}
        onDeleted={() => { void loadBundle(); }}
      />

      {pendingPlaybookRun && (
        <PlaybookRunParamsModal
          playbook={pendingPlaybookRun.playbook}
          trailingBody={pendingPlaybookRun.trailingBody}
          destination={pendingPlaybookRun.destination}
          onCancel={() => setPendingPlaybookRun(null)}
          onRun={(renderedText, mode, pb) => {
            setPendingPlaybookRun(null);
            void runRenderedPlaybook(renderedText, mode, pb, pendingPlaybookRun.destination?.orgId);
          }}
        />
      )}

      <QuickStartGuideModal
        open={guideModalTab !== null}
        activeTab={guideModalTab ?? "concepts"}
        onTabChange={setGuideModalTab}
        initialStep={guideInitialStep}
        state={quickStartState}
        completedExploreIds={exploreProgress.completedIds}
        onClose={() => setGuideModalTab(null)}
        onOpenShortcutSettings={() => {
          setSettingsPage("shortcuts");
          setSection("settings");
        }}
        onOpenContextSettings={() => {
          setSettingsPage("context");
          setSection("settings");
        }}
        onStartTour={startWorkspaceTour}
        onExploreAction={handleExploreAction}
      />

      <WorkspaceSpotlightTour
        open={spotlightTourOpen && !hideSidebar}
        launcherCombo={liveLauncherCombo}
        onClose={() => setSpotlightTourOpen(false)}
        onComplete={() => updateWorkspaceExploreState((prev) => markWorkspaceTourCompleted(prev))}
      />

      {editingOrg && (
        <OrgEditModal
          open
          organization={organizations.find((o) => o.id === editingOrg.id) ?? editingOrg}
          onClose={() => setEditingOrg(null)}
          onSave={handleSaveOrgEdit}
          onDelete={handleDeleteOrg}
          onOpenWorkspaceDir={isTauri() ? (path) => {
            void invoke("agent_open_org_dir", { path }).catch((failure) => setError(errorText(failure)));
          } : undefined}
        />
      )}

      {remoteDevice && cloudStatus?.user && (
        <RemoteWorkbench
          key={JSON.stringify([cloudStatus.serverUrl, cloudStatus.user.id, remoteDevice.deviceId, remoteAccess?.taskId ?? ""])}
          status={cloudStatus}
          device={remoteDevice}
          initialTaskId={remoteAccess?.taskId}
          onSelect={openRemoteDevice}
          onClose={() => {
            setDesktopDeviceScope("local");
            setRemoteAccess(null);
          }}
          onCloseAll={() => {
            setDesktopDeviceScope("all");
            setRemoteAccess(null);
          }}
        />
      )}
      {teamHub !== null && teamAccount && (
        <TeamHub
          key={teamAccount}
          onClose={() => setTeamHub(null)}
          onJoined={onTeamJoined}
          teams={directory.teams} loading={directory.loading} error={directory.error}
          personalSharing={cloudStatus?.supportsPersonalSharing}
          canShare={!cloudInactive}
          current={teamHub.id} onSelect={id => setTeamHub({ id })} onRefresh={directory.refresh}
          onJoin={() => setJoinSpaceModal({ open: true })}
          onCreated={(team) => { directory.add(team); setTeamHub({ id: team.id }); }}
          onInspect={isTauri() ? setMarketplaceInspectTarget : undefined}
          renderManagement={isTauri() ? teamResourceManager(inventory, manageResource, cloudStatus?.serverUrl) : undefined}
          onShare={isTauri() ? team => openTemplateShareModal({ defaultVisibility: "space", teamId: team.id }) : undefined}
        />
      )}

      <JoinSpaceModal
        open={joinSpaceModal.open}
        initialCode={joinSpaceModal.initialCode}
        cloudSignedIn={Boolean(cloudStatus?.signedIn)}
        onClose={() => setJoinSpaceModal({ open: false })}
        onOpenCloudSignIn={(onSuccess) => setAccountAuthModal({ open: true, nativeDialog: true, onSuccess })}
        onJoined={onTeamJoined}
      />

      {projectModal && (
        <ProjectEditorModal
          open
          project={projectModal.mode === "edit" ? projectModal.project : null}
          agents={bundle?.agents ?? []}
          allProjects={projects}
          externalChannels={bundle?.externalChannelLinks ?? []}
          providers={bundle?.providers ?? []}
          existingProjectColors={(bundle?.projects ?? []).filter((p) => !p.archived).map((p) => p.color)}
          onOpenRuntimeSettings={() => {
            setProjectModal(null);
            setSettingsPage("runtimes");
            setSection("settings");
          }}
          onClose={() => setProjectModal(null)}
          onSave={handleSaveProject}
          onOpenWiki={(proj) => openProjectNav(proj.id, { openWiki: true, wikiPath: "AGENTS.md" })}
          onBootstrapProject={handleBootstrapProject}
          onToggleArchived={handleToggleProjectArchived}
          onDelete={handleDeleteProject}
        />
      )}

      {pendingExternalSend && (
        <Modal
          open
          className="agent-form-modal pp-ext-send-modal"
          title={tr("发送到{platform}", "Send to {platform}", { platform: pendingExternalSend.platformLabel })}
          description={tr("将以机器人「{bot}」的身份发送到「{chat}」（不会显示为你个人账号发言）。", "Will be sent as bot \"{bot}\" to \"{chat}\" (will not appear as your personal account).", {
            bot: pendingExternalSend.botLabel,
            chat: pendingExternalSend.chatTitle,
          })}
          onCancel={() => {
            if (!sendingExternalMessage) {
              setPendingExternalSend(null);
              setExternalSendError("");
            }
          }}
          actions={(
            <>
              <Button
                variant="text"
                disabled={sendingExternalMessage}
                onClick={() => {
                  setPendingExternalSend(null);
                  setExternalSendError("");
                }}
              >
                {tr("取消", "Cancel")}
              </Button>
              <Button
                variant="filled"
                className="agent-modal-primary"
                disabled={sendingExternalMessage || !pendingExternalSend.text.trim()}
                onClick={() => { void handleConfirmExternalSend(); }}
              >
                {sendingExternalMessage ? tr("发送中…", "Sending…") : tr("确认发送到{platform}", "Confirm send to {platform}", { platform: pendingExternalSend.platformLabel })}
              </Button>
            </>
          )}
        >
          <div className="agent-modal-form">
            <div className="agent-modal-field">
              <label htmlFor="pp-ext-send-text">{tr("发送内容（可在发送前微调）", "Message content (editable before sending)")}</label>
              <textarea
                id="pp-ext-send-text"
                className="keyline-input agent-modal-textarea pp-ext-send-textarea"
                rows={7}
                autoFocus
                disabled={sendingExternalMessage}
                value={pendingExternalSend.text}
                onChange={(e) => {
                  const next = e.target.value;
                  setPendingExternalSend((prev) => (prev ? { ...prev, text: next } : prev));
                }}
              />
            </div>
            {externalSendError && (
              <div className="pp-cwd-error" role="alert">{externalSendError}</div>
            )}
          </div>
        </Modal>
      )}

      <RuntimeInstallModal
        onRequestLogin={(entry) => {
          setPendingRuntimeLoginRequest({ preset: entry.preset, nonce: Date.now() });
          setSettingsPage("runtimes");
          setSection("settings");
        }}
        onRequestConnectorConnect={(platform) => {
          setPendingConnectorConnectRequest({ platform, nonce: Date.now() });
          setSettingsPage("connections");
          setSection("settings");
        }}
      />

      <AccountAuthModal
        open={accountAuthModal.open}
        oauthVerification={accountAuthModal.oauthVerification}
        contextHint={accountAuthModal.contextHint}
        nativeDialog={accountAuthModal.nativeDialog}
        onClose={() => setAccountAuthModal({ open: false })}
        onSuccess={(nextStatus) => {
          setCloudStatus(nextStatus);
          accountAuthModal.onSuccess?.(nextStatus);
        }}
      />

      {waitModalRequest && (
        <WaitMatterModal
          open
          matter={waitModalRequest.matter}
          allMatters={matters}
          initialReason={waitModalRequest.initialReason}
          busy={waitModalBusy}
          onCancel={() => {
            if (!waitModalBusy) setWaitModalRequest(null);
          }}
          onConfirm={async (waitingMeta) => {
            if (!waitModalRequest || waitModalBusy) return;
            setWaitModalBusy(true);
            try {
              await handleSetMatterDisposition(waitModalRequest.matter.task.id, "waiting", waitingMeta);
              setWaitModalRequest(null);
            } finally {
              setWaitModalBusy(false);
            }
          }}
        />
      )}

      <AbnormalExitRecoveryModal
        open={abnormalExitRecoveryOpen}
        record={pendingAbnormalExitRecovery}
        showOrgBadge={organizations.length > 1}
        busy={abnormalExitRecoveryBusy}
        failures={abnormalExitRecoveryFailures}
        onResume={handleResumeAbnormalExitRecovery}
        onDismiss={handleDismissAbnormalExitRecovery}
        onInspectItem={handleInspectAbnormalExitItem}
      />

      {scheduleChoice && (
        <Modal open className="pp-org-modal" title={tr("选择要配置的定时规则", "Choose a schedule")}
          onCancel={() => setScheduleChoice(null)}>
          <div className="pp-org-modal-form">
            {scheduleChoice.rules.map(rule => (
              <button type="button" className="pp-org-ghost-btn" key={rule.id} onClick={() => {
                setScheduleChoice(null);
                prepareToolSchedule(scheduleChoice.target, rule.id);
              }}>{rule.title} · {formatNextRunLabel(rule.startsAt)}</button>
            ))}
          </div>
        </Modal>
      )}
      {pendingToolMerge && (
        <ConfirmModal
          open
          title={pendingToolMerge.taskId ? tr("原任务已有草稿","This task already has a draft") : tr("新任务已有草稿", "A new task draft already exists")}
          confirmLabel={tr("合并到草稿", "Add to draft")}
          onCancel={() => setPendingToolMerge(null)}
          onConfirm={() => {
            setPendingTarget({ target: pendingToolMerge, merge: true });
            setPendingToolMerge(null);
          }}
        >
          <div className="pp-confirm-modal-body">
            <p>{pendingToolMerge.historySource ? tr("保留原来的文字和附件，追加本次选中的内容。请在发送前核对。","Keep the original draft and append the selected content. Review before sending.") : tr("将保留原来的文字和附件，追加工具结果，并沿用本次选择的空间。请在派发前核对全部内容。", "Keep existing text and attachments, append this result and use the Space selected in the tool. Review everything before dispatch.")}</p>
          </div>
        </ConfirmModal>
      )}

      {pendingDeleteMatter && (
        <ConfirmModal
          open
          destructive
          title={tr("删除任务", "Delete Task")}
          busy={deletingMatter}
          confirmLabel={deletingMatter ? tr("删除中…", "Deleting…") : tr("确认删除", "Delete")}
          onCancel={() => { if (!deletingMatter) setPendingDeleteMatter(null); }}
          onConfirm={() => { void handleConfirmDeleteMatter(); }}
        >
          <div className="pp-confirm-modal-body">
            <p className="pp-confirm-modal-title">
              {tr("确定要删除任务「{title}」吗？", "Delete task \"{title}\"?", { title: pendingDeleteMatter.task.title })}
            </p>
            <p className="pp-confirm-modal-desc">
              {isActiveMatterPhase(pendingDeleteMatter.matterPhase)
                ? tr("该任务正在进行中，删除将自动停止运行，并一并移除关联子任务、审批记录与任务内文档。此操作不可恢复。", "This task is currently in progress. Deleting it will stop execution and remove all related subtasks, approval records, and in-task documents. This action cannot be undone.")
                : tr("关联的子任务、审批记录与任务内文档将一并移除，不会删除你本机外部目录中的文件。此操作不可恢复。", "Related subtasks, approval records, and in-task documents will be removed. Local files outside Keyline will not be affected. This action cannot be undone.")}
            </p>
          </div>
        </ConfirmModal>
      )}
      <TemplateShareModal
        canShareWithTeams={!cloudInactive}
        open={marketplaceShareOpen}
        teams={directory.teams}
        onTeamCreated={directory.add}
        agents={activeAgents}
        playbooks={bundle?.quickActions ?? []}
        tools={bundle?.tools ?? []}
        skills={marketplaceSkills}
        schedules={bundle?.schedules ?? []}
        signalFlows={bundle?.signalFlows ?? []}
        plugins={marketplacePlugins}
        cloudSignedIn={Boolean(cloudStatus?.signedIn)}
        initialSelection={marketplaceShareInitial}
        onClose={() => {
          setMarketplaceShareOpen(false);
          setMarketplaceShareInitial(null);
        }}
        onPublished={(tpl) => {
          if (tpl.visibility === "space") sharingChanged();
          setMarketplaceRefreshSeq((n) => n + 1);
          void loadBundle();
          showDotWhisper(
            tpl.visibility === "space"
              ? tr("已分享给所选团队", "Shared with the selected team")
              : tr("模板已发布并生成分享链接", "Template published and share link created"),
          );
        }}
        onOpenCloudSignIn={() => setAccountAuthModal({ open: true, nativeDialog: true })}
      />
      <ShareViewModal
        open={Boolean(shareViewTarget)}
        target={shareViewTarget}
        teams={directory.teams}
        cloudSignedIn={Boolean(cloudStatus?.signedIn)}
        onTeamCreated={directory.add}
        onOpenCloudSignIn={() => setAccountAuthModal({ open: true, nativeDialog: true })}
        onClose={() => setShareViewTarget(null)}
        onPublished={(res) => {
          sharingChanged();
          showDotWhisper(
            res.share.publicEnabled
              ? tr("已生成公开只读分享链接", "Public read-only share link created")
              : tr("已分享给所选团队", "Shared with selected teams"),
          );
        }}
      />
      <TemplateRemixModal
        target={marketplaceInspectTarget}
        onContinue={continueInstallation}
        onReturnToDraft={returnToInstallDraft}
        installedTools={bundle?.tools}
        installedPartners={bundle?.agents}
        providers={bundle?.providers ?? []}
        activeOrgId={activeOrgId}
        cloudSignedIn={Boolean(cloudStatus?.signedIn)}
        onClose={() => setMarketplaceInspectTarget(null)}
        onOpenRelatedSlug={marketplaceInspectTarget?.continuation ? undefined : (slug) => setMarketplaceInspectTarget({ slug })}
        onInstalled={() => {
          setMarketplaceRefreshSeq((n) => n + 1);
          void loadBundle();
        }}
        onManage={manageResource} onStart={launchPack}
        onConfigureConnections={() => {
          setTeamHub(null);
          openCapabilitySettings("connections");
        }}
      />
      {!hideSidebar && !showFirstAgentOnboarding && chiefAgent && (
        <ChiefCommandPopover
          open={chiefPopoverOpen}
          anchorRef={chiefCrownAnchorRef}
          chief={chiefAgent}
          specialists={specialistAgents}
          providersById={providersById}
          externalChannelsByAgentId={externalChannelsByAgentId}
          liveRuns={effectiveLiveRuns}
          activeAsyncCommands={effectiveActiveAsyncCommands}
          activeAsyncSubagents={effectiveActiveAsyncSubagents}
          activeRunCountByAgent={effectiveActiveRunCounts.byAgent}
          pendingApprovalsByChannel={pendingChatApprovalsByChannel}
          legacyChatCount={effectiveLegacyChatCount}
          legacyDismissed={legacyNoticeDismissed}
          onDismissLegacy={() => setLegacyNoticeDismissed(true)}
          onClose={() => setChiefPopoverOpen(false)}
          onOpenChiefMemory={() => {
            openPartnerConfig(chiefAgent.id, {
              initialSection: "memory",
              focusTarget: "memory",
              initialMemoryFilter: "global",
            });
          }}
          onConfigurePartner={(ag, initialSection) => {
            openPartnerConfig(ag.id, { initialSection: initialSection ?? "general" });
          }}
          onDispatchTask={(ag) => {
            setSection("tasks");
            openNewTaskModal(ag.id);
          }}
          onCreatePartner={openCreatePartner}
          onDiscoverMarketplace={() => openMarketplace("partner")}
          onMigrateLegacyChats={!workstationOffline ? handleMigrateLegacyChats : undefined}
        />
      )}
      {taskProjectDrag.dragState && typeof document !== "undefined" && (() => {
        const { title, currentProjectId, clientX, clientY, hoverProjectId } = taskProjectDrag.dragState;
        const hoverProject = hoverProjectId ? activeProjects.find((p) => p.id === hoverProjectId) : undefined;
        const isAlreadyInProject = Boolean(hoverProject && isSameTaskProject(currentProjectId, hoverProject.id));
        return createPortal(
          <div
            ref={taskProjectDrag.ghostRef}
            className="pp-task-drag-ghost"
            data-has-target={Boolean(hoverProject && !isAlreadyInProject) || undefined}
            style={{
              transform: `translate3d(${Math.round(clientX + 14)}px, ${Math.round(clientY + 12)}px, 0)`,
            }}
            aria-hidden="true"
          >
            <span className="pp-task-drag-ghost-title">{title}</span>
            {hoverProject && (
              <span
                className="pp-task-drag-ghost-target"
                data-same={isAlreadyInProject || undefined}
              >
                <span
                  className="pp-project-dot-xs"
                  style={{ background: hoverProject.color }}
                />
                <span>
                  {isAlreadyInProject
                    ? tr("已在 {name}", "Already in {name}", { name: hoverProject.name })
                    : tr("移入 {name}", "Move to {name}", { name: hoverProject.name })}
                </span>
              </span>
            )}
          </div>,
          document.body,
        );
      })()}
    </div>
    </KeylineMarkdownWorkspaceProvider>
    </ProactiveActions.Provider>
  );
}
