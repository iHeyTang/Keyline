import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { ManagementWindow } from "./ManagementWindow";
import { AiPreferences, ContextPreferences } from "./Preferences";
import { ShortcutPreferences } from "./ShortcutPreferences";
import { SystemPermissionsPreferences } from "./SystemPermissionsPreferences";

const pages = [
  ["shortcuts", "快捷键", ShortcutPreferences],
  ["context", "随境面板", ContextPreferences],
  ["permissions", "系统权限", SystemPermissionsPreferences],
  ["ai", "AI 服务", AiPreferences],
] as const;

type Page = typeof pages[number][0];

const navigationIcons: Record<Page, string> = {
  shortcuts: "M3.5 4h9A1.5 1.5 0 0 1 14 5.5v5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 10.5v-5A1.5 1.5 0 0 1 3.5 4Zm1 3h.1m3.35 0h.1m3.35 0h.1M5.5 9.5h5",
  context: "M6 3H4a1 1 0 0 0-1 1v2m7-3h2a1 1 0 0 1 1 1v2m0 4v2a1 1 0 0 1-1 1h-2m-4 0H4a1 1 0 0 1-1-1v-2m5-4v4M6 8h4",
  permissions: "M8 2.2 12.8 4v3.8c0 2.9-2 5.1-4.8 5.9-2.8-.8-4.8-3-4.8-5.9V4L8 2.2Zm-2.2 5.9 1.5 1.5 3-3.1",
  ai: "m6.5 2.5 1.4 3.6 3.6 1.4-3.6 1.4-1.4 3.6-1.4-3.6-3.6-1.4 3.6-1.4 1.4-3.6ZM12.5 9.5v4m-2-2h4",
};

export function Settings() {
  const [page, setPage] = useState<Page>("shortcuts");
  const PageContent = pages.find(([id]) => id === page)?.[2] ?? ShortcutPreferences;

  useEffect(() => {
    let mounted = true;
    let dispose: UnlistenFn | undefined;
    void listen<string>("settings-page", ({ payload }) => {
      if (!mounted) return;
      if (pages.some(([id]) => id === payload)) setPage(payload as Page);
      else if (payload === "agent") setPage("ai");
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
      <nav className="settings-navigation" aria-label="设置分类">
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
        <ContextPreferences onOpenPermissions={() => setPage("permissions")} />
      ) : (
        <PageContent />
      )}
    </ManagementWindow>
  );
}
