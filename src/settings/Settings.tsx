import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { useI18n } from "../shared/i18n";
import { GeneralPreferences } from "./GeneralPreferences";
import { ManagementWindow } from "./ManagementWindow";
import { AppearanceSettings } from "./AppearanceSettings";
import { ContextPreferences } from "./Preferences";
import { ShortcutPreferences } from "./ShortcutPreferences";
import { SystemPermissionsPreferences } from "./SystemPermissionsPreferences";

const PAGE_IDS = ["general", "appearance", "shortcuts", "context", "permissions"] as const;
type Page = typeof PAGE_IDS[number];

const navigationIcons: Record<Page, string> = {
  general: "M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 2.2ZM2.6 8h10.8M8 2.4c1.55 1.5 2.4 3.45 2.4 5.6S9.55 12.1 8 13.6C6.45 12.1 5.6 10.15 5.6 8S6.45 3.9 8 2.4Z",
  appearance: "M8 2.2a5.8 5.8 0 1 0 0 11.6c1 0 1.6-.6 1.6-1.35 0-.42-.18-.72-.38-.96-.2-.24-.32-.5-.32-.84a1.1 1.1 0 0 1 1.1-1.1h1.25A2.55 2.55 0 0 0 13.8 7c0-2.65-2.6-4.8-5.8-4.8Z",
  shortcuts: "M3.5 4h9A1.5 1.5 0 0 1 14 5.5v5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 10.5v-5A1.5 1.5 0 0 1 3.5 4Zm1 3h.1m3.35 0h.1m3.35 0h.1M5.5 9.5h5",
  context: "M6 3H4a1 1 0 0 0-1 1v2m7-3h2a1 1 0 0 1 1 1v2m0 4v2a1 1 0 0 1-1 1h-2m-4 0H4a1 1 0 0 1-1-1v-2m5-4v4M6 8h4",
  permissions: "M8 2.2 12.8 4v3.8c0 2.9-2 5.1-4.8 5.9-2.8-.8-4.8-3-4.8-5.9V4L8 2.2Zm-2.2 5.9 1.5 1.5 3-3.1",
};

export function Settings() {
  const { tr } = useI18n();
  const [page, setPage] = useState<Page>("general");

  const pages = [
    ["general", tr("通用", "General"), GeneralPreferences],
    ["appearance", tr("外观与主题", "Appearance & Themes"), AppearanceSettings],
    ["shortcuts", tr("快捷键", "Hotkeys"), ShortcutPreferences],
    ["context", tr("闪派", "Quick Dispatch"), ContextPreferences],
    ["permissions", tr("系统权限", "System Permissions"), SystemPermissionsPreferences],
  ] as const;

  const PageContent = pages.find(([id]) => id === page)?.[2] ?? GeneralPreferences;

  useEffect(() => {
    let mounted = true;
    let dispose: UnlistenFn | undefined;
    void listen<string>("settings-page", ({ payload }) => {
      if (!mounted) return;
      if ((PAGE_IDS as readonly string[]).includes(payload)) setPage(payload as Page);
    }).then((unlisten) => {
      if (mounted) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      mounted = false;
      dispose?.();
    };
  }, []);

  return (
    <ManagementWindow sidebar={
      <nav className="settings-navigation" aria-label={tr("设置分类", "Settings categories")}>
        {pages.map(([id, label]) => (
          <button key={id} type="button" className="settings-navigation-item"
            aria-current={id === page ? "page" : undefined}
            onClick={() => { setPage(id); }}>
            <span className="settings-navigation-mark" data-page={id} aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d={navigationIcons[id]} />
              </svg>
            </span>
            {label}
          </button>
        ))}
      </nav>
    }>
      {page === "context" ? (
        <ContextPreferences
          onOpenPermissions={() => setPage("permissions")}
          onOpenShortcutKeys={() => setPage("shortcuts")}
        />
      ) : (
        <PageContent />
      )}
    </ManagementWindow>
  );
}
