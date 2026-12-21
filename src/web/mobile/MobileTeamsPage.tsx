import { useState } from "react";
import type { CloudSpaceSummary } from "../../../packages/agent/space-client.ts";
import "../../../packages/ui/modal.css";
import { JoinSpaceModal, type JoinedTeam } from "../../panels/SpaceCollaborationModal.tsx";
import { TeamHub } from "../../panels/TeamHub.tsx";
import type { useTeamDirectory } from "../../panels/use-team-directory.ts";
import { useI18n } from "../../shared/i18n.ts";
import { BackChevronIcon, MobileNavBar } from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export default function MobileTeamsPage({
  store, directory, teamId, personalSharing, inviteCode, onDismissInvite, backLabel, onBack, onSelect,
}: {
  store: MobileWorkspaceStore;
  directory: ReturnType<typeof useTeamDirectory>;
  teamId?: string;
  personalSharing: boolean;
  inviteCode: string;
  onDismissInvite: () => void;
  backLabel: string;
  onBack: () => void;
  onSelect: (teamId: string) => void;
}) {
  const { tr } = useI18n();
  const [joining, setJoining] = useState(false);
  const openTeam = (space: CloudSpaceSummary) => {
    directory.add(space);
    onSelect(space.id);
  };

  const onTeamJoined = ({ space, alreadyMember }: JoinedTeam) => {
    openTeam(space);
    store.showToast(alreadyMember
      ? tr("你已是该团队成员", "You’re already a member")
      : tr("已加入团队", "Joined team"), "ok");
  };

  return (
    <section className="m-pushed-page m-account-page m-teams" data-view={teamId ? "detail" : "list"} aria-label={tr("团队管理", "Manage teams")}>
      <MobileNavBar
        title={teamId ? tr("团队详情", "Team details") : tr("团队管理", "Manage teams")}
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{teamId ? tr("团队管理", "Manage teams") : backLabel}</span>
          </button>
        }
      />
      <div className="m-scroll" key={teamId}>
        <div className="m-scroll-pad m-account-content">
          {teamId && !directory.teams.some((team) => team.id === teamId) ? (
            <>
              <p role="status" className="m-account-loading">
                {directory.loading
                  ? tr("正在读取团队…", "Loading team…")
                  : directory.error || tr("已无法访问这个团队。", "This team is no longer available.")}
              </p>
              {!directory.loading && (
                <button type="button" className="m-btn m-btn-secondary" onClick={directory.refresh}>
                  {tr("刷新", "Refresh")}
                </button>
              )}
            </>
          ) : (
            <TeamHub
              teams={directory.teams}
              loading={directory.loading}
              error={directory.error}
              current={teamId ?? ""}
              personalSharing={personalSharing}
              canShare={store.bridge.personalCloudEnabled !== false}
              onRefresh={directory.refresh}
              onSelect={onSelect}
              onJoin={() => setJoining(true)}
              onJoined={onTeamJoined}
              onCreated={openTeam}
            />
          )}
        </div>
      </div>
      <JoinSpaceModal
        open={joining || Boolean(inviteCode)}
        initialCode={inviteCode}
        cloudSignedIn
        onClose={() => {
          setJoining(false);
          onDismissInvite();
        }}
        onJoined={onTeamJoined}
      />
    </section>
  );
}
