import type { CapabilityPlugin } from "../../packages/agent/plugins/capability-types.ts";
import { tr } from "../shared/i18n.ts";
import { defaultFormValues, extractSchemaFields, type SchemaField } from "../shared/tool-schema-form.ts";

export type Values = Record<string, unknown>;

export interface ResourceChoice {
  id: string;
  title: string;
  description?: string;
  values?: Values;
  canReference?: boolean;
  input: Values;
}

export function capabilityRiskLabel(risk: string) {
  switch (risk) {
    case "read": return tr("读取", "Read");
    case "write": return tr("修改", "Edit");
    case "send": return tr("外发", "Send");
    case "delete": return tr("删除", "Delete");
    case "paid": return tr("付费", "Paid");
    default: return tr("需确认", "Review");
  }
}

export function capabilityStatusLabel(status: string) {
  switch (status) {
    case "pending": return tr("待确认", "Review");
    case "running": return tr("进行中", "In progress");
    case "success": return tr("已完成", "Completed");
    case "failed": return tr("失败", "Failed");
    case "unknown": return tr("结果待核实", "Unconfirmed");
    case "rejected": return tr("已拒绝", "Rejected");
    default: return status;
  }
}

export function safeCapabilityUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 8192 || /[\u0000-\u001f\u007f]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch { /* Results can contain an invalid third-party link. */ }
}

function isObject(value: unknown): value is Values {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function resourcePreview(data: unknown) {
  const items: ResourceChoice[] = [];
  if (isObject(data) && Array.isArray(data.items)) {
    for (const item of data.items) {
      if (!isObject(item) || typeof item.id !== "string" || typeof item.title !== "string") continue;
      items.push({
        id: item.id,
        title: item.title,
        description: typeof item.description === "string" ? item.description : undefined,
        ...(isObject(item.values) ? { values: item.values } : {}),
        ...(item.canReference === true && typeof item.description === "string" ? {canReference:true} : {}),
        input: isObject(item.input) ? item.input : {},
      });
    }
  }
  const text = typeof data === "string" ? data : isObject(data) && typeof data.text === "string" ? data.text : "";
  const truncated = isObject(data) && data.truncated === true;
  const cursor = isObject(data) && typeof data.nextCursor === "string" ? data.nextCursor : undefined;
  const pageToken = isObject(data) && typeof data.nextPageToken === "string" ? data.nextPageToken : undefined;
  return { items, text, truncated, cursor, pageToken };
}

export function actionFields(schema: Values | undefined) {
  return extractSchemaFields(schema).filter((field) => !["__proto__", "prototype", "constructor"].includes(field.name));
}

// A selection can fill declared scalar identifiers only. Never submit the
// resource's raw payload, a destination body, approval or account metadata.
function hasResourceKey(choice: ResourceChoice, key: string, resourceKey?: string) {
  // Accept explicitly declared locators even when their name has no conventional suffix.
  return (key === resourceKey || /(?:Id|Token|_id|^id|^version|^cursor)$/.test(key)) &&
    Object.hasOwn(choice.input, key);
}

export function choiceValues(fields: SchemaField[], choice?: ResourceChoice, resourceKey?: string) {
  const values = defaultFormValues(fields);
  if (!choice) return values;
  for (const field of fields) {
    if (!hasResourceKey(choice, field.name, resourceKey)) continue;
    const value = choice.input[field.name];
    if (field.kind === "string" && typeof value === "string") values[field.name] = value;
    if (field.kind === "select" && typeof value === "string" && field.enumValues?.includes(value)) {
      values[field.name] = value;
    }
    if ((field.kind === "integer" || field.kind === "number") && typeof value === "number") values[field.name] = value;
  }
  return values;
}

export function choiceAction<T extends { id: string; risk: string; resourceKey?: string; inputSchema?: Values }>(
  actions: readonly T[], choice: ResourceChoice,
) {
  // Prefer the most specific target (row > table > document), then read access.
  // Selecting an item opens a form; it never runs the chosen action.
  let best: T | undefined;
  let score = 0;
  for (const action of actions) {
    const matched = actionFields(action.inputSchema).filter((field) => field.name !== "version" && hasResourceKey(choice, field.name, action.resourceKey));
    if (!matched.length) continue;
    const rank = 1000 * matched.length + 100 * Number(action.risk === "read") + matched.filter((f) => f.required).length;
    if (rank > score) { best = action; score = rank; }
  }
  return best;
}

export function capabilityCitation(app: string, reference: { title?: string; url?: string; text: string; resourceId?:string; version?:string; partId?:string }) {
  // Stable identifiers and versions remain in the host receipt. Include a locator in the
  // draft only when the source has neither a human-readable name nor a usable URL.
  const heading = [app, reference.title || (!safeCapabilityUrl(reference.url) && reference.resourceId)]
    .filter(Boolean).join(" · ");
  return [heading, safeCapabilityUrl(reference.url), reference.text.trim()]
    .filter(Boolean).join("\n").split("\n").map((line) => "> " + line).join("\n");
}

export function singleFieldUpdate(name: string, original: unknown, value: string) {
  if (!value.trim()) return "";
  try {
    const next = typeof original === "string" ? value : JSON.parse(value);
    return JSON.stringify({ [name]: next });
  } catch {
    // An incomplete value must fail the form's JSON validation.
    return "{";
  }
}

/** A callable action, web origin or connected account never creates a sidebar.
 * Only explicitly contributed resource views can be pinned by the user. */
export function declaredViews(plugin: CapabilityPlugin) {
  const entries = new Map<string,{id:string;title:string;slug:string}>();
  for (const {view} of plugin.resources) {
    if (view && !entries.has(view.id)) entries.set(view.id,{slug:plugin.slug,id:view.id,title:view.title});
  }
  return [...entries.values()];
}

export function viewKey(view:{slug:string;id:string}) {
  return "keyline.resource-view." + JSON.stringify([view.slug,view.id]);
}

export type ManagedAccount = { endpointId: string } | { slug: string; accountId: string };

export function accountSubscriptions(plugin: CapabilityPlugin, accountId: string) {
  return plugin.eventSources.filter(source => source.delivery.includes("webhook")
    && plugin.resources.some(resource => resource.id === source.resource && resource.account === accountId));
}

// Scope both identities and account declarations. A different account on the same plugin
// must not expose its QR, subscription controls or OAuth action in this configuration.
export function managedAccountPlugins(plugins: CapabilityPlugin[], target: ManagedAccount): CapabilityPlugin[] {
  return plugins.flatMap(plugin => {
    if ("slug" in target) {
      if (plugin.slug !== target.slug) return [];
      const accounts = plugin.accounts.filter(a => a.mcpUrl && a.id === target.accountId);
      const identities = plugin.identities.filter(i => i.account === target.accountId);
      return accounts.length ? [{ ...plugin, accounts, identities }] : [];
    }
    return plugin.identities.flatMap(identity => {
      if ((identity.parentEndpointId ?? identity.endpointId) !== target.endpointId) return [];
      const accounts = plugin.accounts.filter(a => !a.mcpUrl && a.id === identity.account);
      if (!accounts.length || (!identity.authorization && !accountSubscriptions(plugin, identity.account).length)) return [];
      return [{ ...plugin, accounts, identities: [identity] }];
    });
  });
}
