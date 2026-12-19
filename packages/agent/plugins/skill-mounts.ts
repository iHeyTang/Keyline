import { createHash } from "node:crypto";
import { join } from "node:path";
import { scanSkillPackageDirectory, summarizeSkillFiles } from "../skills.ts";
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

type Mount = {scope:CapabilityScope; readOnly:boolean; root:string; ids:Set<string>};
export class SkillMounts {
  private active = new Map<string,Mount>();
  mount(run:string,root:string,scope:CapabilityScope,readOnly:boolean,skills:Skill[]) {
    const mounted = mountPluginSkills(root,skills);
    if (mounted.length) this.active.set(run,{root,scope,readOnly,ids:new Set(mounted.map(s=>s.id))});
    return mounted;
  }
  refresh(host:CapabilityHost, agentId?:string, revokedSlug?:string) {
    for (const [run,mount] of this.active) {
      if (agentId && mount.scope.agentId !== agentId) continue;
      const keep = host.listSkills(mount.scope,mount.readOnly)
        .filter(s=>s.slug!==revokedSlug && mount.ids.has(s.qualifiedId));
      if (keep.length === mount.ids.size) continue;
      this.remove(run);
      this.mount(run,mount.root,mount.scope,mount.readOnly,keep);
    }
  }
  remove(run:string) {
    const mount = this.active.get(run);
    if (mount) {
      this.active.delete(run);
      syncAgentRuntimeSkills(mount.root,[]);
    }
  }
}
