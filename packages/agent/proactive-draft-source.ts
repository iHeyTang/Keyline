import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MICRO_TOOL_DATA_DIR_NAME, readMicroToolManifest, runMicroToolSandbox } from "./micro-tool-runner.ts";
import type { AgentEngine } from "./engine.ts";
import type { AgentStore } from "./store.ts";

const readPermissions = new Set(["storage", "keyline:workspace:read", "keyline:projects:read", "keyline:sources:read", "keyline:bitable:read"]);
const readMethods = new Set(["keyline.capabilities", "keyline.sources.read", "keyline.feishu.bitableRecords", "keyline.connectors.list"]);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function draftSourceRule(record: unknown) {
  const rule = (record as { rule?: Record<string, unknown> }).rule;
  if (!rule || typeof rule.watch !== "string" || !["new", "gap", "increase", "total", "all"].includes(rule.watch)) return;
  return { watch: rule.watch, days: Number(rule.days) || 1, recovery: rule.recovery === true, sales: rule.sales === true };
}

// The two kits share source-reader.mjs. Surface names and conditions in the active
// workspace. Never return a handle, account, mapping or monitoring state to the UI.
export function draftSources(store: AgentStore, orgId: string, toolId: string) {
  const tool = store.workspace.findTool(toolId);
  if (!tool?.enabled || !tool.packageDir || !["purchase-comparison", "store-insights"].includes(tool.slug)) {
    throw new Error("请先安装并启用支持持续取数的工具。");
  }
  const manifest = readMicroToolManifest(tool.packageDir);
  if (manifest.slug !== tool.slug || !manifest.permissions.includes("storage") ||
    [...manifest.permissions, ...tool.permissions].some(p => !readPermissions.has(p)) ||
    !Object.hasOwn((manifest.inputSchema?.properties as object) ?? {}, "source")) {
    throw new Error("当前版本不支持只读试跑，请打开工具检查版本和权限。");
  }
  const dir = join(store.dataDir, MICRO_TOOL_DATA_DIR_NAME);
  const folder = join(dir, tool.slug);
  const file = join(folder, "_kv.json");
  const sources: { name: string; key: string; revision: string; record: unknown }[] = [];
  const result = { tool, sources };
  if (![dir, folder].every(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())) return result;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 8 * 1024 * 1024) return result;
  const data = JSON.parse(readFileSync(file, "utf8"));
  const prefix = "source:" + hash(orgId) + ":";
  for (const [key, record] of Object.entries(data ?? {})) {
    if (!key.startsWith(prefix) || !record || typeof record !== "object" || !("id" in record) || !record.id) continue;
    const name = key.slice(prefix.length);
    if (name.trim() && name.length <= 60) sources.push({ name, key, revision: hash([tool.updatedAt, record]), record });
  }
  return result;
}

export function selectedDraftSource(store: AgentStore, orgId: string, toolId: string, name: string, revision: string) {
  const { tool, sources } = draftSources(store, orgId, toolId);
  const source = sources.find(item => item.name === name && item.revision === revision);
  if (!source) throw new Error("来源已变更或已移除，请刷新来源后重新试跑。");
  return { tool, source };
}

export async function tryDraftSource(engine: Pick<AgentEngine, "microToolTestHostBridge">, store: AgentStore, orgId: string, toolId: string, name: string, revision: string) {
  const { tool, source } = selectedDraftSource(store, orgId, toolId, name, revision);
  // runSource updates its comparison baseline. Seed a disposable copy of this
  // one source so a preview can never consume the next real notification.
  const root = mkdtempSync(join(tmpdir(), "keyline-source-preview-"));
  try {
    const folder = join(root, tool.slug);
    mkdirSync(folder);
    writeFileSync(join(folder, "_kv.json"), JSON.stringify({ [source.key]: source.record }));
    const { output } = await runMicroToolSandbox(tool, { source: name }, {
      rootDataDir: root, actor: "human", timeoutMs: 30_000,
      hostApiBridge: call => {
        if (!readMethods.has(call.method) || store.workspace.getActiveOrganizationId() !== orgId) throw new Error("试跑仅支持本工作区的只读操作。");
        return engine.microToolTestHostBridge({ ...call, sourceOrgId: orgId });
      },
    });
    if (store.workspace.getActiveOrganizationId() !== orgId) throw new Error("工作区已切换，请重新试跑。");
    selectedDraftSource(store, orgId, toolId, name, revision);
    const result = output as Record<string, unknown> | undefined;
    const summary = result?.skipReason || result?.summary || result?.reportName;
    if (typeof summary !== "string" || !summary.trim()) throw new Error("工具没有返回可预览的结果，请检查来源。");
    // The source kit appends raw table rows after its three-line overview.
    return summary.split("\n").slice(0, 3).join("\n").slice(0, 1000);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
}
