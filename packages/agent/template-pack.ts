import { evaluateSignalFilter } from "./signal-flow-engine.ts";
import { canShareFlow, exportPortableFlow, restorePortableFlow, validatePortableFlows, type PortableFlow } from "./portable-flows.ts";
import { verifyProviderPackage } from "./connectors/provider-loader.ts";
import { matchesPluginAcquisition } from "./plugins/acquisition.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, sep } from "node:path";
import { KEYLINE_APP_VERSION, scrubDiagnosticText } from "./diagnostics-updater.ts";
import { assertAppVersionCompatible, extractMinAppVersion, maxMinAppVersion } from "./version-compat.ts";
import { computeScheduleOccurrences } from "./background-store.ts";
import { scheduleConfig, scheduleVariableIssues } from "./schedule-config.ts";
import { normalizeToolGateMode } from "./automation-pipeline.ts";
import {
  createZipArchive,
  extractZipArchive,
  isZipBuffer,
  KTOOL_CHECKSUMS_FILE,
  sha256Hex,
  type KtoolChecksumsV1,
  type ZipWriteEntry,
} from "./ktool-zip.ts";
import {
  exportMicroToolPackage,
  importMicroToolArchive,
  importMicroToolPackage,
  inspectMicroToolImport,
  MICRO_TOOL_MANIFEST_FILE,
} from "./micro-tool-runner.ts";
import { MICRO_TOOL_ELEVATED_PERMISSIONS } from "./micro-tool-host-api.ts";
import {
  type KeylinePluginRegistry,
  validateKeylinePluginManifest,
} from "./plugins/plugin-registry.ts";
import {
  KEYLINE_PLUGIN_ELEVATED_PERMISSIONS,
  KEYLINE_PLUGIN_MANIFEST_FILE,
  type KeylinePluginImportPreview,
  type KeylinePluginManifest,
  type KeylinePluginRecord,
  type KeylinePluginOs,
} from "./plugins/types.ts";
import type {
  AgentAvatar,
  AgentProfile,
  ExecutionSafetyMode,
  KtoolImportPreview,
  QuickAction,
  ScheduleSetupField,
  TaskSchedule,
  TaskScheduleCadence,
  ToolRegistryRecord,
  WorkspacePolicy,
} from "./protocol.ts";
import type { AgentSkill } from "./skills.ts";
import type { AgentStore } from "./store.ts";

export const KPACK_FORMAT_V1 = "keyline-pack-v1" as const;
export const KPACK_MANIFEST_FILE = "manifest.json";
export const TEMPLATE_REMIX_LEDGER_SETTING_KEY = "template_remix_ledger_v1";

export type KpackTemplateKind = "bundle" | "partner" | "playbook" | "tool" | "skill" | "plugin";
export type KpackCategory =
  | "engineering"
  | "product"
  | "writing"
  | "research"
  | "ops"
  | "design"
  | "personal"
  | "other";
export type KpackConflictMode = "rename_copy" | "overwrite" | "skip";

export interface KpackRemixedFromRef {
  slug: string;
  title: string;
  authorName?: string;
  version?: string;
}

export interface KpackCounts {
  partners: number;
  playbooks: number;
  tools: number;
  skills: number;
  automations: number;
  plugins?: number;
}

export interface KpackSecuritySummary {
  hasMicroToolScripts: boolean;
  hasSkillScripts: boolean;
  hasPluginDaemon?: boolean;
  hasPluginSidecar?: boolean;
  elevatedToolPermissions: string[];
  pluginPermissions?: string[];
  toolExecCommands: string[];
  sanitizationApplied: boolean;
  redactedCount: number;
}

export interface KpackPluginRefEntry {
  slug: string;
  name: string;
  tagline: string;
  version: string;
  archivePath?: string;
  permissions: string[];
  hasSidecar?: boolean;
  runtimeMode?: "daemon" | "sandbox-fn";
  sidecarCommand?: string;
  sidecarInstallPackage?: string;
  riskLevel?: "standard" | "elevated";
  riskNotice?: string;
  os?: string[];
  minAppVersion?: string;
  contributesSummary?: string[];
}

export interface KpackPartnerEntry {
  localKey: string;
  name: string;
  roleTitle?: string;
  description: string;
  systemPrompt: string;
  avatar?: AgentAvatar;
  preferredProviderPreset?: string;
  workspacePolicy: WorkspacePolicy;
  recommendedSafetyMode?: ExecutionSafetyMode;
  boundSkillSlugs: string[];
  boundToolSlugs: string[];
  playbookKeys: string[];
}

export interface KpackPlaybookEntry {
  localKey: string;
  title: string;
  description: string;
  kind: QuickAction["kind"];
  slashSlug?: string;
  defaultMode?: QuickAction["defaultMode"];
  promptTemplate?: string;
  autoSend?: boolean;
  showInLauncher?: boolean;
  showInContext?: boolean;
  acceptsInput?: QuickAction["acceptsInput"];
  acceptExtensions?: string[];
  matchApps?: string[];
  matchUrlPatterns?: string[];
  preferredPartnerKey?: string;
}

export interface KpackToolRefEntry {
  slug: string;
  title: string;
  description: string;
  version: string;
  archivePath: string;
  permissions: string[];
  hasCustomView: boolean;
  scopeMode?: ToolRegistryRecord["scopeMode"];
}

export interface KpackSkillRefEntry {
  id: string;
  name: string;
  description: string;
  dirPath: string;
  fileCount: number;
  hasScripts: boolean;
}

export interface KpackAutomationDraftEntry {
  localKey: string;
  kind: "schedule";
  title: string;
  text: string;
  cadence: TaskScheduleCadence;
  workflowMode?: TaskSchedule["workflowMode"];
  requireApprovalOnWrite?: boolean;
  preferredPartnerKey?: string;
  // Only package-local references and portable behavior. Never serialize local IDs,
  // tool inputs, variable values, notification destinations, or previous run state.
  toolSlug?: string;
  playbookKey?: string;
  toolGateMode?: TaskSchedule["toolGateMode"];
  onlyNotifyOnChange?: boolean;
  useSavedPrompt?: boolean;
  localTime?: string;
  weekday?: number;
  setupRequired?: ScheduleSetupField[];
}

export interface KpackCompatibility {
  connectorProvider?: 1;
  pluginSchema: KeylinePluginManifest["schemaVersion"];
  os?: KeylinePluginOs[];
  startOnEnable?: true;
}

// A bundle must work on one host with every included plugin enabled.
function pluginRequirements(previews: KeylinePluginImportPreview[]): KpackCompatibility {
  const requirements: KpackCompatibility = { pluginSchema: 1 };
  for (const preview of previews) {
    if (preview.pluginSchema && preview.pluginSchema > requirements.pluginSchema) {
      requirements.pluginSchema = preview.pluginSchema;
    }
    if (preview.connectorProvider) requirements.connectorProvider = 1;
    if (preview.startOnEnable) requirements.startOnEnable = true;
    if (preview.os?.length) {
      const supported = preview.os;
      requirements.os = requirements.os?.filter(os => supported.includes(os)) ?? [...supported];
      if (!requirements.os.length) throw new Error("选中的插件没有共同支持的操作系统，请分开打包。");
    }
  }
  return requirements;
}

export interface PackStart {
  kind: "tool" | "partner" | "automation" | "playbook" | "plugin";
  /** Package-local key on disk, this installation's resource ID on the receipt. */
  key: string;
  label?: string;
  example?: boolean;
}

// Never interpret arbitrary URLs, commands or input payloads as a start action.
function packStart(value: unknown, key?: string): PackStart | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, key: original, label, example } = value as PackStart;
  if (!["tool", "partner", "automation", "playbook", "plugin"].includes(kind) ||
      typeof original !== "string" || !original || original.length > 256) return;
  const clean = typeof label === "string" ? label.trim().replace(/\s+/g, " ").slice(0, 32) : "";
  return { kind, key: key ?? original, ...(clean ? { label: clean } : {}),
    ...(kind === "tool" && example === true ? { example: true } : {}) };
}

export interface KpackManifestV1 {
  start?: PackStart;
  compatibility?: KpackCompatibility;
  format: typeof KPACK_FORMAT_V1;
  schemaVersion?: number;
  minAppVersion?: string;
  engines?: { keyline?: string };
  id: string;
  slug: string;
  kind: KpackTemplateKind;
  title: string;
  summary: string;
  description?: string;
  category: KpackCategory;
  tags: string[];
  icon?: string;
  version: string;
  author?: {
    name: string;
    userId?: string;
  };
  remixedFrom?: KpackRemixedFromRef;
  createdAt: number;
  appVersion: string;
  counts: KpackCounts;
  securitySummary: KpackSecuritySummary;
  contents: {
    partners: KpackPartnerEntry[];
    playbooks: KpackPlaybookEntry[];
    tools: KpackToolRefEntry[];
    skills: KpackSkillRefEntry[];
    automations: KpackAutomationDraftEntry[];
    events?: PortableFlow[];
    plugins?: KpackPluginRefEntry[];
  };
}

export interface SanitizationFinding {
  category: "secret" | "local_path" | "webhook" | "private_key";
  sourceLabel: string;
  preview: string;
  count: number;
}

export interface KpackSanitizationReport {
  clean: boolean;
  redactedCount: number;
  findings: SanitizationFinding[];
  guaranteedExcluded: string[];
}

export interface KpackPackSelectionInput {
  agentIds?: string[];
  playbookIds?: string[];
  toolIds?: string[];
  skillIds?: string[];
  scheduleIds?: string[];
  pluginSlugs?: string[];
  pluginArchiveBase64?: string;
  includeLinkedDependencies?: boolean;
}

export interface KpackPreflightResult {
  suggestedKind: KpackTemplateKind;
  suggestedTitle: string;
  suggestedSlug: string;
  suggestedSummary: string;
  suggestedCategory: KpackCategory;
  suggestedVersion?: string;
  suggestedIcon?: string;
  isStandalonePlugin?: boolean;
  detectedRemixedFrom?: KpackRemixedFromRef;
  resolvedSelection: {
    agentIds: string[];
    playbookIds: string[];
    toolIds: string[];
    skillIds: string[];
    scheduleIds: string[];
    pluginSlugs?: string[];
  };
  linkedSuggestions: {
    agentIds?: string[];
    playbookIds: string[];
    toolIds: string[];
    skillIds: string[];
    scheduleIds: string[];
  };
  counts: KpackCounts;
  securitySummary: KpackSecuritySummary;
  pluginPreviews?: Record<string, KeylinePluginImportPreview>;
  sanitization: KpackSanitizationReport;
  warnings: string[];
}

export interface ExportKpackOptions extends KpackPackSelectionInput {
  start?: PackStart;
  slug?: string;
  kind?: KpackTemplateKind;
  title: string;
  summary?: string;
  description?: string;
  category?: KpackCategory;
  tags?: string[];
  icon?: string;
  version?: string;
  authorName?: string;
  authorUserId?: string;
  remixedFrom?: KpackRemixedFromRef;
}

export interface ExportKpackResult {
  filename: string;
  slug: string;
  manifest: KpackManifestV1;
  archiveBase64: string;
  sha256: string;
  sizeBytes: number;
  sanitization: KpackSanitizationReport;
}

export interface KpackInstallPreview {
  manifest: KpackManifestV1;
  sha256: string;
  sizeBytes: number;
  checksumVerified: boolean;
  isNativeKplugin?: boolean;
  toolPreviews: Record<string, KtoolImportPreview>;
  pluginPreviews: Record<string, KeylinePluginImportPreview>;
  conflicts: {
    partners: string[];
    playbooks: string[];
    tools: string[];
    skills: string[];
    automations: string[];
    plugins: string[];
  };
  warnings: string[];
}

export interface KpackPartnerOverride {
  name?: string;
  roleTitle?: string;
  systemPrompt?: string;
  avatarColor?: string;
}

export interface InstallKpackOptions {
  /** Empty means configure after installing. Existing configurations are retained on updates. */
  teamProvider?: string;
  personalName?: string;
  orgId?: string;
  conflictMode?: KpackConflictMode;
  selectedPartnerKeys?: string[];
  selectedPlaybookKeys?: string[];
  selectedToolSlugs?: string[];
  selectedSkillIds?: string[];
  selectedAutomationKeys?: string[];
  selectedPluginSlugs?: string[];
  /** Explicitly confirmed in the interactive preview. Never derive consent during installation. */
  approvedPluginChanges?: ReadonlyMap<string, string>;
  reviewedArchiveSha256?: string;
  partnerOverrides?: Record<string, KpackPartnerOverride>;
  source?: "cloud" | "file";
  sourceSlug?: string;
  sourceAuthorName?: string;
  originScope?: "public" | "space";
  originServerUrl?: string;
  originSpaceId?: string;
  originSpaceName?: string;
  templateId?: string;
  packSha256?: string;
}

export interface InstallKpackResult {
  start?: PackStart;
  /** Empty if every selected item failed or was skipped. */
  installedRecordId: string;
  templateSlug: string;
  templateTitle: string;
  created: {
    partners: Array<{ id: string; slug: string; name: string; packageKey?: string }>;
    playbooks: Array<{ id: string; title: string }>;
    tools: Array<{ id: string; slug: string; title: string; packageKey?: string }>;
    skills: Array<{ id: string; name: string }>;
    automations: Array<{ id: string; title: string; event?: true; setupRequired?: ScheduleSetupField[] }>;
    plugins: Array<{ slug: string; name: string; version: string; hasConnectors?: boolean }>;
  };
  skipped: string[];
  warnings: string[];
}

export interface InstalledTemplateRecord {
  start?: PackStart;
  id: string;
  source: "cloud" | "file";
  templateSlug: string;
  templateTitle: string;
  templateKind: KpackTemplateKind;
  version: string;
  authorName?: string;
  originScope?: "public" | "space";
  originServerUrl?: string;
  originSpaceId?: string;
  originSpaceName?: string;
  templateId?: string;
  packSha256?: string;
  remixedFrom?: KpackRemixedFromRef;
  installedAt: number;
  /** Previous acquisitions of the same cloud resource, most recent first. */
  previousVersions?: string[];
  previousEntityIds?: InstalledTemplateRecord["entityIds"];
  /** Local package identities for the retained plugin slugs. Never included in shared manifests. */
  pluginInstallIds?: Record<string, string>;
  /** Only the entities created or overwritten by this acquisition. */
  entityIds: {
    partners: string[];
    playbooks: string[];
    tools: string[];
    skills: string[];
    automations: string[];
    plugins?: string[];
  };
}

interface TemplateRemixLedgerV1 {
  version: 1;
  records: InstalledTemplateRecord[];
}

const IGNORED_SKILL_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".git",
  ".env",
  ".env.local",
  "node_modules",
  "__pycache__",
  ".keyline-managed",
  ".keyline-source.json",
  "_meta.json",
]);

const TEXT_EXTENSIONS = new Set([
  ".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".sh", ".zsh",
  ".css", ".html", ".htm", ".svg", ".xml", ".sql", ".csv",
]);

const EXTRA_SECRET_PATTERNS: ReadonlyArray<{
  category: SanitizationFinding["category"];
  pattern: RegExp;
  replacement: string;
}> = [
  {
    category: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    category: "webhook",
    pattern: /https:\/\/(?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook|oapi\.dingtalk\.com\/robot\/send|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send|hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks)\/[^\s"'`)]+/gi,
    replacement: "[REDACTED_WEBHOOK_URL]",
  },
  {
    category: "secret",
    pattern: /\b(?:AKIA[0-9A-Z]{16}|LTAI[0-9A-Za-z]{12,}|sk-ant-[a-zA-Z0-9_-]{16,}|sk-proj-[a-zA-Z0-9_-]{16,}|cli_[a-z0-9]{12,})\b/g,
    replacement: "[REDACTED]",
  },
];

const LOCAL_HOST_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9._-]+(?=\/|\b)/g,
  /\/home\/[A-Za-z0-9._-]+(?=\/|\b)/g,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._ -]+(?=\\|\b)/g,
];

const ELEVATED_SET = new Set<string>(MICRO_TOOL_ELEVATED_PERMISSIONS);

export function slugifyTemplateId(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii.length >= 2) return ascii;
  return `pack-${randomUUID().slice(0, 8)}`;
}

export function sanitizeTextForShare(
  input: string,
  sourceLabel: string,
  findings: SanitizationFinding[],
): { text: string; redactedCount: number } {
  if (!input) return { text: input, redactedCount: 0 };
  let out = input;
  let total = 0;

  for (const rule of EXTRA_SECRET_PATTERNS) {
    let hitCount = 0;
    let firstPreview = "";
    out = out.replace(rule.pattern, (match) => {
      hitCount += 1;
      if (!firstPreview) {
        firstPreview = match.length > 24 ? `${match.slice(0, 10)}…${match.slice(-4)}` : "[REDACTED]";
      }
      return rule.replacement;
    });
    if (hitCount > 0) {
      total += hitCount;
      findings.push({ category: rule.category, sourceLabel, preview: firstPreview, count: hitCount });
    }
  }

  const afterScrub = scrubDiagnosticText(out);
  if (afterScrub !== out) {
    const beforeMarks = (out.match(/\[REDACTED\]/g) || []).length;
    const afterMarks = (afterScrub.match(/\[REDACTED\]/g) || []).length;
    const added = Math.max(1, afterMarks - beforeMarks);
    total += added;
    findings.push({
      category: "secret",
      sourceLabel,
      preview: "疑似密钥 / Token 已自动脱敏",
      count: added,
    });
    out = afterScrub;
  }

  let pathHits = 0;
  let firstPathPreview = "";
  for (const pat of LOCAL_HOST_PATH_PATTERNS) {
    out = out.replace(pat, (match) => {
      pathHits += 1;
      if (!firstPathPreview) firstPathPreview = match;
      return "~";
    });
  }
  if (pathHits > 0) {
    total += pathHits;
    findings.push({
      category: "local_path",
      sourceLabel,
      preview: `${firstPathPreview} → ~`,
      count: pathHits,
    });
  }

  return { text: out, redactedCount: total };
}

// A path in an instruction points to the author's own data. Keep a fillable
// placeholder instead of leaving the file name under a different home folder.
function sanitizeTemplatePrompt(input: string, sourceLabel: string, findings: SanitizationFinding[]) {
  const locations = new Map<string, string>();
  const portable = input.replace(
    /(?:https?:\/\/|file:\/\/|\/(?:Users|home|Volumes|tmp|private|mnt|media)\/|~\/|(?<![a-z])[A-Z]:[\\/])[^\s"'“”‘’`<>，。；！？、)）]+/gi,
    path => {
      if (/^https?:\/\//i.test(path)) return path;
      if (!locations.has(path)) locations.set(path, `{{本机路径${locations.size ? locations.size + 1 : ""}}}`);
      return locations.get(path)!;
    },
  );
  const clean = sanitizeTextForShare(portable, sourceLabel, findings);
  if (locations.size) findings.push({
    category: "local_path", sourceLabel, preview: "本机路径已替换为待填写的变量", count: locations.size,
  });
  return { text: clean.text, redactedCount: clean.redactedCount + locations.size };
}

function readRemixLedger(store: AgentStore): TemplateRemixLedgerV1 {
  const raw = store.workspace.getWorkspaceSettingJson<TemplateRemixLedgerV1>(TEMPLATE_REMIX_LEDGER_SETTING_KEY);
  if (raw && raw.version === 1 && Array.isArray(raw.records)) {
    return raw;
  }
  return { version: 1, records: [] };
}

function writeRemixLedger(store: AgentStore, ledger: TemplateRemixLedgerV1): void {
  store.workspace.setWorkspaceSettingJson(TEMPLATE_REMIX_LEDGER_SETTING_KEY, {
    version: 1,
    records: ledger.records.slice(0, 200),
  });
}

function sameCloudTemplate(a: InstalledTemplateRecord, b: InstalledTemplateRecord): boolean {
  if (a.source !== "cloud" || b.source !== "cloud") return false;
  if ((a.originScope ?? "public") !== (b.originScope ?? "public")) return false;
  if (a.originServerUrl?.replace(/\/+$/, "") !== b.originServerUrl?.replace(/\/+$/, "")) return false;
  if (a.originSpaceId !== b.originSpaceId || (a.originScope === "space" && !a.originSpaceId)) return false;
  // Slugs can be reused after a template is removed. Keep identities from
  // older servers that only supply slugs separate from known template IDs.
  return a.templateId || b.templateId ? a.templateId === b.templateId : a.templateSlug === b.templateSlug;
}

function retainAcquisitionHistory(next: InstalledTemplateRecord, prior: InstalledTemplateRecord): void {
  const versions = new Set([prior.version, ...(prior.previousVersions ?? [])]);
  versions.delete(next.version);
  if (versions.size) next.previousVersions = [...versions].slice(0, 10);

  // A partial install or a renamed copy leaves earlier local items in place.
  // The workspace checks which of these IDs are still available when opening them.
  const previous = (kind: keyof InstalledTemplateRecord["entityIds"]) => {
    const ids = new Set([...(prior.entityIds[kind] ?? []), ...(prior.previousEntityIds?.[kind] ?? [])]);
    for (const id of next.entityIds[kind] ?? []) ids.delete(id);
    return [...ids].slice(0, 50);
  };
  const ids = {
    partners: previous("partners"), playbooks: previous("playbooks"), tools: previous("tools"),
    skills: previous("skills"), automations: previous("automations"), plugins: previous("plugins"),
  };
  if (Object.values(ids).some(items => items.length)) next.previousEntityIds = ids;
  for (const slug of ids.plugins) {
    const id = prior.pluginInstallIds?.[slug];
    if (typeof id === "string") (next.pluginInstallIds ??= {})[slug] = id;
  }
}

function upsertRemixLedgerRecord(store: AgentStore, input: Omit<InstalledTemplateRecord, "id">): string {
  if (!Object.values(input.entityIds).some(items => items.length)) return "";
  const next = { ...input, id: randomUUID() };
  const ledger = readRemixLedger(store);
  const prior = ledger.records.find(r => sameCloudTemplate(r, next));
  if (prior && Object.values(prior.entityIds).some(items => items.length)) retainAcquisitionHistory(next, prior);
  const others = ledger.records.filter(r => !sameCloudTemplate(r, next));
  writeRemixLedger(store, { version: 1, records: [next, ...others] });
  return next.id;
}

export function listInstalledTemplates(store: AgentStore): InstalledTemplateRecord[] {
  return [...readRemixLedger(store).records].sort((a, b) => b.installedAt - a.installedAt);
}

export function findRemixSourceForEntities(
  store: AgentStore,
  selection: {
    agentIds?: string[];
    playbookIds?: string[];
    toolIds?: string[];
    skillIds?: string[];
    scheduleIds?: string[];
    pluginSlugs?: string[];
  },
  pluginRegistry?: KeylinePluginRegistry,
): KpackRemixedFromRef | undefined {
  const records = listInstalledTemplates(store);
  const agentSet = new Set(selection.agentIds ?? []);
  const pbSet = new Set(selection.playbookIds ?? []);
  const toolSet = new Set(selection.toolIds ?? []);
  const skillSet = new Set(selection.skillIds ?? []);
  const scheduleSet = new Set(selection.scheduleIds ?? []);
  const plugins = new Map((selection.pluginSlugs ?? []).map(slug => [slug, pluginRegistry?.getPlugin(slug)]));

  const matches = (record: InstalledTemplateRecord, ids: InstalledTemplateRecord["entityIds"]) =>
    ids.partners.some(id => agentSet.has(id))
    || ids.playbooks.some(id => pbSet.has(id))
    || ids.tools.some(id => toolSet.has(id))
    || ids.skills.some(id => skillSet.has(id))
    || ids.automations?.some(id => scheduleSet.has(id))
    || ids.plugins?.some(slug => {
      const plugin = plugins.get(slug);
      return plugin && matchesPluginAcquisition(record, plugin);
    });
  const current = records.find(rec => matches(rec, rec.entityIds));
  const rec = current ?? records.find(rec => rec.previousEntityIds && matches(rec, rec.previousEntityIds));
  if (!rec) return undefined;
  return {
    slug: rec.templateSlug,
    title: rec.templateTitle,
    ...(rec.authorName ? { authorName: rec.authorName } : {}),
    // Earlier copies cannot be attributed to a particular version with certainty.
    ...(current ? { version: current.version } : {}),
  };
}

function collectSkillFilesForPack(
  skill: AgentSkill,
  findings: SanitizationFinding[],
): { entries: ZipWriteEntry[]; fileCount: number; hasScripts: boolean; redactedCount: number } {
  const entries: ZipWriteEntry[] = [];
  let hasScripts = false;
  let redactedCount = 0;
  const basePrefix = `skills/${skill.id}`;

  if (skill.packageDir && existsSync(skill.packageDir)) {
    const walk = (dir: string) => {
      for (const dirent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (IGNORED_SKILL_FILES.has(dirent.name) || dirent.name.startsWith(".env")) continue;
        const full = join(dir, dirent.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(full);
          continue;
        }
        if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
        const rel = relative(skill.packageDir!, full).split(sep).join("/");
        const lowerRel = rel.toLowerCase();
        if (lowerRel.startsWith("scripts/") || lowerRel.startsWith("bin/")) {
          hasScripts = true;
        }
        const ext = extname(dirent.name).toLowerCase();
        let data: Buffer;
        if (TEXT_EXTENSIONS.has(ext) || dirent.name.toLowerCase() === "skill.md") {
          const rawText = readFileSync(full, "utf8");
          const clean = sanitizeTextForShare(rawText, `技能 ${skill.name} (${rel})`, findings);
          redactedCount += clean.redactedCount;
          data = Buffer.from(clean.text, "utf8");
        } else {
          data = readFileSync(full);
        }
        entries.push({
          name: `${basePrefix}/${rel}`,
          data,
          mode: (st.mode & 0o111) ? 0o755 : 0o644,
        });
      }
    };
    walk(skill.packageDir);
  }

  if (entries.length === 0) {
    const clean = sanitizeTextForShare(skill.instructions || "", `技能 ${skill.name} (SKILL.md)`, findings);
    redactedCount += clean.redactedCount;
    const frontmatter = `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description || "")}\n---\n\n${clean.text}\n`;
    entries.push({
      name: `${basePrefix}/SKILL.md`,
      data: Buffer.from(frontmatter, "utf8"),
      mode: 0o644,
    });
  }

  return { entries, fileCount: entries.length, hasScripts, redactedCount };
}

function inferProviderPreset(store: AgentStore, runtimeProviderId?: string): string | undefined {
  if (!runtimeProviderId) return undefined;
  try {
    const provider = store.workspace.listProviders().find((p) => p.id === runtimeProviderId);
    return provider?.preset || provider?.name || undefined;
  } catch {
    return undefined;
  }
}

const PLUGIN_ELEVATED_PERM_SET = new Set<string>(KEYLINE_PLUGIN_ELEVATED_PERMISSIONS);
const DATA_IMAGE_ICON_RE = /^data:image\/(svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_ICON_DATA_URL_LEN = 65_536;

function normalizeMarketplaceIcon(raw?: string): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("data:image/")) {
    if (trimmed.length > MAX_ICON_DATA_URL_LEN || !DATA_IMAGE_ICON_RE.test(trimmed)) {
      return undefined;
    }
    if (trimmed.startsWith("data:image/svg+xml;base64,")) {
      try {
        const svgText = Buffer.from(trimmed.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8");
        if (/<script\b|javascript:|on[a-z]+\s*=/i.test(svgText)) {
          return undefined;
        }
      } catch {
        return undefined;
      }
    }
    return trimmed;
  }
  return trimmed.slice(0, 32);
}

function summarizePluginContributions(summary: KeylinePluginImportPreview["contributionSummary"]): string[] {
  const parts: string[] = [];
  if (summary.connectors > 0) parts.push(`外部连接器 ×${summary.connectors}`);
  if (summary.workspacePanels > 0) parts.push(`工作台面板 ×${summary.workspacePanels}`);
  if (summary.executionBackends > 0) parts.push(`执行后端 ×${summary.executionBackends}`);
  if (summary.workspaceHooks > 0) parts.push(`工作区钩子 ×${summary.workspaceHooks}`);
  if (summary.projectSettings > 0) parts.push(`项目设置 ×${summary.projectSettings}`);
  if (summary.contextActions > 0) parts.push(`快捷动作 ×${summary.contextActions}`);
  if (summary.statusBadges > 0) parts.push(`状态徽章 ×${summary.statusBadges}`);
  if (summary.agentTools > 0) parts.push(`Agent 工具 ×${summary.agentTools}`);
  if (summary.microTools > 0) parts.push(`小工具 ×${summary.microTools}`);
  return parts;
}

function mapPluginCategoryToKpackCategory(raw?: string): KpackCategory {
  const val = (raw || "").trim().toLowerCase();
  if (!val) return "other";
  if (["engineering", "product", "writing", "research", "ops", "design", "personal", "other"].includes(val)) {
    return val as KpackCategory;
  }
  if (/研发|工程|开发|终端|代码|git|worktree|dev|terminal|ide|remote|ssh|docker/.test(val)) return "engineering";
  if (/通讯|协作|产品|消息|微信|飞书|chat|im|collab|connector/.test(val)) return "product";
  if (/运维|自动化|部署|监控|ops|infra|automation/.test(val)) return "ops";
  if (/调研|分析|搜索|数据|research|data|analytics/.test(val)) return "research";
  if (/设计|视觉|ui|design|image|media/.test(val)) return "design";
  if (/写作|文档|内容|笔记|writing|note|doc/.test(val)) return "writing";
  if (/效率|个人|日程|待办|personal|productivity/.test(val)) return "personal";
  return "other";
}

function inspectPluginArchiveBuffer(
  archiveBuf: Buffer,
  pluginRegistry?: KeylinePluginRegistry,
  purpose: "install" | "publish" = "install",
): KeylinePluginImportPreview {
  if (pluginRegistry) {
    return pluginRegistry.inspectImport({ archiveBuffer: archiveBuf }, purpose);
  }
  if (!isZipBuffer(archiveBuf)) {
    throw new Error("无效的 .kplugin 文件：不是合法的 ZIP 归档格式。");
  }
  const entries = extractZipArchive(archiveBuf, {
    maxFiles: 1024,
    maxTotalBytes: 96 * 1024 * 1024,
    maxSingleFileBytes: 48 * 1024 * 1024,
  });
  const manifestEntry = entries.find((e) => e.name === KEYLINE_PLUGIN_MANIFEST_FILE);
  if (!manifestEntry) {
    throw new Error(`插件包缺少 ${KEYLINE_PLUGIN_MANIFEST_FILE}。`);
  }
  const manifest: KeylinePluginManifest = validateKeylinePluginManifest(
    JSON.parse(manifestEntry.data.toString("utf8")),
  );
  verifyProviderPackage(manifest.slug, manifest.contributes.provider?.id, entries);
  const checksumEntry = entries.find((e) => e.name === KTOOL_CHECKSUMS_FILE);
  let checksumVerified = false;
  if (checksumEntry) {
    const parsed = JSON.parse(checksumEntry.data.toString("utf8")) as KtoolChecksumsV1;
    if (parsed.algorithm === "sha256" && parsed.files && typeof parsed.files === "object") {
      const entryMap = new Map(entries.map((e) => [e.name, e.data]));
      for (const [fileName, expected] of Object.entries(parsed.files)) {
        const data = entryMap.get(fileName);
        if (!data || sha256Hex(data) !== expected) {
          throw new Error(`插件包完整性校验失败：${fileName} 哈希不匹配。`);
        }
      }
      checksumVerified = true;
    }
  }
  const c = manifest.contributes;
  const totalBytes = entries.reduce((acc, e) => acc + e.data.byteLength, 0);
  return {
    format: "kplugin-zip-v1",
    pluginSchema: manifest.schemaVersion,
    ...(c.provider ? { connectorProvider: 1 as const } : {}),
    ...(manifest.runtime.startOnEnable ? { startOnEnable: true } : {}),
    slug: manifest.slug,
    name: manifest.name,
    shortName: manifest.shortName?.trim() || manifest.name,
    version: manifest.version,
    ...(manifest.author ? { author: manifest.author } : {}),
    category: manifest.category,
    tagline: manifest.tagline,
    runtimeMode: manifest.runtime.mode,
    permissions: manifest.runtime.permissions,
    elevatedPermissions: manifest.runtime.permissions.filter((p) => PLUGIN_ELEVATED_PERM_SET.has(p)),
    ...(manifest.os ? { os: manifest.os } : {}),
    ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
    ...(manifest.engines?.keyline ? { enginesKeyline: manifest.engines.keyline } : {}),
    riskLevel: manifest.riskLevel,
    ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
    contributionSummary: {
      connectors: c.provider ? 1 : c.connectors?.length ?? 0,
      workspaceHooks: c.workspaceHooks?.length ?? 0,
      projectSettings: c.projectSettings?.length ?? 0,
      statusBadges: c.statusBadges?.length ?? 0,
      workspacePanels: c.workspacePanels?.length ?? 0,
      contextActions: c.contextActions?.length ?? 0,
      executionBackends: c.executionBackends?.length ?? 0,
      agentTools: c.agentTools?.length ?? 0,
      microTools: c.microTools?.length ?? 0,
    },
    supportsSidecar: Boolean(manifest.runtime.sidecar),
    ...(manifest.runtime.sidecar ? {
      sidecarCommand: manifest.runtime.sidecar.command,
      sidecarDetached: Boolean(manifest.runtime.sidecar.detached),
    } : {}),
    ...(manifest.runtime.sidecar?.install ? {
      sidecarInstallManager: manifest.runtime.sidecar.install.manager,
      sidecarInstallPackage: manifest.runtime.sidecar.install.packageName,
    } : {}),
    fileCount: entries.length,
    totalBytes,
    hasChecksums: Boolean(checksumEntry),
    checksumVerified,
    isUpgrade: false,
  };
}

function buildPluginRefEntryFromPreview(
  preview: KeylinePluginImportPreview,
  archivePath?: string,
): KpackPluginRefEntry {
  return {
    slug: preview.slug,
    name: preview.name,
    tagline: preview.tagline,
    version: preview.version,
    ...(archivePath ? { archivePath } : {}),
    permissions: [...preview.permissions],
    hasSidecar: preview.supportsSidecar,
    runtimeMode: preview.runtimeMode,
    ...(preview.sidecarCommand ? { sidecarCommand: preview.sidecarCommand } : {}),
    ...(preview.sidecarInstallPackage ? { sidecarInstallPackage: preview.sidecarInstallPackage } : {}),
    riskLevel: preview.riskLevel,
    ...(preview.riskNotice ? { riskNotice: preview.riskNotice } : {}),
    ...(preview.os?.length ? { os: [...preview.os] } : {}),
    ...(preview.minAppVersion ? { minAppVersion: preview.minAppVersion } : {}),
    contributesSummary: summarizePluginContributions(preview.contributionSummary),
  };
}

function isNativeKpluginArchive(archiveBuf: Buffer): boolean {
  if (!isZipBuffer(archiveBuf)) return false;
  try {
    const entries = extractZipArchive(archiveBuf, {
      maxFiles: 1024,
      maxTotalBytes: 96 * 1024 * 1024,
      maxSingleFileBytes: 48 * 1024 * 1024,
    });
    const manifestEntry = entries.find((e) => e.name === KEYLINE_PLUGIN_MANIFEST_FILE);
    if (!manifestEntry) return false;
    const raw = JSON.parse(manifestEntry.data.toString("utf8")) as { format?: unknown; kind?: unknown };
    return raw.format !== KPACK_FORMAT_V1 && raw.kind === "plugin";
  } catch {
    return false;
  }
}

interface ResolvedPluginPackItem {
  slug: string;
  archiveBuf: Buffer;
  preview: KeylinePluginImportPreview;
  fromRegistry: boolean;
}

function resolvePluginsForPack(
  input: KpackPackSelectionInput,
  pluginRegistry: KeylinePluginRegistry | undefined,
  warnings: string[],
): ResolvedPluginPackItem[] {
  const items: ResolvedPluginPackItem[] = [];
  const seen = new Set<string>();

  if (typeof input.pluginArchiveBase64 === "string" && input.pluginArchiveBase64.trim()) {
    const cleaned = input.pluginArchiveBase64.replace(/^data:[^;]+;base64,/, "").trim();
    const archiveBuf = Buffer.from(cleaned, "base64");
    const preview = inspectPluginArchiveBuffer(archiveBuf, pluginRegistry, "publish");
    seen.add(preview.slug.toLowerCase());
    items.push({ slug: preview.slug, archiveBuf, preview, fromRegistry: false });
  }

  for (const rawSlug of input.pluginSlugs ?? []) {
    const slug = rawSlug.trim();
    if (!slug || seen.has(slug.toLowerCase())) continue;
    if (!pluginRegistry) {
      warnings.push(`能力插件「${slug}」缺少插件宿主上下文，已跳过。`);
      continue;
    }
    try {
      const exported = pluginRegistry.exportPluginArchive(slug);
      const preview = inspectPluginArchiveBuffer(exported.archive, pluginRegistry, "publish");
      seen.add(preview.slug.toLowerCase());
      items.push({ slug: preview.slug, archiveBuf: exported.archive, preview, fromRegistry: true });
    } catch (err) {
      warnings.push(`能力插件「${slug}」导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return items;
}

function inferTemplateKind(counts: KpackCounts): KpackTemplateKind {
  const pluginCount = counts.plugins ?? 0;
  const nonZeroTypes = [
    counts.partners > 0 ? "partner" : null,
    counts.playbooks > 0 ? "playbook" : null,
    counts.tools > 0 ? "tool" : null,
    counts.skills > 0 ? "skill" : null,
    pluginCount > 0 ? "plugin" : null,
  ].filter(Boolean) as KpackTemplateKind[];

  if (nonZeroTypes.length === 1 && counts.automations === 0) {
    const only = nonZeroTypes[0]!;
    if (
      (only === "partner" && counts.partners === 1)
      || (only === "playbook" && counts.playbooks === 1)
      || (only === "tool" && counts.tools === 1)
      || (only === "skill" && counts.skills === 1)
      || (only === "plugin" && pluginCount === 1)
    ) {
      return only;
    }
  }
  return "bundle";
}

const SETUP_LABELS: Record<ScheduleSetupField, string> = {
  agent: "执行伙伴", project: "项目", tool: "小工具", input: "工具输入", shortcut: "指令或变量",
  notification: "通知对象", time: "执行时间",
};

function setupWarning(title: string, fields: ScheduleSetupField[]) {
  return `自动化「${title}」需在本机配置${fields.map(key => SETUP_LABELS[key]).join("、")}，保存后才能执行。`;
}

// Share local wall time, not the sender's time zone or their next execution date.
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function portableScheduleTime(schedule: TaskSchedule) {
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: schedule.timeZone, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit",
  });
  const parts = Object.fromEntries(clock.formatToParts(schedule.startsAt).map(p => [p.type, p.value]));
  return {
    localTime: `${parts.hour}:${parts.minute}`,
    ...(schedule.cadence === "weekly" ? { weekday: WEEKDAYS.indexOf(parts.weekday!) } : {}),
  };
}

function importedScheduleStart(auto: KpackAutomationDraftEntry, timeZone: string, pending: Set<ScheduleSetupField>) {
  const now = Date.now();
  if (!auto.localTime || !/^([01]\d|2[0-3]):[0-5]\d$/.test(auto.localTime)) {
    pending.add("time");
    return now + 24 * 60 * 60 * 1000;
  }
  const [hour, minute] = auto.localTime.split(":").map(Number);
  const anchor = new Date(now);
  anchor.setHours(auto.cadence === "hourly" ? anchor.getHours() : hour!, minute!, 0, 0);
  if (auto.cadence === "weekly") {
    const day = auto.weekday;
    if (day !== undefined && Number.isInteger(day) && day >= 0 && day <= 6) {
      anchor.setDate(anchor.getDate() + (day - anchor.getDay() + 7) % 7);
    } else pending.add("time");
  }
  if (auto.cadence === "once") {
    pending.add("time");
    if (anchor.getTime() <= now) anchor.setDate(anchor.getDate() + 1);
  }
  return computeScheduleOccurrences({ startsAt: anchor.getTime(), cadence: auto.cadence, timeZone }, now).nextAt
    ?? anchor.getTime();
}

// Build examples exclusively from the sanitized rule. Never sample the sender's
// actual source, call a tool, or run archive-supplied regular expressions here.
function eventExamples(event: PortableFlow): NonNullable<PortableFlow["examples"]> {
  const predicates = event.fieldPredicates ?? [];
  const extension = event.extensions?.[0]?.replace(/^\./, "");
  const title = event.sourceKind === "folder" ? "example." + (extension || "csv")
    : event.sourceKind === "web_url" ? "Page update" : "Record 001";
  if (event.textPattern || event.excludePattern || predicates.length > 12
    || predicates.some(p => p.op === "regex" || p.field.length > 80 || p.field.includes(".")
      || ["sourceKind", "title", "id", "fields", "summary", "eventType", "url", "payload"].includes(p.field))) {
    return [{ title, fields: {} }];
  }
  const values = predicates.map(p => {
    const value = String(p.value ?? "");
    switch (p.op) {
      case "empty": return "";
      case "not_empty": return "A";
      case "gt": return String(Number(value) + 1);
      case "lt": return String(Number(value) - 1);
      case "in": return value.split(/[,，|]/)[0]!.trim();
      case "not_in": case "not_contains": case "neq": return value === "A" ? "B" : "A";
      default: return value;
    }
  });
  if (values.some(v => v.length > 120)) return [{ title, fields: {} }];
  const fields = Object.fromEntries(predicates.map((p, i) => [p.field, values[i]!]));
  const sample = (data: Record<string, string>) => {
    const { matched } = evaluateSignalFilter({
      id: "example", sourceKind: event.sourceKind, sourceId: "example", entityKey: "example",
      fingerprint: "example", eventType: "created", title, payload: { fields: data }, occurredAt: 0,
    }, { fieldPredicates: predicates });
    return { title, fields: data, matches: matched };
  };
  const first = sample(fields);
  for (const p of predicates) {
    const opposite = p.op === "neq" || p.op === "not_in" || p.op === "not_contains"
      ? String(p.value ?? "").split(/[,，|]/)[0]! : p.op === "empty" ? "A" : p.op === "lt" || p.op === "gt" ? String(p.value) : "";
    if (opposite.length > 120) continue;
    const second = sample({ ...fields, [p.field]: opposite });
    if (second.matches !== first.matches) return [first, second];
  }
  return [first];
}

function portableEvents(resolved: ReturnType<typeof resolveAssetsForPack>, findings: SanitizationFinding[], partnerKeys = new Map<string, string>()) {
  let count = 0;
  const entries = resolved.events.map((flow, idx) => {
    const label = '事件规则 ' + (idx + 1);
    const local = [flow.id, flow.projectId, flow.orgId,
      ...["urlOrToken", "endpointId", "viewId", "tableId", "folderPath", "url", "toolId"].map(k => Reflect.get(flow.source, k)),
      ...["ownerAgentId", "projectId", "toolId"].map(k => Reflect.get(flow.target, k)),
    ].filter((v): v is string => typeof v === "string" && v.length >= 4);
    return exportPortableFlow(flow, 'event-' + (idx + 1), input => {
      let safe = input.replace(/https?:\/\/[^\s"'<>,，。]+/gi, "{{来源地址}}");
      for (const id of local) safe = safe.replaceAll(id, "{{本机配置}}");
      if (safe !== input) {
        count++;
        findings.push({category:"local_path", sourceLabel: label, preview:"已移除本机来源或标识", count: 1});
      }
      const cleaned = sanitizeTemplatePrompt(safe, label, findings);
      count += cleaned.redactedCount;
      return cleaned.text;
    }, partnerKeys, resolved.tools);
  });
  return {entries, count};
}

function resolveAssetsForPack(store: AgentStore, input: KpackPackSelectionInput) {
  const allAgents = store.workspace.listAgents(false);
  const allPlaybooks = store.workspace.listQuickActions();
  const allTools = store.workspace.listTools();
  const allSkills = store.skills.list();
  const allSchedules = store.background.schedules();

  const agentById = new Map(allAgents.map((a) => [a.id, a]));
  const playbookById = new Map(allPlaybooks.map((p) => [p.id, p]));
  const toolById = new Map(allTools.map((t) => [t.id, t]));
  const toolBySlug = new Map(allTools.map((t) => [t.slug, t]));
  const skillById = new Map(allSkills.map((s) => [s.id, s]));
  const scheduleById = new Map(allSchedules.map((s) => [s.id, s]));

  const agentIds = new Set((input.agentIds ?? []).filter((id) => agentById.has(id)));
  const playbookIds = new Set((input.playbookIds ?? []).filter((id) => playbookById.has(id)));
  const toolIds = new Set((input.toolIds ?? []).filter((id) => toolById.has(id)));
  const skillIds = new Set((input.skillIds ?? []).filter((id) => skillById.has(id)));
  const scheduleIds = new Set((input.scheduleIds ?? []).filter((id) => scheduleById.has(id)));

  const activeOrgId = store.workspace.getActiveOrganizationId();
  const events = [...new Set(input.scheduleIds ?? [])].flatMap(id => {
    if (scheduleIds.has(id)) return [];
    const event = store.signalFlows.getFlow(id);
    if (!event) return [];
    if ((event.orgId && activeOrgId && event.orgId !== activeOrgId) || !canShareFlow(event)) {
      throw new Error("此事件规则不支持分享，请重新选择。");
    }
    return [event];
  });

  const linkedAgentIds = new Set<string>();
  const linkedPlaybookIds = new Set<string>();
  const linkedToolIds = new Set<string>();
  const linkedSkillIds = new Set<string>();
  const linkedScheduleIds = new Set<string>();

  function collectPartnerCapabilities(agentId: string) {
    const agent = agentById.get(agentId)!;
    for (const sid of agent.skillIds ?? []) {
      const sk = skillById.get(sid);
      if (sk && sk.source === "custom" && !skillIds.has(sk.id)) {
        linkedSkillIds.add(sk.id);
      }
    }
    for (const extId of agent.extensionIds ?? []) {
      const t = toolById.get(extId) ?? toolBySlug.get(extId);
      if (t && t.sourceKind !== "builtin" && !toolIds.has(t.id)) {
        linkedToolIds.add(t.id);
      }
    }
  }

  const scheduleOwners = new Set([...scheduleIds].map(id => scheduleById.get(id)?.targetAgentId));
  for (const {source, target, orgId} of events) {
    if (target.kind === "create_matter" || target.kind === "wake_or_create_matter") {
      const owner = target.ownerAgentId && agentById.get(target.ownerAgentId);
      if (owner && (!orgId || owner.orgId === orgId)) {
        scheduleOwners.add(owner.id);
        if (!agentIds.has(owner.id)) linkedAgentIds.add(owner.id);
        collectPartnerCapabilities(owner.id);
      }
    }
    for (const ref of [source, target]) {
      if (!("toolId" in ref)) continue;
      const tool = toolById.get(ref.toolId) ?? toolBySlug.get(ref.toolId);
      if (tool && tool.sourceKind !== "builtin" && !toolIds.has(tool.id)) linkedToolIds.add(tool.id);
    }
  }
  for (const agentId of agentIds) {
    collectPartnerCapabilities(agentId);
    // Adding a schedule's partner should not offer that person's unrelated work on the next preflight.
    if (scheduleOwners.has(agentId)) continue;
    for (const pb of allPlaybooks) {
      if (!pb.isBuiltin && pb.agentId === agentId && !playbookIds.has(pb.id)) {
        linkedPlaybookIds.add(pb.id);
      }
    }
    for (const sch of allSchedules) {
      if (sch.targetAgentId === agentId && !scheduleIds.has(sch.id)) {
        linkedScheduleIds.add(sch.id);
      }
    }
  }

  // A standalone schedule may use a tool or shortcut not pinned to its partner.
  // Only include the scheduled partner, not that partner's unrelated schedules.
  for (const id of [...scheduleIds, ...linkedScheduleIds]) {
    const sch = scheduleById.get(id)!;
    const partner = sch.targetAgentId ? agentById.get(sch.targetAgentId) : undefined;
    if (partner && !agentIds.has(partner.id) && !linkedAgentIds.has(partner.id)
      && (!sch.orgId || partner.orgId === sch.orgId)) {
      linkedAgentIds.add(partner.id);
      collectPartnerCapabilities(partner.id);
    }
    const tool = sch.toolId ? toolById.get(sch.toolId) ?? toolBySlug.get(sch.toolId) : undefined;
    if (tool && tool.sourceKind !== "builtin" && !toolIds.has(tool.id)) linkedToolIds.add(tool.id);
    const shortcut = sch.playbookId ? playbookById.get(sch.playbookId) : undefined;
    if (shortcut && !shortcut.isBuiltin && !playbookIds.has(shortcut.id)) linkedPlaybookIds.add(shortcut.id);
  }

  if (input.includeLinkedDependencies) {
    for (const id of linkedAgentIds) agentIds.add(id);
    for (const id of linkedSkillIds) skillIds.add(id);
    for (const id of linkedToolIds) toolIds.add(id);
    for (const id of linkedPlaybookIds) playbookIds.add(id);
    for (const id of linkedScheduleIds) scheduleIds.add(id);
  }

  const warnings: string[] = [];
  const partners = [...agentIds].map((id) => agentById.get(id)!);
  const playbooks = [...playbookIds].map((id) => playbookById.get(id)!);
  const tools = [...toolIds]
    .map((id) => toolById.get(id)!)
    .filter((t) => {
      if (t.sourceKind === "builtin") {
        warnings.push(`内置工具「${t.title}」已由所有 Keyline 客户端自带，将跳过导出源码包。`);
        return false;
      }
      if (!t.packageDir || !existsSync(t.packageDir)) {
        warnings.push(`小工具「${t.title}」缺少本地包目录，已跳过。`);
        return false;
      }
      return true;
    });
  const skills = [...skillIds]
    .map((id) => skillById.get(id)!)
    .filter((s) => {
      if (s.source === "builtin") {
        warnings.push(`内置技能「${s.name}」已由 Keyline 自带，将仅保留绑定引用。`);
        return false;
      }
      return true;
    });
  const schedules = [...scheduleIds].map((id) => scheduleById.get(id)!);
  const scheduleLinks = new Map<string, { toolSlug?: string; setupRequired: ScheduleSetupField[] }>();
  for (const sch of schedules) {
    const pending = new Set(sch.setupRequired);
    const tool = sch.toolId ? toolById.get(sch.toolId) ?? toolBySlug.get(sch.toolId) : undefined;
    const toolSlug = tool && (tool.sourceKind === "builtin" || tools.includes(tool)) ? tool.slug : undefined;
    const shortcut = sch.playbookId ? playbookById.get(sch.playbookId) : undefined;
    if (sch.targetAgentId && !agentIds.has(sch.targetAgentId)) pending.add("agent");
    if (sch.projectId) pending.add("project");
    if (sch.toolId && !toolSlug) pending.add("tool");
    if (sch.toolInputJson?.trim() && sch.toolInputJson.trim() !== "{}") pending.add("input");
    if (sch.playbookId && !playbookIds.has(sch.playbookId)) pending.add("shortcut");
    if (sch.notifyConnectorBindingId || sch.notifyExternalChatId) pending.add("notification");
    if (sch.cadence === "once") pending.add("time");
    const prompt = sch.useSavedPrompt ? sch.text : [sch.text, shortcut?.promptTemplate].join("\n");
    const vars = scheduleVariableIssues(prompt, {}, Boolean(toolSlug));
    if (vars.missing.length || sanitizeTemplatePrompt(prompt, "", []).redactedCount) pending.add("shortcut");
    if (vars.needsTool) pending.add("tool");
    const setupRequired = [...pending];
    scheduleLinks.set(sch.id, { toolSlug, setupRequired });
    if (pending.size) warnings.push(setupWarning(sch.title, setupRequired));
  }

  return {
    partners,
    playbooks,
    tools,
    skills,
    schedules,
    events,
    scheduleLinks,
    linkedSuggestions: {
      agentIds: [...linkedAgentIds],
      playbookIds: [...linkedPlaybookIds],
      toolIds: [...linkedToolIds],
      skillIds: [...linkedSkillIds],
      scheduleIds: [...linkedScheduleIds],
    },
    warnings,
    allToolsById: toolById,
    allSkillsById: skillById,
  };
}

export function buildPackDraftPreflight(
  store: AgentStore,
  input: KpackPackSelectionInput,
  pluginRegistry?: KeylinePluginRegistry,
): KpackPreflightResult {
  const resolved = resolveAssetsForPack(store, input);
  const resolvedPlugins = resolvePluginsForPack(input, pluginRegistry, resolved.warnings);
  const findings: SanitizationFinding[] = [];
  let totalRedacted = 0;

  for (const p of resolved.partners) {
    totalRedacted += sanitizeTextForShare(p.description || "", `伙伴 ${p.name} 简介`, findings).redactedCount;
    totalRedacted += sanitizeTextForShare(p.systemPrompt || "", `伙伴 ${p.name} 提示词`, findings).redactedCount;
  }
  for (const pb of resolved.playbooks) {
    totalRedacted += sanitizeTextForShare(pb.description || "", `快捷指令 ${pb.title} 简介`, findings).redactedCount;
    totalRedacted += sanitizeTemplatePrompt(pb.promptTemplate || "", `快捷指令 ${pb.title} 模板`, findings).redactedCount;
  }
  const eventPreview = portableEvents(resolved, findings);
  totalRedacted += eventPreview.count;
  for (const sch of resolved.schedules) {
    totalRedacted += sanitizeTemplatePrompt(sch.text || "", `自动化 ${sch.title} 指令`, findings).redactedCount;
    totalRedacted += sanitizeTextForShare(sch.title, "自动化标题", findings).redactedCount;
  }

  let hasMicroToolScripts = false;
  let hasSkillScripts = false;
  let hasPluginDaemon = false;
  let hasPluginSidecar = false;
  const elevatedPerms = new Set<string>();
  const pluginPerms = new Set<string>();
  const toolExecCommands = new Set<string>();
  const pluginPreviews: Record<string, KeylinePluginImportPreview> = {};

  for (const pl of resolvedPlugins) {
    pluginPreviews[pl.slug] = pl.preview;
    if (pl.preview.runtimeMode === "daemon") hasPluginDaemon = true;
    if (pl.preview.supportsSidecar) hasPluginSidecar = true;
    if (pl.preview.sidecarCommand) toolExecCommands.add(pl.preview.sidecarCommand);
    for (const perm of pl.preview.permissions) pluginPerms.add(perm);
  }

  for (const tool of resolved.tools) {
    for (const perm of tool.permissions ?? []) {
      if (ELEVATED_SET.has(perm)) elevatedPerms.add(perm);
    }
    try {
      const exported = exportMicroToolPackage(tool);
      const preview = inspectMicroToolImport(
        { kind: "archive", data: Buffer.from(exported.archiveBase64, "base64") },
        [],
      );
      if ((preview.exec?.scripts?.length ?? 0) > 0 || (preview.exec?.commands?.length ?? 0) > 0) {
        hasMicroToolScripts = true;
      }
      for (const cmd of preview.exec?.commands ?? []) toolExecCommands.add(cmd);
    } catch {
      resolved.warnings.push(`小工具「${tool.title}」导出预检异常，请检查其包结构。`);
    }
  }

  for (const sk of resolved.skills) {
    const collected = collectSkillFilesForPack(sk, findings);
    totalRedacted += collected.redactedCount;
    if (collected.hasScripts) hasSkillScripts = true;
  }

  const counts: KpackCounts = {
    partners: resolved.partners.length,
    playbooks: resolved.playbooks.length,
    tools: resolved.tools.length,
    skills: resolved.skills.length,
    automations: resolved.schedules.length + resolved.events.length,
    ...(resolvedPlugins.length > 0 ? { plugins: resolvedPlugins.length } : {}),
  };

  const suggestedKind = inferTemplateKind(counts);
  const isStandalonePlugin =
    resolvedPlugins.length === 1
    && counts.partners === 0
    && counts.playbooks === 0
    && counts.tools === 0
    && counts.skills === 0
    && counts.automations === 0;

  const firstPlugin = resolvedPlugins[0]?.preview;
  const focusSchedule = !firstPlugin && counts.automations === 1 ? resolved.schedules[0] ?? eventPreview.entries[0] : undefined;
  const firstTitle =
    firstPlugin?.name
    || focusSchedule?.title
    || resolved.partners[0]?.name
    || resolved.playbooks[0]?.title
    || resolved.tools[0]?.title
    || resolved.skills[0]?.name
    || resolved.schedules[0]?.title
    || eventPreview.entries[0]?.title
    || "我的 Keyline 套件";
  const suggestedTitle =
    suggestedKind === "bundle" && !focusSchedule && (counts.partners + counts.playbooks + counts.tools + counts.skills + (counts.plugins ?? 0)) > 1
      ? `${firstTitle} 套件`
      : firstTitle;
  const suggestedSummary =
    firstPlugin?.tagline
    || (counts.automations ? [
      `${counts.automations} 个${resolved.events.length ? "自动化规则" : "定时任务"}`,
      counts.partners && `${counts.partners} 个伙伴`,
      counts.playbooks && `${counts.playbooks} 条指令`,
      counts.tools && `${counts.tools} 个小工具`,
      counts.skills && `${counts.skills} 项技能`,
    ].filter(Boolean).join("、") + (resolved.events.length ? "，导入后暂停，需配置本机来源" : "，定时任务导入后暂停") : "")
    || resolved.partners[0]?.description
    || resolved.playbooks[0]?.description
    || resolved.tools[0]?.description
    || resolved.skills[0]?.description
    || `包含 ${counts.partners} 个伙伴、${counts.playbooks} 条指令、${counts.tools} 个小工具、${counts.skills} 项技能`;

  const detectedRemixedFrom = findRemixSourceForEntities(store, {
    agentIds: resolved.partners.map((p) => p.id),
    playbookIds: resolved.playbooks.map((p) => p.id),
    toolIds: resolved.tools.map((t) => t.id),
    skillIds: resolved.skills.map((s) => s.id),
    scheduleIds: [...resolved.schedules, ...resolved.events].map((s) => s.id),
    pluginSlugs: resolvedPlugins.filter(p => p.fromRegistry).map(p => p.slug),
  }, pluginRegistry);

  return {
    suggestedKind,
    suggestedTitle: suggestedTitle.slice(0, 80),
    suggestedSlug: slugifyTemplateId(
      firstPlugin?.slug || resolved.tools[0]?.slug || resolved.skills[0]?.id || resolved.partners[0]?.slug || suggestedTitle,
    ),
    suggestedSummary: suggestedSummary.slice(0, 300),
    suggestedCategory: firstPlugin ? mapPluginCategoryToKpackCategory(firstPlugin.category) : counts.automations ? "ops" : "engineering",
    ...(firstPlugin?.version ? { suggestedVersion: firstPlugin.version } : {}),
    ...(firstPlugin?.iconDataUrl ? { suggestedIcon: firstPlugin.iconDataUrl } : {}),
    isStandalonePlugin,
    ...(detectedRemixedFrom ? { detectedRemixedFrom } : {}),
    resolvedSelection: {
      agentIds: resolved.partners.map((p) => p.id),
      playbookIds: resolved.playbooks.map((p) => p.id),
      toolIds: resolved.tools.map((t) => t.id),
      skillIds: resolved.skills.map((s) => s.id),
      scheduleIds: [...resolved.schedules, ...resolved.events].map((s) => s.id),
      ...(resolvedPlugins.length > 0 ? { pluginSlugs: resolvedPlugins.map((p) => p.slug) } : {}),
    },
    linkedSuggestions: resolved.linkedSuggestions,
    counts,
    securitySummary: {
      hasMicroToolScripts,
      hasSkillScripts,
      ...(hasPluginDaemon ? { hasPluginDaemon: true } : {}),
      ...(hasPluginSidecar ? { hasPluginSidecar: true } : {}),
      elevatedToolPermissions: [...elevatedPerms],
      ...(pluginPerms.size > 0 ? { pluginPermissions: [...pluginPerms] } : {}),
      toolExecCommands: [...toolExecCommands],
      sanitizationApplied: true,
      redactedCount: totalRedacted,
    },
    ...(resolvedPlugins.length > 0 ? { pluginPreviews } : {}),
    sanitization: {
      clean: totalRedacted === 0,
      redactedCount: totalRedacted,
      findings,
      guaranteedExcluded: [
        "系统钥匙串与小工具密钥（ctx.secrets）",
        "个人长期记忆、聊天记录与项目私有文件",
        "外部连接器凭据（飞书 / 微信 / GitHub Token 等）",
        "本机绝对路径中的用户名目录已自动替换为 ~",
      ],
    },
    warnings: resolved.warnings,
  };
}

export function exportKpackArchive(
  store: AgentStore,
  options: ExportKpackOptions,
  pluginRegistry?: KeylinePluginRegistry,
): ExportKpackResult {
  const resolved = resolveAssetsForPack(store, options);
  const resolvedPlugins = resolvePluginsForPack(options, pluginRegistry, resolved.warnings);
  const nonPluginSelected =
    resolved.partners.length
    + resolved.playbooks.length
    + resolved.tools.length
    + resolved.skills.length
    + resolved.schedules.length + resolved.events.length;
  const totalSelected = nonPluginSelected + resolvedPlugins.length;
  if (totalSelected === 0) {
    throw new Error("请至少选择 1 个能力插件、伙伴、快捷指令、小工具、技能或自动化规则再打包分享。");
  }

  // Standalone single .kplugin export: keep authentic native .kplugin binary untouched!
  if (resolvedPlugins.length === 1 && nonPluginSelected === 0) {
    const pluginItem = resolvedPlugins[0]!;
    const p = pluginItem.preview;
    const findings: SanitizationFinding[] = [];
    const title = options.title.trim() || p.name;
    const slug = slugifyTemplateId(options.slug?.trim() || p.slug || title);
    const cleanSummary = sanitizeTextForShare(options.summary?.trim() || p.tagline || "", "插件简介", findings);
    const cleanDescription = sanitizeTextForShare(options.description?.trim() || "", "插件说明", findings);
    const totalRedacted = cleanSummary.redactedCount + cleanDescription.redactedCount;
    const pluginRef = buildPluginRefEntryFromPreview(p);

    const pluginMinApp = extractMinAppVersion({ minAppVersion: p.minAppVersion, enginesKeyline: p.enginesKeyline });
    const manifest: KpackManifestV1 = {
      format: KPACK_FORMAT_V1,
      id: randomUUID(),
      slug,
      kind: "plugin",
      compatibility: pluginRequirements([p]),
      ...(pluginMinApp ? { minAppVersion: pluginMinApp } : {}),
      ...(p.enginesKeyline ? { engines: { keyline: p.enginesKeyline } } : {}),
      title,
      summary: cleanSummary.text,
      ...(cleanDescription.text ? { description: cleanDescription.text } : {}),
      category: options.category ?? mapPluginCategoryToKpackCategory(p.category),
      tags: Array.from(
        new Set((options.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)),
      ).slice(0, 10),
      ...((() => {
        const iconVal = normalizeMarketplaceIcon(options.icon) || normalizeMarketplaceIcon(p.iconDataUrl);
        return iconVal ? { icon: iconVal } : {};
      })()),
      version: options.version?.trim() || p.version || "1.0.0",
      ...(options.authorName?.trim() || p.author
        ? {
            author: {
              name: options.authorName?.trim() || p.author || "Keyline Community",
              ...(options.authorUserId ? { userId: options.authorUserId } : {}),
            },
          }
        : {}),
      ...(options.remixedFrom ? { remixedFrom: options.remixedFrom } : {}),
      createdAt: Date.now(),
      appVersion: KEYLINE_APP_VERSION,
      counts: {
        partners: 0,
        playbooks: 0,
        tools: 0,
        skills: 0,
        automations: 0,
        plugins: 1,
      },
      securitySummary: {
        hasMicroToolScripts: false,
        hasSkillScripts: false,
        hasPluginDaemon: p.runtimeMode === "daemon",
        hasPluginSidecar: p.supportsSidecar,
        elevatedToolPermissions: [],
        pluginPermissions: [...p.permissions],
        toolExecCommands: p.sidecarCommand ? [p.sidecarCommand] : [],
        sanitizationApplied: true,
        redactedCount: totalRedacted,
      },
      contents: {
        partners: [],
        playbooks: [],
        tools: [],
        skills: [],
        automations: [],
        plugins: [pluginRef],
      },
    };

    return {
      filename: `${slug}.kplugin`,
      slug,
      manifest,
      archiveBase64: pluginItem.archiveBuf.toString("base64"),
      sha256: sha256Hex(pluginItem.archiveBuf),
      sizeBytes: pluginItem.archiveBuf.byteLength,
      sanitization: {
        clean: totalRedacted === 0,
        redactedCount: totalRedacted,
        findings,
        guaranteedExcluded: [
          "插件本地数据目录（plugins-data）与运行时缓存",
          "系统钥匙串与连接器凭据（飞书 / 微信 / GitHub Token 等）",
          "个人长期记忆、聊天记录与项目私有文件",
        ],
      },
    };
  }

  const findings: SanitizationFinding[] = [];
  let totalRedacted = 0;
  const zipEntries: ZipWriteEntry[] = [];

  const partnerKeyById = new Map<string, string>();
  const usedPartnerKeys = new Set<string>();
  for (const p of resolved.partners) {
    let key = slugifyTemplateId(p.slug || p.name);
    let idx = 2;
    while (usedPartnerKeys.has(key)) {
      key = `${slugifyTemplateId(p.slug || p.name)}-${idx}`;
      idx += 1;
    }
    usedPartnerKeys.add(key);
    partnerKeyById.set(p.id, key);
  }

  const playbookEntries: KpackPlaybookEntry[] = resolved.playbooks.map((pb, idx) => {
    const localKey = slugifyTemplateId(pb.slashSlug || pb.title || `playbook-${idx + 1}`);
    const cleanDesc = sanitizeTextForShare(pb.description || "", `快捷指令 ${pb.title} 简介`, findings);
    const cleanPrompt = sanitizeTemplatePrompt(pb.promptTemplate || "", `快捷指令 ${pb.title} 模板`, findings);
    totalRedacted += cleanDesc.redactedCount + cleanPrompt.redactedCount;
    return {
      localKey: `${localKey}-${idx + 1}`,
      title: pb.title,
      description: cleanDesc.text,
      kind: pb.kind,
      ...(pb.slashSlug ? { slashSlug: pb.slashSlug } : {}),
      ...(pb.defaultMode ? { defaultMode: pb.defaultMode } : {}),
      ...(cleanPrompt.text ? { promptTemplate: cleanPrompt.text } : {}),
      autoSend: pb.autoSend,
      showInLauncher: pb.showInLauncher,
      showInContext: pb.showInContext,
      acceptsInput: pb.acceptsInput,
      ...(pb.acceptExtensions?.length ? { acceptExtensions: [...pb.acceptExtensions] } : {}),
      ...(pb.matchApps?.length ? { matchApps: [...pb.matchApps] } : {}),
      ...(pb.matchUrlPatterns?.length ? { matchUrlPatterns: [...pb.matchUrlPatterns] } : {}),
      ...(pb.agentId && partnerKeyById.has(pb.agentId)
        ? { preferredPartnerKey: partnerKeyById.get(pb.agentId) }
        : {}),
    };
  });

  const playbookKeysByAgentId = new Map<string, string[]>();
  const playbookKeyById = new Map<string, string>();
  resolved.playbooks.forEach((pb, idx) => {
    playbookKeyById.set(pb.id, playbookEntries[idx]!.localKey);
    if (pb.agentId && partnerKeyById.has(pb.agentId)) {
      const list = playbookKeysByAgentId.get(pb.agentId) ?? [];
      list.push(playbookEntries[idx]!.localKey);
      playbookKeysByAgentId.set(pb.agentId, list);
    }
  });

  let hasMicroToolScripts = false;
  let hasSkillScripts = false;
  const elevatedPerms = new Set<string>();
  const toolExecCommands = new Set<string>();

  const toolEntries: KpackToolRefEntry[] = [];
  for (const tool of resolved.tools) {
    const exported = exportMicroToolPackage(tool);
    const buf = Buffer.from(exported.archiveBase64, "base64");
    const preview = inspectMicroToolImport({ kind: "archive", data: buf }, []);
    if ((preview.exec?.scripts?.length ?? 0) > 0 || (preview.exec?.commands?.length ?? 0) > 0) {
      hasMicroToolScripts = true;
    }
    for (const cmd of preview.exec?.commands ?? []) toolExecCommands.add(cmd);
    for (const perm of tool.permissions ?? []) {
      if (ELEVATED_SET.has(perm)) elevatedPerms.add(perm);
    }
    const archivePath = `tools/${tool.slug}.ktool`;
    zipEntries.push({
      name: archivePath,
      data: buf,
      mode: 0o644,
    });
    const cleanDesc = sanitizeTextForShare(tool.description || "", `小工具 ${tool.title} 简介`, findings);
    totalRedacted += cleanDesc.redactedCount;
    toolEntries.push({
      slug: tool.slug,
      title: tool.title,
      description: cleanDesc.text,
      version: tool.version || "1.0.0",
      archivePath,
      permissions: [...(tool.permissions ?? [])],
      hasCustomView: Boolean(tool.hasCustomView),
    });
  }

  const skillEntries: KpackSkillRefEntry[] = [];
  for (const sk of resolved.skills) {
    const collected = collectSkillFilesForPack(sk, findings);
    totalRedacted += collected.redactedCount;
    if (collected.hasScripts) hasSkillScripts = true;
    zipEntries.push(...collected.entries);
    const cleanDesc = sanitizeTextForShare(sk.description || "", `技能 ${sk.name} 简介`, findings);
    totalRedacted += cleanDesc.redactedCount;
    skillEntries.push({
      id: sk.id,
      name: sk.name,
      description: cleanDesc.text,
      dirPath: `skills/${sk.id}`,
      fileCount: collected.fileCount,
      hasScripts: collected.hasScripts,
    });
  }

  const partnerEntries: KpackPartnerEntry[] = resolved.partners.map((p) => {
    const cleanDesc = sanitizeTextForShare(p.description || "", `伙伴 ${p.name} 简介`, findings);
    const cleanPrompt = sanitizeTextForShare(p.systemPrompt || "", `伙伴 ${p.name} 提示词`, findings);
    totalRedacted += cleanDesc.redactedCount + cleanPrompt.redactedCount;
    const boundToolSlugs = (p.extensionIds ?? [])
      .map((extId) => resolved.allToolsById.get(extId)?.slug ?? extId)
      .filter(Boolean);
    return {
      localKey: partnerKeyById.get(p.id)!,
      name: p.name,
      ...(p.roleTitle ? { roleTitle: p.roleTitle } : {}),
      description: cleanDesc.text,
      systemPrompt: cleanPrompt.text,
      avatar: p.avatar,
      preferredProviderPreset: inferProviderPreset(store, p.runtimeProviderId),
      workspacePolicy: p.workspacePolicy || "isolated_dir",
      ...(p.executionSafetyMode ? { recommendedSafetyMode: p.executionSafetyMode } : {}),
      boundSkillSlugs: [...(p.skillIds ?? [])],
      boundToolSlugs: Array.from(new Set(boundToolSlugs)),
      playbookKeys: playbookKeysByAgentId.get(p.id) ?? [],
    };
  });

  const automationEntries: KpackAutomationDraftEntry[] = resolved.schedules.map((sch, idx) => {
    const cleanText = sanitizeTemplatePrompt(sch.text || "", `自动化 ${sch.title} 指令`, findings);
    const cleanTitle = sanitizeTextForShare(sch.title, `自动化 ${idx + 1} 标题`, findings);
    totalRedacted += cleanText.redactedCount + cleanTitle.redactedCount;
    const playbookKey = sch.playbookId ? playbookKeyById.get(sch.playbookId) : undefined;
    const { toolSlug, setupRequired } = resolved.scheduleLinks.get(sch.id)!;
    return {
      localKey: `schedule-${idx + 1}`,
      kind: "schedule",
      title: cleanTitle.text,
      text: cleanText.text,
      cadence: sch.cadence,
      ...portableScheduleTime(sch),
      ...(toolSlug ? { toolSlug } : {}),
      ...(playbookKey ? { playbookKey } : {}),
      ...(sch.toolGateMode ? { toolGateMode: sch.toolGateMode } : {}),
      ...(sch.useSavedPrompt ? { useSavedPrompt: true } : {}),
      ...(sch.onlyNotifyOnChange ? { onlyNotifyOnChange: true } : {}),
      ...(setupRequired.length ? { setupRequired } : {}),
      ...(sch.workflowMode ? { workflowMode: sch.workflowMode } : {}),
      ...(typeof sch.requireApprovalOnWrite === "boolean"
        ? { requireApprovalOnWrite: sch.requireApprovalOnWrite }
        : {}),
      ...(sch.targetAgentId && partnerKeyById.has(sch.targetAgentId)
        ? { preferredPartnerKey: partnerKeyById.get(sch.targetAgentId) }
        : {}),
    };
  });

  const { entries: eventEntries, count: eventRedactions } = portableEvents(resolved, findings, partnerKeyById);
  for (const event of eventEntries) event.examples = eventExamples(event);
  totalRedacted += eventRedactions;
  const pluginEntries: KpackPluginRefEntry[] = [];
  let hasPluginDaemon = false;
  let hasPluginSidecar = false;
  const pluginPerms = new Set<string>();
  for (const pl of resolvedPlugins) {
    const archivePath = `plugins/${pl.slug}.kplugin`;
    zipEntries.push({
      name: archivePath,
      data: pl.archiveBuf,
      mode: 0o644,
    });
    if (pl.preview.runtimeMode === "daemon") hasPluginDaemon = true;
    if (pl.preview.supportsSidecar) hasPluginSidecar = true;
    if (pl.preview.sidecarCommand) toolExecCommands.add(pl.preview.sidecarCommand);
    for (const perm of pl.preview.permissions) pluginPerms.add(perm);
    pluginEntries.push(buildPluginRefEntryFromPreview(pl.preview, archivePath));
  }

  const counts: KpackCounts = {
    partners: partnerEntries.length,
    playbooks: playbookEntries.length,
    tools: toolEntries.length,
    skills: skillEntries.length,
    automations: automationEntries.length + eventEntries.length,
    ...(pluginEntries.length > 0 ? { plugins: pluginEntries.length } : {}),
  };

  const title = options.title.trim() || "未命名 Keyline 模板";
  const slug = slugifyTemplateId(options.slug?.trim() || title);
  const kind = options.kind ?? inferTemplateKind(counts);
  const cleanSummary = sanitizeTextForShare(options.summary?.trim() || "", "模板简介", findings);
  const cleanDescription = sanitizeTextForShare(options.description?.trim() || "", "模板说明", findings);
  totalRedacted += cleanSummary.redactedCount + cleanDescription.redactedCount;

  const detectedRemix = options.remixedFrom ?? findRemixSourceForEntities(store, {
    agentIds: resolved.partners.map((p) => p.id),
    playbookIds: resolved.playbooks.map((p) => p.id),
    toolIds: resolved.tools.map((t) => t.id),
    skillIds: resolved.skills.map((s) => s.id),
    scheduleIds: [...resolved.schedules, ...resolved.events].map((s) => s.id),
    pluginSlugs: resolvedPlugins.filter(p => p.fromRegistry).map(p => p.slug),
  }, pluginRegistry);

  const requested = packStart(options.start);
  let start: PackStart | undefined;
  if (requested) {
    const { kind: target, key } = requested;
    const local = target === "tool"
      ? resolved.tools.find(t => t.id === key)?.slug ?? toolEntries.find(t => t.slug === key)?.slug
      : target === "partner" ? partnerKeyById.get(key)
      : target === "playbook" ? playbookKeyById.get(key)
      : target === "plugin" ? pluginEntries.find(p => p.slug === key)?.slug
      : automationEntries[resolved.schedules.findIndex(s => s.id === key)]?.localKey
        ?? eventEntries[resolved.events.findIndex(s => s.id === key)]?.localKey;
    if (!local) throw new Error("请重新选择套装内的使用入口。");
    start = packStart(requested, local);
  }
  const bundleMinApp = maxMinAppVersion(
    resolvedPlugins.map((pl) => extractMinAppVersion({
      minAppVersion: pl.preview.minAppVersion,
      enginesKeyline: pl.preview.enginesKeyline,
    })),
  );
  const manifest: KpackManifestV1 = {
    format: KPACK_FORMAT_V1,
    ...(start ? { start } : {}),
    ...(resolvedPlugins.length ? { compatibility: pluginRequirements(resolvedPlugins.map(item => item.preview)) } : {}),
    ...(bundleMinApp ? { minAppVersion: bundleMinApp } : {}),
    id: randomUUID(),
    slug,
    kind,
    title,
    summary: cleanSummary.text,
    ...(cleanDescription.text ? { description: cleanDescription.text } : {}),
    category: options.category ?? "other",
    tags: Array.from(
      new Set((options.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)),
    ).slice(0, 10),
    ...((() => {
      const iconVal = normalizeMarketplaceIcon(options.icon) || normalizeMarketplaceIcon(resolvedPlugins[0]?.preview.iconDataUrl);
      return iconVal ? { icon: iconVal } : {};
    })()),
    version: options.version?.trim() || "1.0.0",
    ...(options.authorName?.trim()
      ? {
          author: {
            name: options.authorName.trim(),
            ...(options.authorUserId ? { userId: options.authorUserId } : {}),
          },
        }
      : {}),
    ...(detectedRemix ? { remixedFrom: detectedRemix } : {}),
    createdAt: Date.now(),
    appVersion: KEYLINE_APP_VERSION,
    counts,
    securitySummary: {
      hasMicroToolScripts,
      hasSkillScripts,
      ...(hasPluginDaemon ? { hasPluginDaemon: true } : {}),
      ...(hasPluginSidecar ? { hasPluginSidecar: true } : {}),
      elevatedToolPermissions: [...elevatedPerms],
      ...(pluginPerms.size > 0 ? { pluginPermissions: [...pluginPerms] } : {}),
      toolExecCommands: [...toolExecCommands],
      sanitizationApplied: true,
      redactedCount: totalRedacted,
    },
    contents: {
      partners: partnerEntries,
      playbooks: playbookEntries,
      tools: toolEntries,
      skills: skillEntries,
      automations: automationEntries,
      ...(eventEntries.length ? { events: eventEntries } : {}),
      ...(pluginEntries.length > 0 ? { plugins: pluginEntries } : {}),
    },
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const allDataEntries: ZipWriteEntry[] = [
    { name: KPACK_MANIFEST_FILE, data: manifestBuf, mode: 0o644 },
    ...zipEntries,
  ];
  const checksumFiles: Record<string, string> = {};
  for (const entry of allDataEntries) {
    checksumFiles[entry.name] = sha256Hex(entry.data);
  }
  const checksums: KtoolChecksumsV1 = { algorithm: "sha256", files: checksumFiles };
  allDataEntries.push({
    name: KTOOL_CHECKSUMS_FILE,
    data: Buffer.from(JSON.stringify(checksums, null, 2), "utf8"),
    mode: 0o644,
  });

  const archiveBuf = createZipArchive(allDataEntries);
  return {
    filename: `${slug}.kpack`,
    slug,
    manifest,
    archiveBase64: archiveBuf.toString("base64"),
    sha256: sha256Hex(archiveBuf),
    sizeBytes: archiveBuf.byteLength,
    sanitization: {
      clean: totalRedacted === 0,
      redactedCount: totalRedacted,
      findings,
      guaranteedExcluded: [
        "系统钥匙串与小工具密钥（ctx.secrets）",
        "个人长期记忆、聊天记录与项目私有文件",
        "外部连接器凭据（飞书 / 微信 / GitHub Token 等）",
        "本机绝对路径中的用户名目录已自动替换为 ~",
      ],
    },
  };
}

function parseKpackZip(archiveBuf: Buffer): {
  manifest: KpackManifestV1;
  entryMap: Map<string, Buffer>;
  checksumVerified: boolean;
} {
  if (!isZipBuffer(archiveBuf)) {
    throw new Error("无效的 .kpack 文件：不是合法的 ZIP 归档格式。");
  }
  const entries = extractZipArchive(archiveBuf, {
    maxFiles: 500,
    maxTotalBytes: 32 * 1024 * 1024,
    maxSingleFileBytes: 12 * 1024 * 1024,
  });
  const entryMap = new Map<string, Buffer>();
  for (const e of entries) {
    entryMap.set(e.name, e.data);
  }
  const manifestRaw = entryMap.get(KPACK_MANIFEST_FILE);
  if (!manifestRaw) {
    throw new Error("无效的 .kpack 文件：缺少 manifest.json。");
  }
  let manifest: KpackManifestV1;
  try {
    manifest = JSON.parse(manifestRaw.toString("utf8")) as KpackManifestV1;
  } catch {
    throw new Error("无效的 .kpack 文件：manifest.json 无法解析。");
  }
  if (manifest.format !== KPACK_FORMAT_V1 || !manifest.contents) {
    throw new Error(`不支持的模板包格式：${String((manifest as { format?: unknown }).format ?? "unknown")}。`);
  }
  validatePortableFlows(manifest.contents.events, manifest.contents.automations ?? []);
  for (const event of manifest.contents.events ?? []) event.examples = eventExamples(event);
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) {
    throw new Error(
      `该模板包需要更新版本的 Keyline（模板包格式 v${String(manifest.schemaVersion)}，当前最高支持 v1），请先升级 Keyline 后再安装。`,
    );
  }
  assertAppVersionCompatible({
    minAppVersion: manifest.minAppVersion,
    enginesKeyline: manifest.engines?.keyline,
    itemLabel: manifest.title || manifest.slug || "模板包",
  });

  let checksumVerified = false;
  const checksumRaw = entryMap.get(KTOOL_CHECKSUMS_FILE);
  if (checksumRaw) {
    try {
      const parsed = JSON.parse(checksumRaw.toString("utf8")) as KtoolChecksumsV1;
      if (parsed.algorithm === "sha256" && parsed.files && typeof parsed.files === "object") {
        for (const [fileName, expectedHash] of Object.entries(parsed.files)) {
          const data = entryMap.get(fileName);
          if (!data || sha256Hex(data) !== expectedHash) {
            throw new Error(`模板包完整性校验失败：${fileName} 哈希不匹配。`);
          }
        }
        checksumVerified = true;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("完整性校验失败")) throw err;
    }
  }

  return { manifest, entryMap, checksumVerified };
}

export function inspectKpackArchive(
  store: AgentStore,
  archiveInput: Buffer | string,
  pluginRegistry?: KeylinePluginRegistry,
): KpackInstallPreview {
  const archiveBuf = typeof archiveInput === "string" ? Buffer.from(archiveInput, "base64") : archiveInput;

  // Support native standalone .kplugin archives directly!
  if (isNativeKpluginArchive(archiveBuf)) {
    const p = inspectPluginArchiveBuffer(archiveBuf, pluginRegistry);
    const warnings: string[] = [];
    if (!p.checksumVerified) {
      warnings.push("该 .kplugin 插件包未包含完整性校验清单，安装前请确认来源可信。");
    }
    const pluginRef = buildPluginRefEntryFromPreview(p);
    const pluginMinApp = extractMinAppVersion({ minAppVersion: p.minAppVersion, enginesKeyline: p.enginesKeyline });
    const manifest: KpackManifestV1 = {
      format: KPACK_FORMAT_V1,
      id: p.slug,
      slug: p.slug,
      kind: "plugin",
      compatibility: pluginRequirements([p]),
      ...(pluginMinApp ? { minAppVersion: pluginMinApp } : {}),
      ...(p.enginesKeyline ? { engines: { keyline: p.enginesKeyline } } : {}),
      title: p.name,
      summary: p.tagline,
      category: mapPluginCategoryToKpackCategory(p.category),
      tags: [p.category].filter(Boolean),
      ...(p.iconDataUrl ? { icon: p.iconDataUrl } : {}),
      version: p.version,
      ...(p.author ? { author: { name: p.author } } : {}),
      createdAt: Date.now(),
      appVersion: KEYLINE_APP_VERSION,
      counts: {
        partners: 0,
        playbooks: 0,
        tools: 0,
        skills: 0,
        automations: 0,
        plugins: 1,
      },
      securitySummary: {
        hasMicroToolScripts: false,
        hasSkillScripts: false,
        hasPluginDaemon: p.runtimeMode === "daemon",
        hasPluginSidecar: p.supportsSidecar,
        elevatedToolPermissions: [],
        pluginPermissions: [...p.permissions],
        toolExecCommands: p.sidecarCommand ? [p.sidecarCommand] : [],
        sanitizationApplied: true,
        redactedCount: 0,
      },
      contents: {
        partners: [],
        playbooks: [],
        tools: [],
        skills: [],
        automations: [],
        plugins: [pluginRef],
      },
    };
    return {
      manifest,
      sha256: sha256Hex(archiveBuf),
      sizeBytes: archiveBuf.byteLength,
      checksumVerified: p.checksumVerified,
      isNativeKplugin: true,
      toolPreviews: {},
      pluginPreviews: { [p.slug]: p },
      conflicts: {
        partners: [],
        playbooks: [],
        tools: [],
        skills: [],
        automations: [],
        plugins: p.isUpgrade ? [p.slug] : [],
      },
      warnings,
    };
  }

  const { manifest, entryMap, checksumVerified } = parseKpackZip(archiveBuf);
  const warnings: string[] = [];
  if (!checksumVerified) {
    warnings.push("该 .kpack 文件未包含完整性校验清单，安装前请确认来源可信。");
  }

  const previewOrgId = store.workspace.getActiveOrganizationId() ?? store.workspace.listOrganizations()[0]?.id;
  const existingAgents = store.workspace.listAgents(false, previewOrgId);
  const existingPlaybooks = store.workspace.listQuickActions();
  const existingTools = store.workspace.listTools();
  const existingSkills = store.skills.list();
  const existingSchedules = store.background.schedules(undefined, previewOrgId);

  const agentSlugSet = new Set(existingAgents.map((a) => a.slug.toLowerCase()));
  const agentNameSet = new Set(existingAgents.map((a) => a.name.trim().toLowerCase()));
  const pbTitleSet = new Set(existingPlaybooks.map((p) => p.title.trim().toLowerCase()));
  const toolSlugSet = new Set(existingTools.map((t) => t.slug.toLowerCase()));
  const skillIdSet = new Set(existingSkills.map((s) => s.id.toLowerCase()));
  const scheduleTitleSet = new Set(existingSchedules.map((s) => s.title.trim().toLowerCase()));
  const flowTitles = new Set(manifest.contents.events?.length
    ? store.signalFlows.listFlows({orgId: previewOrgId}).map(f => f.title.trim().toLowerCase()) : []);

  const toolPreviews: Record<string, KtoolImportPreview> = {};
  for (const toolRef of manifest.contents.tools ?? []) {
    const toolBuf = entryMap.get(toolRef.archivePath);
    if (!toolBuf) {
      warnings.push(`小工具「${toolRef.title}」的归档文件缺失（${toolRef.archivePath}）。`);
      continue;
    }
    try {
      toolPreviews[toolRef.slug] = inspectMicroToolImport({ kind: "archive", data: toolBuf }, existingTools);
    } catch (err) {
      warnings.push(`小工具「${toolRef.title}」预检失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const pluginPreviews: Record<string, KeylinePluginImportPreview> = {};
  const conflictPlugins: string[] = [];
  for (const pluginRef of manifest.contents.plugins ?? []) {
    const pluginBuf = pluginRef.archivePath ? entryMap.get(pluginRef.archivePath) : undefined;
    if (!pluginBuf) {
      warnings.push(`能力插件「${pluginRef.name}」的归档文件缺失（${pluginRef.archivePath ?? pluginRef.slug}）。`);
      continue;
    }
    try {
      const preview = inspectPluginArchiveBuffer(pluginBuf, pluginRegistry);
      if (preview.slug !== pluginRef.slug) throw new Error("插件标识与套装清单不一致。");
      pluginPreviews[pluginRef.slug] = preview;
      if (preview.isUpgrade || Boolean(pluginRegistry?.getPlugin(pluginRef.slug))) {
        conflictPlugins.push(pluginRef.slug);
      }
    } catch (err) {
      warnings.push(`能力插件「${pluginRef.name}」预检失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const conflicts = {
    partners: (manifest.contents.partners ?? [])
      .filter((p) => agentSlugSet.has(p.localKey.toLowerCase()) || agentNameSet.has(p.name.trim().toLowerCase()))
      .map((p) => p.localKey),
    playbooks: (manifest.contents.playbooks ?? [])
      .filter((pb) => pbTitleSet.has(pb.title.trim().toLowerCase()))
      .map((pb) => pb.localKey),
    tools: (manifest.contents.tools ?? [])
      .filter((t) => toolSlugSet.has(t.slug.toLowerCase()))
      .map((t) => t.slug),
    skills: (manifest.contents.skills ?? [])
      .filter((s) => skillIdSet.has(s.id.toLowerCase()))
      .map((s) => s.id),
    automations: [
      ...(manifest.contents.automations ?? []).filter(a => scheduleTitleSet.has(a.title.trim().toLowerCase())),
      ...(manifest.contents.events ?? []).filter(a => flowTitles.has(a.title.trim().toLowerCase())),
    ].map(a => a.localKey),
    plugins: conflictPlugins,
  };

  return {
    manifest,
    sha256: sha256Hex(archiveBuf),
    sizeBytes: archiveBuf.byteLength,
    checksumVerified,
    toolPreviews,
    pluginPreviews,
    conflicts,
    warnings,
  };
}

function capSafeImportedSafetyMode(mode?: ExecutionSafetyMode): ExecutionSafetyMode {
  if (!mode || mode === "full_auto" || mode === "auto_approve") {
    return "approve_high_risk";
  }
  return mode;
}

function pickLocalRuntimeProviderId(store: AgentStore, preferredPreset?: string): string | undefined {
  const providers = store.workspace.listProviders();
  if (providers.length === 0) return undefined;
  if (preferredPreset) {
    const lower = preferredPreset.toLowerCase();
    const matched = providers.find(
      (p) =>
        p.available
        && (p.preset?.toLowerCase() === lower || p.name.toLowerCase().includes(lower)),
    );
    if (matched) return matched.id;
  }
  const available = providers.find((p) => p.available);
  if (available) return available.id;
  return providers[0]?.id;
}

function uniqueSlug(base: string, existingSet: Set<string>): string {
  const clean = slugifyTemplateId(base);
  if (!existingSet.has(clean)) {
    existingSet.add(clean);
    return clean;
  }
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${clean}-${i}`;
    if (!existingSet.has(candidate)) {
      existingSet.add(candidate);
      return candidate;
    }
  }
  const fallback = `${clean}-${randomUUID().slice(0, 4)}`;
  existingSet.add(fallback);
  return fallback;
}

function copyTitle(title: string, names: Set<string>, maxLength = 120) {
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? " (Remix)" : ` (Remix ${i})`;
    const next = title.slice(0, maxLength - suffix.length) + suffix;
    if (!names.has(next.toLowerCase())) {
      names.add(next.toLowerCase());
      return next;
    }
  }
}

export async function installKpackArchive(
  store: AgentStore,
  archiveInput: Buffer | string,
  options: InstallKpackOptions = {},
  pluginRegistry?: KeylinePluginRegistry,
): Promise<InstallKpackResult> {
  const archiveBuf = typeof archiveInput === "string" ? Buffer.from(archiveInput, "base64") : archiveInput;
  const conflictMode: KpackConflictMode = options.conflictMode ?? "rename_copy";
  const selectedPlugins = options.selectedPluginSlugs ? new Set(options.selectedPluginSlugs) : null;
  const pluginInstallIds: Record<string, string> = {};
  const installedPlugin = (record: KeylinePluginRecord) => {
    if (record.packageInstallId) pluginInstallIds[record.slug] = record.packageInstallId;
    const { name, version, contributes } = record.manifest;
    return {
      slug: record.slug, name, version,
      hasConnectors: Boolean(contributes.provider || contributes.connectors?.length),
    };
  };
  const approvals = options.approvedPluginChanges;
  if (approvals?.size && options.reviewedArchiveSha256 !== sha256Hex(archiveBuf)) {
    throw new Error("安装包已变更，请重新打开预览并确认新增权限。");
  }
  // Check the complete selection before writing a bundle. The registry still
  // independently verifies the original approval at each individual import.
  function checkPluginApproval(preview: KeylinePluginImportPreview) {
    const approved = approvals?.get(preview.slug);
    if (preview.changeKey !== approved || (preview.addedPermissions?.length && !approved)) {
      throw new Error(`插件「${preview.name}」的新增权限尚未确认或已变更，请重新打开预览并确认。`);
    }
  }

  // Handle native standalone .kplugin archive directly!
  if (isNativeKpluginArchive(archiveBuf)) {
    if (!pluginRegistry) {
      throw new Error("当前运行环境未初始化插件宿主，无法安装 .kplugin 能力插件。");
    }
    const preview = inspectPluginArchiveBuffer(archiveBuf, pluginRegistry);
    const created: InstallKpackResult["created"] = {
      partners: [],
      playbooks: [],
      tools: [],
      skills: [],
      automations: [],
      plugins: [],
    };
    const skipped: string[] = [];
    const warnings: string[] = [];

    if (selectedPlugins && !selectedPlugins.has(preview.slug)) {
      skipped.push(`能力插件「${preview.name}」未勾选，已跳过`);
    } else if (preview.isUpgrade && conflictMode === "skip") {
      skipped.push(`能力插件「${preview.name}」已安装，已跳过`);
    } else {
      checkPluginApproval(preview);
      const record = await pluginRegistry.importPlugin({
        archiveBuffer: archiveBuf,
        approvedChange: approvals?.get(preview.slug),
        enable: true,
      });
      created.plugins.push(installedPlugin(record));
    }

    const templateSlug = options.sourceSlug || preview.slug;
    const computedSha = options.packSha256 || sha256Hex(archiveBuf);
    const resolvedOriginScope = options.originScope ?? (options.source === "cloud" ? "public" : undefined);
    const installedRecordId = upsertRemixLedgerRecord(store, {
      source: options.source ?? "file",
      templateSlug,
      templateTitle: preview.name,
      templateKind: "plugin",
      version: preview.version,
      authorName: options.sourceAuthorName || preview.author,
      ...(resolvedOriginScope ? { originScope: resolvedOriginScope } : {}),
      ...(options.originServerUrl ? { originServerUrl: options.originServerUrl } : {}),
      ...(options.originSpaceId ? { originSpaceId: options.originSpaceId } : {}),
      ...(options.originSpaceName ? { originSpaceName: options.originSpaceName } : {}),
      ...(options.templateId ? { templateId: options.templateId } : {}),
      packSha256: computedSha,
      installedAt: Date.now(),
      pluginInstallIds,
      entityIds: {
        partners: [],
        playbooks: [],
        tools: [],
        skills: [],
        automations: [],
        plugins: created.plugins.map((p) => p.slug),
      },
    });

    return {
      installedRecordId,
      templateSlug,
      templateTitle: preview.name,
      created,
      skipped,
      warnings,
    };
  }

  const { manifest, entryMap } = parseKpackZip(archiveBuf);

  let orgId = options.orgId || store.workspace.getActiveOrganizationId() || store.workspace.listOrganizations()[0]?.id;
  const selectedPartners = options.selectedPartnerKeys ? new Set(options.selectedPartnerKeys) : null;
  const selectedPlaybooks = options.selectedPlaybookKeys ? new Set(options.selectedPlaybookKeys) : null;
  const selectedTools = options.selectedToolSlugs ? new Set(options.selectedToolSlugs) : null;
  const selectedSkills = options.selectedSkillIds ? new Set(options.selectedSkillIds) : null;
  const selectedAutomations = options.selectedAutomationKeys ? new Set(options.selectedAutomationKeys) : null;

  const created: InstallKpackResult["created"] = {
    partners: [],
    playbooks: [],
    tools: [],
    skills: [],
    automations: [],
    plugins: [],
  };
  const skipped: string[] = [];
  const warnings: string[] = [];

  // Check every requested archive before applying the first one. A valid outer
  // checksum does not imply that the contained plugins can run on this host.
  if (pluginRegistry) {
    for (const ref of manifest.contents.plugins ?? []) {
      if (selectedPlugins && !selectedPlugins.has(ref.slug)) continue;
      if (conflictMode === "skip" && pluginRegistry.getPlugin(ref.slug)) continue;
      const bytes = ref.archivePath ? entryMap.get(ref.archivePath) : undefined;
      if (!bytes) throw new Error(`能力插件「${ref.name}」归档缺失。`);
      const preview = inspectPluginArchiveBuffer(bytes, pluginRegistry);
      if (preview.slug !== ref.slug) throw new Error("插件标识与套装清单不一致。");
      checkPluginApproval(preview);
    }
  }

  // 0. Install embedded .kplugin Capability Plugins (if any)
  for (const pluginRef of manifest.contents.plugins ?? []) {
    if (selectedPlugins && !selectedPlugins.has(pluginRef.slug)) continue;
    const pluginBuf = pluginRef.archivePath ? entryMap.get(pluginRef.archivePath) : undefined;
    if (!pluginBuf) {
      warnings.push(`能力插件「${pluginRef.name}」归档缺失，已跳过。`);
      continue;
    }
    if (!pluginRegistry) {
      warnings.push(`当前环境未启用插件宿主，已跳过能力插件「${pluginRef.name}」。`);
      continue;
    }
    const existing = pluginRegistry.getPlugin(pluginRef.slug);
    if (existing && conflictMode === "skip") {
      skipped.push(`能力插件「${pluginRef.name}」已安装，已跳过`);
      continue;
    }
    try {
      const record = await pluginRegistry.importPlugin({
        archiveBuffer: pluginBuf,
        approvedChange: approvals?.get(pluginRef.slug),
        enable: true,
      });
      created.plugins.push(installedPlugin(record));
    } catch (err) {
      warnings.push(`安装能力插件「${pluginRef.name}」失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Map template keys/slugs to installed local IDs so cross-references rewire cleanly!
  const installedSkillIdMap = new Map<string, string>();
  const installedToolIdMap = new Map<string, string>();
  const installedPartnerIdMap = new Map<string, string>();
  const installedPlaybookIdMap = new Map<string, string>();
  const installedAutomationIdMap = new Map<string, string>();

  // 1. Install Skills first so Partners can bind them
  const existingSkills = new Map(store.skills.list().map((s) => [s.id.toLowerCase(), s]));
  for (const skRef of manifest.contents.skills ?? []) {
    if (selectedSkills && !selectedSkills.has(skRef.id)) continue;
    const prefix = `${skRef.dirPath.replace(/\/+$/, "")}/`;
    const skillFiles = [...entryMap.entries()].filter(([name]) => name.startsWith(prefix));
    if (skillFiles.length === 0) {
      warnings.push(`技能「${skRef.name}」在包中未找到文件，已跳过。`);
      continue;
    }

    const exists = existingSkills.has(skRef.id.toLowerCase());
    if (exists && conflictMode === "skip") {
      installedSkillIdMap.set(skRef.id, existingSkills.get(skRef.id.toLowerCase())!.id);
      skipped.push(`技能「${skRef.name}」已存在，已跳过`);
      continue;
    }

    const stagingParent = mkdtempSync(join(tmpdir(), "kpack-skill-"));
    try {
      let targetSkillId = skRef.id;
      if (exists && conflictMode === "rename_copy") {
        targetSkillId = uniqueSlug(`${skRef.id}-remix`, new Set(existingSkills.keys()));
      }
      const stagingDir = join(stagingParent, targetSkillId);
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

      for (const [fullName, data] of skillFiles) {
        const rel = fullName.slice(prefix.length);
        if (!rel || rel.includes("..")) continue;
        const dest = join(stagingDir, rel);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        if (rel.toLowerCase() === "skill.md" && targetSkillId !== skRef.id) {
          const text = data.toString("utf8");
          const rewritten = text.replace(/^(---\r?\n[\s\S]*?\bname:\s*)([^\r\n]+)/, `$1${targetSkillId}`);
          writeFileSync(dest, rewritten, "utf8");
        } else {
          writeFileSync(dest, data);
        }
      }

      const imported = store.skills.importDirectory(stagingDir, conflictMode === "overwrite");
      if ("conflict" in imported) {
        skipped.push(`技能「${skRef.name}」冲突未覆盖`);
        installedSkillIdMap.set(skRef.id, imported.conflict.id);
      } else {
        installedSkillIdMap.set(skRef.id, imported.id);
        existingSkills.set(imported.id.toLowerCase(), imported);
        created.skills.push({ id: imported.id, name: imported.name });
      }
    } catch (err) {
      warnings.push(`安装技能「${skRef.name}」失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      rmSync(stagingParent, { recursive: true, force: true });
    }
  }

  // 2. Install .ktool Micro-Tools next so Partners can bind them
  const existingTools = new Map(store.workspace.listTools().map((t) => [t.slug.toLowerCase(), t]));
  const rootToolsDir = join(store.dataDir, "micro-tools");
  const usedToolNames = new Set([...existingTools.values()].map(t => t.title.trim().toLowerCase()));
  const usedToolSlugs = new Set([...existingTools.keys(), ...(existsSync(rootToolsDir) ? readdirSync(rootToolsDir).map(s => s.toLowerCase()) : [])]);
  for (const toolRef of manifest.contents.tools ?? []) {
    if (selectedTools && !selectedTools.has(toolRef.slug)) continue;
    const toolBuf = entryMap.get(toolRef.archivePath);
    if (!toolBuf) {
      warnings.push(`小工具「${toolRef.title}」归档缺失，已跳过。`);
      continue;
    }
    const existing = existingTools.get(toolRef.slug.toLowerCase());
    if (existing && conflictMode === "skip") {
      installedToolIdMap.set(toolRef.slug, existing.id);
      skipped.push(`小工具「${toolRef.title}」已存在，已跳过`);
      continue;
    }
    // The importer replaces its destination. Resolve the copy's identity in a
    // temporary directory first so an existing tool's files stay untouched.
    const stagingRoot = mkdtempSync(join(tmpdir(), "keyline-remix-tool-"));
    try {
      const staged = importMicroToolArchive(toolBuf, stagingRoot, "community_package");
      if (!staged.packageDir || staged.slug !== toolRef.slug) throw new Error("小工具标识与套装清单不一致。");
      if (existing?.sourceKind === "builtin") throw new Error("不能替换内置小工具。");
      const metadataPath = join(staged.packageDir, MICRO_TOOL_MANIFEST_FILE);
      const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
      if (usedToolSlugs.has(staged.slug) && conflictMode === "rename_copy") {
        metadata.slug = uniqueSlug(`${staged.slug.slice(0, 40)}-remix`, usedToolSlugs);
        metadata.id = `tool:${metadata.slug}`;
        metadata.title = copyTitle(staged.title, usedToolNames);
      } else if (existing) {
        metadata.id = existing.id;
      }
      const sameId = store.workspace.findTool(metadata.id?.trim() || `tool:${metadata.slug}`);
      if (sameId && sameId.slug !== metadata.slug) {
        throw new Error("该标识已被其他小工具使用。");
      }
      if (metadata.slug !== staged.slug || (existing && metadata.id !== staged.id)) {
        writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
      }
      const toolInput = importMicroToolPackage(staged.packageDir, rootToolsDir, "community_package", undefined, { sourceRef: null });
      const saved = store.workspace.upsertTool(toolInput);
      usedToolSlugs.add(saved.slug);
      usedToolNames.add(saved.title.trim().toLowerCase());
      installedToolIdMap.set(toolRef.slug, saved.id);
      existingTools.set(saved.slug.toLowerCase(), saved);
      created.tools.push({ id: saved.id, slug: saved.slug, title: saved.title, packageKey: toolRef.slug });
    } catch (err) {
      warnings.push(`安装小工具「${toolRef.title}」失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  }

  // A team invitation is independent of local data. Only installing a partner or
  // automation needs a personal context on a fresh machine.
  if (!orgId && options.originSpaceId && (
    manifest.contents.partners?.some(p => !selectedPartners || selectedPartners.has(p.localKey)) ||
    manifest.contents.events?.some(a => !selectedAutomations || selectedAutomations.has(a.localKey)) ||
    manifest.contents.automations?.some(a => !selectedAutomations || selectedAutomations.has(a.localKey))
  )) {
    orgId = store.workspace.upsertOrganization({
      name: options.personalName || "我的 Keyline", slug: "personal", activate: true,
    }).id;
  }

  // 3. Install Partners (rewiring skills & tools, respecting Remix overrides)
  const existingAgents = store.workspace.listAgents(false, orgId);
  const existingAgentSlugs = new Set(existingAgents.map((a) => a.slug.toLowerCase()));
  const existingAgentNames = new Set(existingAgents.map(a => a.name.trim().toLowerCase()));
  const existingAgentBySlug = new Map(existingAgents.map((a) => [a.slug.toLowerCase(), a]));

  for (const p of manifest.contents.partners ?? []) {
    if (selectedPartners && !selectedPartners.has(p.localKey)) continue;
    const override = options.partnerOverrides?.[p.localKey];
    const desiredName = override?.name?.trim() || p.name;
    const existing = existingAgentBySlug.get(p.localKey.toLowerCase())
      ?? existingAgents.find((a) => a.name.trim().toLowerCase() === desiredName.trim().toLowerCase());

    if (existing && conflictMode === "skip") {
      installedPartnerIdMap.set(p.localKey, existing.id);
      skipped.push(`伙伴「${desiredName}」已存在，已跳过`);
      continue;
    }

    const mappedSkillIds = Array.from(
      new Set(
        (p.boundSkillSlugs ?? [])
          .map(sid => installedSkillIdMap.get(sid) ?? (manifest.contents.skills?.some(s => s.id === sid)
            ? undefined : store.skills.get(sid)?.id))
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const mappedToolIds = Array.from(
      new Set(
        (p.boundToolSlugs ?? [])
          .map(slug => installedToolIdMap.get(slug) ?? (manifest.contents.tools?.some(t => t.slug === slug)
            ? undefined : existingTools.get(slug.toLowerCase())?.id))
          .filter((id): id is string => Boolean(id)),
      ),
    );

    const avatar: AgentAvatar = {
      ...(p.avatar ?? { icon: desiredName.slice(0, 1).toUpperCase(), color: "#2563eb" }),
      ...(override?.avatarColor ? { color: override.avatarColor } : {}),
    };

    const isOverwrite = Boolean(existing && conflictMode === "overwrite");
    const finalName =
      existing && conflictMode === "rename_copy" && desiredName === p.name
        ? copyTitle(desiredName, existingAgentNames, 80)
        : desiredName;
    const finalSlug = isOverwrite ? existing!.slug : uniqueSlug(p.localKey, existingAgentSlugs);

    const pickedProviderId = options.originSpaceId
      ? options.teamProvider
      : pickLocalRuntimeProviderId(store, p.preferredProviderPreset);
    const saved = store.workspace.upsertAgent({
      ...(isOverwrite ? { id: existing!.id } : {}),
      ...(orgId ? { orgId } : {}),
      slug: finalSlug,
      name: finalName,
      roleTitle: override?.roleTitle?.trim() || p.roleTitle,
      description: p.description,
      systemPrompt: override?.systemPrompt !== undefined ? override.systemPrompt : p.systemPrompt,
      avatar,
      ...(pickedProviderId ? { runtimeProviderId: pickedProviderId } : {}),
      workspacePolicy: p.workspacePolicy || "isolated_dir",
      executionSafetyMode: capSafeImportedSafetyMode(p.recommendedSafetyMode),
      skillIds: mappedSkillIds,
      extensionIds: mappedToolIds,
    });
    installedPartnerIdMap.set(p.localKey, saved.id);
    created.partners.push({ id: saved.id, slug: saved.slug, name: saved.name, packageKey: p.localKey });
  }

  // 4. Install Playbooks (rewiring preferredPartnerKey -> installed agentId)
  const existingPlaybooks = store.workspace.listQuickActions();
  const existingPbByTitle = new Map(existingPlaybooks.map((p) => [p.title.trim().toLowerCase(), p]));
  const usedShortcutTitles = new Set(existingPbByTitle.keys());
  for (const pb of manifest.contents.playbooks ?? []) {
    if (selectedPlaybooks && !selectedPlaybooks.has(pb.localKey)) continue;
    const existing = existingPbByTitle.get(pb.title.trim().toLowerCase());
    if (existing && conflictMode === "skip") {
      // A title collision alone does not mean both shortcuts do the same work.
      if (existing.kind === pb.kind && existing.promptTemplate === pb.promptTemplate
        && existing.slashSlug === pb.slashSlug) installedPlaybookIdMap.set(pb.localKey, existing.id);
      skipped.push(`快捷指令「${pb.title}」已存在，已跳过`);
      continue;
    }
    const isOverwrite = Boolean(existing && !existing.isBuiltin && conflictMode === "overwrite");
    const finalTitle =
      existing && conflictMode === "rename_copy" ? copyTitle(pb.title, usedShortcutTitles) : pb.title;
    const boundAgentId = pb.preferredPartnerKey ? installedPartnerIdMap.get(pb.preferredPartnerKey) : undefined;

    const saved = store.workspace.upsertQuickAction({
      ...(isOverwrite ? { id: existing!.id } : {}),
      title: finalTitle,
      description: pb.description,
      kind: pb.kind || "agent_prompt",
      ...(pb.slashSlug
        ? {
            slashSlug:
              existing && conflictMode === "rename_copy"
                ? `${pb.slashSlug}-${randomUUID().slice(0, 4)}`
                : pb.slashSlug,
          }
        : {}),
      ...(pb.defaultMode ? { defaultMode: pb.defaultMode } : {}),
      ...(boundAgentId ? { agentId: boundAgentId } : {}),
      ...(pb.promptTemplate ? { promptTemplate: pb.promptTemplate } : {}),
      autoSend: Boolean(pb.autoSend),
      showInLauncher: pb.showInLauncher !== false,
      showInContext: pb.showInContext !== false,
      acceptsInput: pb.acceptsInput ?? "any",
      ...(pb.acceptExtensions?.length ? { acceptExtensions: pb.acceptExtensions } : {}),
      ...(pb.matchApps?.length ? { matchApps: pb.matchApps } : {}),
      ...(pb.matchUrlPatterns?.length ? { matchUrlPatterns: pb.matchUrlPatterns } : {}),
    });
    installedPlaybookIdMap.set(pb.localKey, saved.id);
    created.playbooks.push({ id: saved.id, title: saved.title });
  }

  // 5. Install Automation Drafts (ALWAYS disabled on import for safety!)
  const existingSchedules = store.background.schedules(undefined, orgId);
  const existingSchByTitle = new Map(existingSchedules.map((s) => [s.title.trim().toLowerCase(), s]));
  const usedScheduleTitles = new Set(existingSchByTitle.keys());
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  for (const auto of manifest.contents.automations ?? []) {
    if (selectedAutomations && !selectedAutomations.has(auto.localKey)) continue;
    const existing = existingSchByTitle.get(auto.title.trim().toLowerCase());
    if (existing && conflictMode === "skip") {
      skipped.push(`自动化草稿「${auto.title}」已存在，已跳过`);
      continue;
    }
    // Never replace a local schedule's bindings or pause an existing running rule on import.
    const finalTitle = usedScheduleTitles.has(auto.title.trim().toLowerCase()) ? copyTitle(auto.title, usedScheduleTitles, 320) : auto.title;
    usedScheduleTitles.add(finalTitle.trim().toLowerCase());
    const boundAgentId = auto.preferredPartnerKey ? installedPartnerIdMap.get(auto.preferredPartnerKey) : undefined;
    try {
      // Resolve only explicitly installed dependencies, including renamed copies.
      // A same-named user tool that was not selected must never become the fallback.
      const pending = new Set(scheduleConfig({ setupRequired: auto.setupRequired }).setupRequired);
      const playbookId = auto.playbookKey ? installedPlaybookIdMap.get(auto.playbookKey) : undefined;
      const nativeTool = auto.toolSlug && !manifest.contents.tools?.some(t => t.slug === auto.toolSlug)
        ? existingTools.get(auto.toolSlug.toLowerCase()) : undefined;
      const toolId = auto.toolSlug ? installedToolIdMap.get(auto.toolSlug)
        ?? (nativeTool?.sourceKind === "builtin" ? nativeTool.id : undefined) : undefined;
      const startsAt = importedScheduleStart(auto, tz, pending);
      const vars = scheduleVariableIssues(auto.text, {}, Boolean(toolId));
      if (auto.preferredPartnerKey && !boundAgentId) pending.add("agent");
      if ((auto.playbookKey && !playbookId) || vars.missing.length) pending.add("shortcut");
      if (!toolId && (auto.toolSlug || vars.needsTool || (!auto.text.trim() && !playbookId))) pending.add("tool");
      const setupRequired = [...pending];
      // Compare only within a single source. The local ID never travels in a later export.
      const packRuleId = sha256Hex(Buffer.from(JSON.stringify([
        options.source ?? "file", options.originServerUrl, options.originSpaceId,
        options.templateId || options.sourceSlug || manifest.slug, options.sourceAuthorName || manifest.author?.name,
        auto.title.trim().toLowerCase(),
      ])));
      const createdSchedule = store.createSchedule({
        packRuleId,
        requestId: `kpack:${manifest.slug}:${auto.localKey}:${randomUUID().slice(0, 8)}`,
        startPaused: true,
        ...(orgId ? { orgId } : {}),
        title: finalTitle,
        text: auto.text,
        startsAt,
        timeZone: tz,
        cadence: auto.cadence,
        ...(boundAgentId ? { targetAgentId: boundAgentId } : {}),
        ...(toolId ? { toolId } : {}),
        ...(playbookId ? { playbookId } : {}),
        ...(auto.toolGateMode ? { toolGateMode: normalizeToolGateMode(auto.toolGateMode) } : {}),
        ...(auto.useSavedPrompt === true ? { useSavedPrompt: true } : {}),
        onlyNotifyOnChange: auto.onlyNotifyOnChange === true,
        ...(pending.size ? { setupRequired } : {}),
        ...(auto.workflowMode ? { workflowMode: auto.workflowMode } : {}),
        requireApprovalOnWrite: auto.requireApprovalOnWrite !== false,
      });
      installedAutomationIdMap.set(auto.localKey, createdSchedule.id);
      if (pending.size) warnings.push(setupWarning(createdSchedule.title, setupRequired));
      created.automations.push({
        id: createdSchedule.id,
        title: createdSchedule.title,
        ...(pending.size ? { setupRequired } : {}),
      });
    } catch (err) {
      warnings.push(`导入自动化草稿「${auto.title}」失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const usedFlowTitles = new Set(manifest.contents.events?.length
    ? store.signalFlows.listFlows({orgId}).map(f => f.title.trim().toLowerCase()) : []);
  for (const event of manifest.contents.events ?? []) {
    if (selectedAutomations && !selectedAutomations.has(event.localKey)) continue;
    const duplicate = usedFlowTitles.has(event.title.trim().toLowerCase());
    if (duplicate && conflictMode === "skip") {
      skipped.push("本机已有同名事件，已跳过「" + event.title + "」");
      continue;
    }
    const lineage = sha256Hex(Buffer.from(JSON.stringify([
      options.source ?? "file", options.originServerUrl, options.originSpaceId,
      options.templateId || options.sourceSlug || manifest.slug, options.sourceAuthorName || manifest.author?.name,
      event.title.trim().toLowerCase(), event.sourceKind, event.targetKind,
    ])));
    const input = restorePortableFlow(event, lineage, orgId, installedPartnerIdMap, installedToolIdMap);
    if (duplicate) input.title = copyTitle(event.title, usedFlowTitles, 320);
    const saved = store.signalFlows.upsertFlow(input);
    usedFlowTitles.add(saved.title.trim().toLowerCase());
    installedAutomationIdMap.set(event.localKey, saved.id);
    created.automations.push({id: saved.id, title: saved.title, event: true});
  }

  // 6. Record installation & Remix genealogy in local ledger
  const templateSlug = options.sourceSlug || manifest.slug;
  if (!Object.values(created).some(list => list.length)) {
    // A no-op should not replace an earlier installation's link to its original assets.
    return { installedRecordId: "", templateSlug, templateTitle: manifest.title, created, skipped, warnings };
  }
  const requestedStart = packStart(manifest.start);
  let start: PackStart | undefined;
  if (requestedStart) {
    const { kind, key } = requestedStart;
    // Skipped dependencies may map to old local entities. Only launch resources
    // created or explicitly updated by this exact acquisition.
    const actual = kind === "plugin" ? created.plugins.find(p => p.slug === key)?.slug
      : kind === "partner" ? created.partners.find(p => p.id === installedPartnerIdMap.get(key))?.id
      : kind === "playbook" ? created.playbooks.find(p => p.id === installedPlaybookIdMap.get(key))?.id
      : kind === "automation" ? created.automations.find(a => a.id === installedAutomationIdMap.get(key))?.id
      : created.tools.find(t => t.id === installedToolIdMap.get(key))?.id;
    if (actual) start = packStart(requestedStart, actual);
  }
  const computedSha = options.packSha256 || sha256Hex(archiveBuf);
  const resolvedOriginScope = options.originScope ?? (options.source === "cloud" ? "public" : undefined);
  const installedRecordId = upsertRemixLedgerRecord(store, {
    ...(start ? { start } : {}),
    source: options.source ?? "file",
    templateSlug,
    templateTitle: manifest.title,
    templateKind: manifest.kind,
    version: manifest.version,
    authorName: options.sourceAuthorName || manifest.author?.name,
    ...(resolvedOriginScope ? { originScope: resolvedOriginScope } : {}),
    ...(options.originServerUrl ? { originServerUrl: options.originServerUrl } : {}),
    ...(options.originSpaceId ? { originSpaceId: options.originSpaceId } : {}),
    ...(options.originSpaceName ? { originSpaceName: options.originSpaceName } : {}),
    ...(options.templateId ? { templateId: options.templateId } : {}),
    packSha256: computedSha,
    ...(manifest.remixedFrom ? { remixedFrom: manifest.remixedFrom } : {}),
    installedAt: Date.now(),
    ...(created.plugins.length ? { pluginInstallIds } : {}),
    entityIds: {
      partners: created.partners.map((p) => p.id),
      playbooks: created.playbooks.map((p) => p.id),
      tools: created.tools.map((t) => t.id),
      skills: created.skills.map((s) => s.id),
      automations: created.automations.map((a) => a.id),
      ...(created.plugins.length > 0 ? { plugins: created.plugins.map((p) => p.slug) } : {}),
    },
  });

  return {
    installedRecordId,
    ...(start ? { start } : {}),
    templateSlug,
    templateTitle: manifest.title,
    created,
    skipped,
    warnings,
  };
}
