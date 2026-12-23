import { useEffect, useRef, useState } from "react";
import { PersonalResources } from "./PersonalResources";
import { SettingsGroup } from "../settings/controls";
import { useI18n } from "../shared/i18n";

export function PersonalFiles({ resourceRequest, canShare = true, standalone = false }: {
  resourceRequest?: object;
  canShare?: boolean;
  standalone?: boolean;
}) {
  const { tr } = useI18n();
  const library = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(Boolean(resourceRequest));
  useEffect(() => {
    if (standalone || !resourceRequest) return;
    setOpen(true);
    // On desktop useSettingsJump handles scroll and focus for all settings links.
    const element = library.current;
    if (element?.closest(".m-scroll")) {
      const frame = requestAnimationFrame(() => element.scrollIntoView({ block: "start" }));
      return () => cancelAnimationFrame(frame);
    }
  }, [resourceRequest, standalone]);
  const contents = <PersonalResources canShare={canShare} />;
  if (standalone) return <div className="kl-personal-library is-page">{contents}</div>;
  return (
    <SettingsGroup>
      <details ref={library} open={open} data-settings-target="personal-files"
        className="kl-personal-library" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{tr("我的共享资源", "My Shared Resources")}</summary>
        {open && contents}
      </details>
    </SettingsGroup>
  );
}
