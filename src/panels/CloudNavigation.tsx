import { useI18n } from "../shared/i18n";

export function CloudNavigation({ servicesActive, onServices }: {
  servicesActive: boolean;
  onServices: () => void;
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
    </div>
  );
}
