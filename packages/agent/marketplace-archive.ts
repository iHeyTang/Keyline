import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { extractZipArchive, KTOOL_CHECKSUMS_FILE, sha256Hex, verifyArchiveChecksums } from "./ktool-zip.ts";
import { importMicroToolArchive } from "./micro-tool-runner.ts";
import { KeylinePluginRegistry } from "./plugins/plugin-registry.ts";
import { AgentStore } from "./store.ts";
import {
  exportKpackArchive, inspectKpackArchive, KPACK_MANIFEST_FILE, sanitizeTextForShare,
  type ExportKpackResult, type KpackManifestV1,
} from "./template-pack.ts";

const allowedArgs = new Set(["archiveBase64", "archiveSha256", "title", "slug", "version", "kind", "visibility"]);
const MiB = 1024 * 1024;

function checkedZip(bytes: Buffer, budget: { remaining: number }, nested = false) {
  const entries = extractZipArchive(bytes, {
    maxFiles: 500, maxTotalBytes: budget.remaining, maxSingleFileBytes: 12 * MiB, requireExportLayout: true,
  });
  if (!verifyArchiveChecksums(entries).verified) throw new Error("归档必须包含完整的校验清单。");
  const files = new Map<string, Buffer>();
  for (const { name, data } of entries) {
    budget.remaining -= data.byteLength;
    if (name.split("/").some(part => part.startsWith(".") || part === "node_modules") ||
        /\.(?:pem|key|p12|sqlite|db)$/i.test(name)) throw new Error("归档中存在私有文件，请重新导出。");
    if (name === KPACK_MANIFEST_FILE || name === KTOOL_CHECKSUMS_FILE) {
      const text = data.toString("utf8");
      const canonical = JSON.stringify(JSON.parse(text), null, 2);
      if ((!nested && text !== canonical) ||
          sanitizeTextForShare(canonical, name, []).redactedCount) {
        throw new Error("归档清单需要重新脱敏或规范化后再发布。");
      }
    }
    files.set(name, data);
  }
  if (!files.has(KPACK_MANIFEST_FILE)) throw new Error("缺少包清单。");
  return files;
}

/**
 * Public distribution of prebuilt tool and plugin bundles. Match the ordinary
 * sanitized export in a scratch workspace, never touching the caller's assets.
 * No plugin is enabled and no tool or plugin entry point runs during validation.
 */
export async function prepareMarketplaceArchive(args: Record<string, unknown>): Promise<ExportKpackResult> {
  if (Object.keys(args).some(k => !allowedArgs.has(k)) || args.visibility !== "public" ||
      typeof args.archiveBase64 !== "string" || args.archiveBase64.length > 48 * MiB) {
    throw new Error("发布已导出的 .kpack 时请单独提交原包与校验信息。");
  }
  const archiveBase64 = args.archiveBase64;
  const bytes = Buffer.from(archiveBase64, "base64");
  const sha256 = sha256Hex(bytes);
  if (!bytes.length || bytes.toString("base64") !== archiveBase64 || args.archiveSha256 !== sha256) {
    throw new Error("发布包与确认的 SHA-256 不一致。");
  }
  const budget = { remaining: 64 * MiB };
  const files = checkedZip(bytes, budget);
  const m = JSON.parse(files.get(KPACK_MANIFEST_FILE)!.toString("utf8")) as KpackManifestV1;
  if (m?.kind !== args.kind || m?.slug !== args.slug || m?.title !== args.title || m?.version !== args.version ||
      !["tool", "bundle"].includes(m?.kind) || !Array.isArray(m.contents?.tools) ||
      !Array.isArray(m.contents.plugins ?? []) || m.author?.userId || m.remixedFrom ||
      !Number.isSafeInteger(m.createdAt) || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(m.id)) {
    throw new Error("仅支持与发布信息一致、由本机导出的工具或插件套装。");
  }
  const tools = m.contents.tools;
  const plugins = m.contents.plugins ?? [];
  const count = tools.length + plugins.length;
  if (files.size !== 2 + count || (m.kind === "tool" ? tools.length !== 1 || plugins.length !== 0 : count < 2)) {
    throw new Error("市场包包含未声明的文件，或包类型与内容不一致。");
  }
  const nested = new Map<string, Buffer>();
  for (const [folder, suffix, refs] of [["tools", "ktool", tools], ["plugins", "kplugin", plugins]] as const) {
    for (const ref of refs) {
      const path = folder + "/" + ref.slug + "." + suffix;
      const payload = files.get(path);
      if (!payload || ref.archivePath !== path || nested.has(path)) throw new Error("内嵌文件无效或重复。");
      checkedZip(payload, budget, true);
      nested.set(path, payload);
    }
  }

  const dir = mkdtempSync(join(tmpdir(), "keyline-publish-"));
  let store: AgentStore | undefined;
  try {
    store = new AgentStore(dir);
    const registry = new KeylinePluginRegistry({ dataDir: dir });
    const review = inspectKpackArchive(store, bytes, registry);
    if (!review.checksumVerified || review.warnings.length || review.isNativeKplugin) {
      throw new Error("内嵌包预检未通过，未提交发布。");
    }
    const toolIds: string[] = [];
    const pluginSlugs: string[] = [];
    for (const ref of tools) {
      const tool = review.toolPreviews[ref.slug];
      if (!tool?.checksumVerified || tool.slug !== ref.slug || tool.exec?.commands?.length || tool.exec?.scripts?.length) {
        throw new Error("小工具未通过校验或包含需要单独审查的脚本。");
      }
      const input = importMicroToolArchive(nested.get(ref.archivePath)!, join(dir, "tools"));
      toolIds.push(store.workspace.upsertTool(input).id);
    }
    for (const ref of plugins) {
      const plugin = review.pluginPreviews[ref.slug];
      if (!plugin?.checksumVerified || plugin.slug !== ref.slug || plugin.supportsSidecar) {
        throw new Error("插件未通过校验或包含需要单独审查的辅助进程。");
      }
      await registry.importPlugin({ archiveBuffer: nested.get(ref.archivePath!)!, enable: false });
      pluginSlugs.push(ref.slug);
    }
    const rebuilt = exportKpackArchive(store, {
      kind: m.kind, slug: m.slug, title: m.title, summary: m.summary, description: m.description,
      version: m.version, category: m.category, tags: m.tags, icon: m.icon, authorName: m.author?.name,
      toolIds, pluginSlugs,
    }, registry);
    // The export creates a fresh identity and timestamp. All other fields must
    // match, including host requirements, counts, permissions and safety flags.
    if (!rebuilt.sanitization.clean ||
        !isDeepStrictEqual(m, { ...rebuilt.manifest, id: m.id, createdAt: m.createdAt })) {
      throw new Error("包清单与本机重新导出的内容不一致，请重新打包。");
    }
    const rebuiltFiles = checkedZip(Buffer.from(rebuilt.archiveBase64, "base64"), { remaining: 64 * MiB });
    for (const [path, data] of nested) {
      // Inner ZIP timestamps can differ after a re-export. Compare every uncompressed file.
      const other = rebuiltFiles.get(path);
      if (!other || !isDeepStrictEqual(extractZipArchive(data), extractZipArchive(other))) {
        throw new Error("内嵌文件与本机导出的内容不一致，请重新打包。");
      }
    }
    return { ...rebuilt, manifest: review.manifest, archiveBase64, sha256, sizeBytes: bytes.length };
  } finally {
    try { store?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
