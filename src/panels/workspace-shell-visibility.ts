import type { DeskSection } from "./workspace-window-helpers";

export interface WorkspaceShellVisibilityInput {
  hasBundle: boolean;
  hasError: boolean;
  section: DeskSection;
  showOrgOnboarding: boolean;
  showFirstAgentOnboarding: boolean;
  needsFirstOrg: boolean;
  needsFirstAgent: boolean;
}

export interface WorkspaceShellVisibility {
  isWorkspaceLoading: boolean;
  isOnboardingCard: boolean;
  hideSidebar: boolean;
}

/**
 * Keeps the primary navigation rail hidden while the initial workspace bundle
 * is still loading so the full-window WorkspaceLoading handoff never flashes a
 * half-disabled sidebar before real workspace state arrives.
 */
export function resolveWorkspaceShellVisibility({
  hasBundle,
  hasError,
  section,
  showOrgOnboarding,
  showFirstAgentOnboarding,
  needsFirstOrg,
  needsFirstAgent,
}: WorkspaceShellVisibilityInput): WorkspaceShellVisibility {
  const isWorkspaceLoading = !hasBundle && !hasError && section !== "settings";
  const isOnboardingCard = showOrgOnboarding || showFirstAgentOnboarding;
  const hideSidebar = isWorkspaceLoading
    || isOnboardingCard
    || ((needsFirstOrg || needsFirstAgent) && section === "settings");
  return {
    isWorkspaceLoading,
    isOnboardingCard,
    hideSidebar,
  };
}
