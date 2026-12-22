export const NOTICE_DURATION_MS = 3000;

export type NoticeTone = "success" | "info" | "warn" | "error";

export interface NoticeOptions {
  tone?: NoticeTone;
  persistent?: boolean;
  action?: { label: string; onClick: () => void };
  onDismiss?: () => void;
}

export interface Notice extends NoticeOptions {
  id: number;
  owner: string;
  text: string;
  tone: NoticeTone;
}

export type NoticeEvent =
  | { type: "show"; notice: Notice }
  | { type: "clear"; owner: string }
  | { type: "dismiss"; id: number };

export function isTimedNotice(notice: Notice) {
  return !notice.persistent && (notice.tone === "success" || notice.tone === "info");
}

export function updateNotices(current: Notice[], event: NoticeEvent): Notice[] {
  if (event.type === "show") {
    const { notice } = event;
    // Quick, repeated saves restart the countdown without stacking old results.
    const keep = current.filter((entry) => entry.owner !== notice.owner
      && !(isTimedNotice(entry) && isTimedNotice(notice)));
    return [...keep, notice];
  }
  const keep = current.filter((entry) => event.type === "clear"
    ? entry.owner !== event.owner
    : entry.id !== event.id);
  return keep.length === current.length ? current : keep;
}
