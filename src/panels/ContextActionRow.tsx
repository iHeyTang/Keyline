import type { ReactNode } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { OpenInLauncherIcon } from "../shared/OpenInLauncherIcon";

type Props = {
  id: string;
  index: number;
  title: string;
  detail?: string;
  source: string;
  feedback?: string;
  icon: ReactNode;
  active: boolean;
  launcherActive: boolean;
  disabled: boolean;
  onFocus: (id: string, launcher?: boolean) => void;
  onActivate: (fromPointer: boolean) => void;
  onOpenInLauncher?: () => void;
};

export function ContextActionRow({ id, index, title, detail, source, feedback, icon, active, launcherActive,
  disabled, onFocus, onActivate, onOpenInLauncher }: Props) {
  const { tr } = useI18n();
  const caption = <small className="context-action-source" aria-live="polite">{feedback ?? source}</small>;
  return <div className="context-action-row" data-active={active}>
    <button id={`context-action-${index}`} className="context-action-primary" data-choice={id}
      disabled={disabled} onFocus={() => onFocus(id)} onClick={(event) => onActivate(event.detail > 0)}>
      <span className="context-action-icon" aria-hidden="true">{icon}</span>
      <span className="context-action-title" title={detail}>{title}</span>
      {!onOpenInLauncher && caption}
    </button>
    {onOpenInLauncher && <div className="context-action-trailing" data-active={active && launcherActive}>
      {caption}
      <Button variant="text" size="small" className="context-action-launcher" data-choice={id} data-part="launcher"
        disabled={disabled} aria-label={tr("进指挥台编辑：{title}", "Edit in Workspace: {title}", { title })} onFocus={() => onFocus(id, true)} onClick={onOpenInLauncher}>
        <span>{tr("进指挥台编辑", "Edit in Workspace")}</span><OpenInLauncherIcon size={14} />
      </Button>
    </div>}
  </div>;
}
