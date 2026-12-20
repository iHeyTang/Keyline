import { useSyncExternalStore } from "react";
import type { ConnectorIdentityKind, ConnectorPlatform, SignalSourceKind } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";

export type Message = [string, string];
export const message = (value: Message, t = tr, vars?: Parameters<typeof tr>[2]) => t(value[0], value[1], vars);
export interface ProviderField {
  key: string;
  label: Message;
  value?: string;
  values?: string[];
  requiredOnCreate?: Message;
  placeholder?: Message;
  description?: Message;
  link?: string;
  linkTitle?: Message;
  partnerAdvanced?: boolean;
  externalId?: boolean;
  secret?: boolean;
  plain?: boolean;
  hidden?: boolean;
  choices?: {value: string; label: Message}[];
  onChange?: Record<string, string>;
}
export interface ProviderEndpoint {
  kind: ConnectorIdentityKind;
  account?: boolean;
  shareBridge?: boolean;
  allowListedOutbound?: boolean;
  supportsChatSync?: boolean;
  defaultLabel: Message;
  description?: Message;
  actor?: string;
  count?: string;
  stats?: Message;
  deleteNotice?: Message;
  inspect?: string;
  import?: string;
  importLabel?: Message;
  ownerLabel?: Message;
  sessionHint?: Message;
  typingLabel?: Message;
  typingDescription?: Message;
  fields: ProviderField[];
}
export interface ProviderAutomation {
  kind: SignalSourceKind;
  label: Message;
  input: string;
  placeholder: Message;
  format?: "slugPath";
  minPoll: number;
  invalid: Message;
  titleHint?: boolean;
  inspect?: string;
  advanced?: {key: string; label: Message; placeholder: Message}[];
  defaults?: Record<string,unknown>;
  inspiration?: Message;
  starter?: {id:string; title:Message; description:Message; prompt:Message};
}
interface ProviderTile {
  order: number;
  name: Message;
  category: Message;
  tagline: Message;
  capabilities: Message[];
}
export interface ProviderUi {
  schemaVersion: 1;
  name: Message;
  aliases?: string[];
  settings: ProviderTile;
  partner?: ProviderTile;
  endpoint?: ProviderEndpoint;
  approvalHint?: Message;
  qr?: {
    fast?: boolean;
    directMessageHint?: Message;
    flow?: string;
    legacyAlias?: string;
    regionKey?: string;
    regions?: {value:string; name: Message; settings: Message; partner: Message}[];
    begin?: string;
    poll?: string;
    scanHint?: Message;
    admin?: Message;
    error?: Message;
  };
  automation?: ProviderAutomation;
  staged?: Record<string,Message>;
  repositoryWatcher?: {
    label: Message; title: Message; starter: Message; help: Message;
    webBase:string; origin:string; list:string; create:string; update:string; toggle:string; delete:string; poll:string;
    defaults:string[]; events:Record<string,Message>; replyModes:Record<string,Message>;
  };
}
export interface ProviderEntry {
  platform: ConnectorPlatform;
  iconDataUrl?: string;
  ui: ProviderUi;
}

// This snapshot is supplied only by the host's verified provider registry.
// No executable modules, remote images or user-supplied RPC names are loaded.
let entries: readonly ProviderEntry[] = [];
const subscribers = new Set<() => void>();
const snapshot = () => entries;
const subscribe = (notify: () => void) => {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
};
export function useProviderUis() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
export function onProviderChange(fn:() => void) {
  subscribe(fn);
  fn();
}
export function providers() { return entries; }
export const provider = (platform?: string) => entries.find(entry => entry.platform === platform);
// Extension accounts are handled by the existing connector catalogue.
export const providerUnavailable = (platform: string) =>
  Boolean(platform && !platform.startsWith("ext:") && !provider(platform));
export const providerCatalog = (slot: "settings" | "partner") =>
  entries.filter(p => p.ui[slot]).sort((a,b) => a.ui[slot]!.order - b.ui[slot]!.order);

function isMessage(value: unknown): value is Message {
  return Array.isArray(value) && value.length === 2 && value.every(x => typeof x === "string");
}
function validTile(tile?: ProviderTile) {
  return tile && isMessage(tile.name) && isMessage(tile.category) && isMessage(tile.tagline)
    && Array.isArray(tile.capabilities) && tile.capabilities.every(isMessage);
}
export function setProviderUis(rows: ProviderEntry[]) {
  const next = new Map<string,ProviderEntry>();
  for (const row of rows) {
    if (!row || typeof row.platform !== "string" || !/^[a-z][a-z0-9_]{1,47}$/.test(row.platform) || row.ui?.schemaVersion !== 1) continue;
    const {ui,platform,iconDataUrl} = row;
    if (!isMessage(ui.name) || !validTile(ui.settings) || (ui.partner && !validTile(ui.partner))) continue;
    if (ui.endpoint && (!Array.isArray(ui.endpoint.fields) || !isMessage(ui.endpoint.defaultLabel))) continue;
    const w = ui.repositoryWatcher;
    const methods = [ui.qr?.begin,ui.qr?.poll,ui.endpoint?.inspect,ui.endpoint?.import,ui.automation?.inspect,
      w?.list,w?.create,w?.update,w?.toggle,w?.delete,w?.poll];
    if (methods.some(m => m !== undefined && (typeof m !== "string" || !m.startsWith(platform + "_") || !/^[a-z0-9_]+$/.test(m)))) continue;
    next.set(platform, {platform,ui,...(typeof iconDataUrl === "string" && iconDataUrl.startsWith("data:image/") ? {iconDataUrl} : {})});
  }
  const rowsToShow = [...next.values()];
  if (JSON.stringify(rowsToShow) === JSON.stringify(entries)) return;
  entries = rowsToShow;
  for (const callback of subscribers) callback();
}

export function repositoryProvider() {
  const entry = entries.find(p => p.ui.repositoryWatcher);
  if (!entry) return undefined;
  return {platform:entry.platform,icon:entry.iconDataUrl,actor:entry.ui.endpoint?.actor,...entry.ui.repositoryWatcher!};
}
