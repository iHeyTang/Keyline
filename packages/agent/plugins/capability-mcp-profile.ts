import { createHash } from "node:crypto";
import { isRecord, requireCapability as check } from "./capability-manifest.ts";
import type { McpDiscoveredTool } from "./capability-mcp-discovery.ts";

type Dict = Record<string, unknown>;
type Profile = { probe: string; subject: string; accountLabel?: string };

// MCP has no required "who am I" method. Do not try arbitrary tools, pass user
// inputs or infer an identity from a server title. Only inspect an unambiguous
// read-only, zero-required-argument identity or connection diagnostic.
function identityTool(catalog: Map<string, McpDiscoveredTool>) {
  const ranked = [new Set(["whoami","getme","getcurrentuser","currentuser","getcurrentaccount","getauthenticateduser"]),
    new Set(["status","connectionstatus","checkconnection","doctor","healthcheck"])];
  for (const [index,names] of ranked.entries()) {
    const matches = [...catalog.values()].filter(tool => {
      const hints = tool.annotations;
      const required = tool.inputSchema.required;
      return hints?.readOnlyHint === true && hints.destructiveHint !== true && hints.idempotentHint !== false &&
        (required === undefined || (Array.isArray(required) && required.length === 0)) &&
        names.has(tool.name.toLowerCase().replace(/[_.-]/g,"")) &&
        (!index || /\b(?:authenticated|current|signed.in)\b.{0,48}\b(?:identity|account|user)\b|当前(?:登录)?(?:用户|身份|账号)/i.test(tool.description ?? ""));
    });
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  }
}

function identifier(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && /^[\w@.:-]{1,200}$/.test(value)) return value;
}

function profileOf(data: Dict, probe: string): Profile | undefined {
  const body = isRecord(data.data) ? data.data : data;
  const record = [body.identity,body.user,body.account,body.profile].find(isRecord) ?? body;
  if (body.authenticated === false || record.authenticated === false || body.connected === false) return;
  const user = identifier(record.userId ?? record.user_id ?? record.uid ?? record.sub ?? record.id);
  const account = identifier(body.activeAccountId ?? body.active_account_id ?? record.activeAccountId ??
    record.active_account_id ?? record.accountId ?? record.account_id ?? body.accountId ?? body.account_id);
  if (!user && !account) return;
  const subject = createHash("sha256").update(JSON.stringify([user,account])).digest("base64url");
  const label = [record.displayName,record.display_name,record.nickname,record.name,record.username,record.login]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0 &&
      value.length <= 80 && !/[\p{Cc}\p{Cf}]|https?:\/\/|^Bearer\s/iu.test(value));
  return {probe, subject, accountLabel:label?.trim()};
}

export async function readMcpProfile(catalog: Map<string, McpDiscoveredTool>,
  call: (name:string, args:Dict) => Promise<Dict>, expected?: {probe?:string; subject?:string}) {
  const tool = identityTool(catalog);
  const changed = "无法核对原账号或账号已变化，请断开后重新连接。";
  if (expected?.probe) check(tool?.name === expected.probe, changed);
  if (!tool) return;
  const result = await call(tool.name,{});
  const profile = profileOf(result, tool.name);
  if (expected?.subject) check(profile?.subject === expected.subject, changed);
  return profile;
}
