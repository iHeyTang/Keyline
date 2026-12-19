import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { computeSkillPackageContentHash, scanSkillPackageDirectory, summarizeSkillFiles } from "../skills.ts";
import { syncAgentRuntimeSkills } from "../workspace-isolation.ts";
import type { CapabilityHost } from "./capability-host.ts";
import type { CapabilityScope } from "./capability-runtime.ts";

type Skill = ReturnType<CapabilityHost["listSkills"]>[number];
const group = (slug:string) => "plugin-" + createHash("sha256").update(slug).digest("hex").slice(0,24);

// Keep sibling references intact, without mixing two plugins or exporting their
// skills into the persistent, globally discoverable library of personal skills.
export function mountPluginSkills(root:string, skills:Skill[]) {
  return [...new Set(skills.map(skill => skill.slug))].flatMap(slug => {
    const entries = skills.filter(s=>s.slug===slug);
    const mounted = syncAgentRuntimeSkills(join(root,group(slug)),entries.map(s=>({
      id:s.id,name:s.title,description:s.description,instructions:s.instructions,packageDir:s.directory,
    })),{readOnly:true});
    return mounted.map(s=>({...s,id:entries.find(e=>e.id===s.id)!.qualifiedId}));
  });
}

export function listReadableSkills(skills:Skill[]) {
  return skills.map(s=>{
    const files = s.directory ? scanSkillPackageDirectory(s.directory).files :
      [{kind:"skill_doc" as const,relativePath:"SKILL.md",size:Buffer.byteLength(s.instructions)}];
    return {id:s.qualifiedId, name:s.title, description:s.description, source:"plugin" as const,
      instructions:s.instructions, packageDir:s.directory, enabled:true,
      fileCount:files.length, files, resourceSummary:summarizeSkillFiles(files)};
  });
}

type OnChange = (ids: readonly string[]) => void;
type Mount = {
  scope: CapabilityScope;
  readOnly: boolean;
  root: string;
  ids: Set<string>;
  toolDigest: string;
  onChange?: OnChange;
};

function clearMount(root: string) {
  // This is the per-run plugin tree only. Never recurse through a link that
  // the running process could have substituted for the skills directory.
  try {
    if (!existsSync(root) || lstatSync(dirname(root)).isSymbolicLink()) return;
    if (!lstatSync(root).isSymbolicLink()) syncAgentRuntimeSkills(root, []);
    rmSync(root, { recursive: true, force: true });
  } catch { /* best-effort teardown must not mask the run result */ }
}

// Detached engines may still be reading the previous tree. Reuse it only if
// all authorized names and bytes match, including reference files.
function matchesMount(root: string, skills: Skill[]) {
  if (!existsSync(root)) return skills.length === 0;
  try {
    if (lstatSync(dirname(root)).isSymbolicLink() || lstatSync(root).isSymbolicLink()) return false;
    const groups = new Set(skills.map(s => group(s.slug)));
    if (readdirSync(root).length !== groups.size) return false;
    for (const dir of groups) {
      const entries = skills.filter(s => group(s.slug) === dir);
      if (!lstatSync(join(root, dir)).isDirectory() || readdirSync(join(root, dir)).length !== entries.length) return false;
      for (const skill of entries) {
        if (!skill.directory || computeSkillPackageContentHash(join(root, dir, skill.id))
            !== computeSkillPackageContentHash(skill.directory)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export class SkillMounts {
  private active = new Map<string, Mount>();
  private readonly host: CapabilityHost;

  constructor(host: CapabilityHost) {
    this.host = host;
  }

  // Multiple actions can authorize the same skill. A tool removal must also
  // retire its old instructions even if the mounted file set is unchanged.
  private toolDigest(scope: CapabilityScope, readOnly: boolean, revokedSlug?: string) {
    const names = this.host.listTools(scope)
      .filter(t => t.pluginSlug !== revokedSlug && (!readOnly || t.tool.riskLevel === "read"))
      .map(t => t.tool.riskLevel + ":" + t.tool.name)
      .sort();
    return createHash("sha256").update(JSON.stringify(names)).digest("hex");
  }

  snapshotToolDigest(run: string) {
    return this.active.get(run)?.toolDigest;
  }

  mount(run: string, root: string, scope: CapabilityScope, readOnly: boolean, skills: Skill[], onChange?: OnChange) {
    try {
      if (existsSync(dirname(root)) && lstatSync(dirname(root)).isSymbolicLink()) throw new Error("技能目录不允许使用符号链接。");
      const mounted = mountPluginSkills(root, skills);
      // Keep watching a live run even when its last skill was switched off.
      if (mounted.length || onChange) {
        this.active.set(run, {
          root, scope, readOnly, ids: new Set(mounted.map(s => s.id)), onChange, toolDigest: this.toolDigest(scope, readOnly),
        });
      }
      return mounted;
    } catch (error) {
      clearMount(root);
      throw error;
    }
  }

  restore(
    run: string, root: string, scope: CapabilityScope, readOnly: boolean, skills: Skill[], onChange: OnChange,
    previousToolDigest?: string,
  ) {
    if (matchesMount(root, skills)) {
      const ids = new Set(skills.map(s => s.qualifiedId));
      const toolDigest = this.toolDigest(scope, readOnly);
      this.active.set(run, { root, scope, readOnly, ids, onChange, toolDigest });
      if (previousToolDigest && previousToolDigest !== toolDigest) onChange([...ids]);
      return;
    }
    clearMount(root);
    this.mount(run, root, scope, readOnly, skills, onChange);
    onChange(skills.map(s => s.qualifiedId));
  }

  refresh(agentId?: string, revokedSlug?: string) {
    // Snapshot first. Remounting replaces map entries, and live iteration would
    // revisit them. Compare set membership, not just the number of skills.
    for (const [run, mount] of [...this.active]) {
      if (agentId && mount.scope.agentId !== agentId) continue;
      const next = this.host.listSkills(mount.scope, mount.readOnly).filter(s => s.slug !== revokedSlug);
      if (next.length === mount.ids.size && next.every(s => mount.ids.has(s.qualifiedId))) {
        const toolDigest = this.toolDigest(mount.scope, mount.readOnly, revokedSlug);
        if (mount.toolDigest !== toolDigest) {
          mount.toolDigest = toolDigest;
          mount.onChange?.([...mount.ids]);
        }
        continue;
      }
      this.remove(run);
      const mounted = this.mount(run, mount.root, mount.scope, mount.readOnly, next, mount.onChange);
      mount.onChange?.(mounted.map(s => s.id));
    }
  }

  detach(run: string) {
    // The broker still owns the active workspace until reattachment.
    this.active.delete(run);
  }

  remove(run: string, fallbackRoot?: string) {
    const root = this.active.get(run)?.root ?? fallbackRoot;
    this.active.delete(run);
    if (root) clearMount(root);
  }
}
