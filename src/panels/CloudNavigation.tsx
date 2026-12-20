import { useI18n } from "../shared/i18n";

export function CloudNavigation({ teamCount, servicesActive, teamsOpen, onServices, onTeams }: {
  teamCount: number;
  servicesActive: boolean;
  teamsOpen: boolean;
  onServices: () => void;
  onTeams: () => void;
}) {
  const { tr } = useI18n();
  return (
    <div className="pp-sidebar-nav-primary">
      <button type="button" className="pp-nav-item" onClick={onServices}
        aria-current={servicesActive ? "page" : undefined}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M6 19a5 5 0 0 1-1-9.9 7 7 0 0 1 13.7 1.2A4.4 4.4 0 0 1 18 19Z" />
        </svg>
        <span className="pp-nav-label">{tr("云服务", "Cloud services")}</span>
      </button>
      {teamCount > 0 && (
        <button type="button" className="pp-nav-item" onClick={onTeams} aria-haspopup="dialog" aria-expanded={teamsOpen}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="9" cy="8" r="3.5" />
            <path d="M2.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.4a5 5 0 0 1 3.5 4.8v.8" />
          </svg>
          <span className="pp-nav-label">{tr("我的团队", "My teams")}</span>
          <small>{teamCount}</small>
        </button>
      )}
    </div>
  );
}
