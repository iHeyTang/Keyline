import { createHash } from "node:crypto";
import { join } from "node:path";
import { buildChecksumsDocument, type ZipReadEntry } from "../ktool-zip.ts";
import { parseSkill } from "../skills.ts";
import type { KeylinePluginManifest } from "./types.ts";

export interface PluginSkillSource {
  id: string;
  title: string;
  /** Short display copy, never substituted for the upstream skill instructions. */
  summary?: string;
  description: string;
  instructions: string;
  actionIds?: string[];
  directory: string;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
function text(data: Buffer, name: string) {
  try {
    if (!data.includes(0)) return decoder.decode(data);
  } catch { /* Reject malformed UTF-8 before parsing the document. */ }
  throw new Error(`技能文件必须为 UTF-8 文本：${name}`);
}

/** Validate before replacing an installed package. Only declared documents become
 * skills. Sibling resources stay local to that skill and never act as entrypoints. */
export function inspectPluginSkills(
  manifest: KeylinePluginManifest,
  entries: readonly ZipReadEntry[],
  packageDir = "",
): { skills: PluginSkillSource[]; legacySkills: PluginSkillSource[]; digest?: string } {
  const { contributes, runtime } = manifest;
  const primaryDeclarations = contributes.skills ?? [];
  const legacyDeclarations = contributes.legacySkills ?? [];
  const declarations = [...primaryDeclarations, ...legacyDeclarations];
  if (!declarations.length) return { skills: [], legacySkills: [] };
  const entrypoints = [
    runtime.entry, runtime.sidecar?.command,
    ...(contributes.workspacePanels ?? []).map(panel => panel.entry),
    ...(contributes.microTools ?? []).map(tool => tool.entry),
    ...(contributes.islandWidgets ?? []).map(widget => widget.expanded?.entry),
  ];
  if (entrypoints.some(path => path && /^skills\//i.test(path))) {
    throw new Error("技能资源不能用作插件程序或界面入口。");
  }

  const files = entries.filter(file => /^skills\//i.test(file.name));
  const paths = new Set<string>();
  const documents = new Map<string, Buffer>();
  const usage = new Map(declarations.map(s => [s.id, { count: 0, bytes: 0 }]));
  for (const {name, data} of files) {
    const [root, id, ...relative] = name.split("/");
    const stat = usage.get(id);
    if (!stat || root !== "skills" || !relative.length || relative.some(part => part.startsWith(".") || part.endsWith("."))) {
      throw new Error(`技能资源路径不合法或未关联声明：${name}`);
    }
    // Case-insensitive hosts must see exactly the files inspected on any other OS.
    const key = name.toLowerCase();
    if (paths.has(key)) throw new Error(`技能资源路径冲突：${name}`);
    paths.add(key);
    stat.bytes += data.byteLength;
    if (++stat.count > 200 || data.byteLength > 5 * 1024 * 1024 || stat.bytes > 20 * 1024 * 1024) {
      throw new Error(`技能 ${id} 超出文件数量或大小限制。`);
    }
    if (relative.length === 1 && relative[0] === "SKILL.md") {
      documents.set(id, data);
    } else if (relative.some(part => part.toLowerCase() === "skill.md")) {
      throw new Error(`每个技能仅允许一个 SKILL.md 入口：${name}`);
    } else if (["scripts", "bin"].includes(relative[0].toLowerCase())) {
      text(data, name);
    }
  }
  const parseDecl = (list: readonly import("./capability-types.ts").CapabilitySkillDeclaration[]) => list.map(({id, path, title, summary, actionIds}) => {
    const doc = documents.get(id);
    if (!doc) throw new Error(`插件包缺少技能入口：${path}`);
    const parsed = parseSkill(text(doc, path), "custom");
    if (parsed.id !== id) throw new Error(`技能 name 必须与声明标识一致：${id}`);
    return {
      id, title: title ?? parsed.name,
      ...(summary ? { summary } : {}),
      description: parsed.description, instructions: parsed.instructions,
      ...(actionIds ? { actionIds: [...actionIds] } : {}),
      directory: join(packageDir, "skills", id),
    };
  });
  const skills = parseDecl(primaryDeclarations);
  const legacySkills = parseDecl(legacyDeclarations);

  // Directory imports may have no checksums.json. Pin the declared content and
  // grant requirements independently in the registry, outside the plugin tree.
  const digest = createHash("sha256").update(JSON.stringify([
    manifest.slug, manifest.version, primaryDeclarations, legacyDeclarations, buildChecksumsDocument(files),
  ])).digest("hex");
  return { skills, legacySkills, digest };
}
