import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";

export function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "portable-events-"));
  const a = new AgentStore(join(root,"sender"));
  const b = new AgentStore(join(root,"recipient"));
  t.after(() => { a.close(); b.close(); rmSync(root, {recursive:true, force:true}); });
  return {a,b,root};
}
export function bind(rule, source) {
  return { ...rule, source, filter: {...rule.filter, packBinding:{...rule.filter.packBinding,pending:false}} };
}
export const target = { kind: "create_matter", promptTemplate: "整理 {{title}}" };
