import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { feishuBinding } from "./connectors/plugins/feishu-capabilities.ts";
import { computeSkillPackageContentHash } from "./skills.ts";

const binding = feishuBinding({store:{listEndpoints: () => []}});

test("Feishu guides are linked only to agent actions of their matching resource", () => {
  const resources = {
    "lark-im": "message", "lark-base": "table",
    "lark-wiki": "document", "lark-drive": "document", "lark-doc": "document",
  };
  const actions = binding.plugin.actions.filter(a => a.expose.includes("agent"));
  const linked = [];
  assert.equal(binding.skills.length, 6);
  for (const skill of binding.skills) {
    if (skill.id === "lark-shared") {
      assert.equal(skill.actionIds, undefined);
      continue;
    }
    for (const id of skill.actionIds) {
      const action = actions.find(a => a.id === id);
      assert.ok(action);
      assert.equal(action.resource, action.account + "." + resources[skill.id]);
      linked.push(id);
    }
  }
  assert.deepEqual(linked.sort(), actions.map(a=>a.id).sort());
});

test("Feishu guides and sibling references survive bundling without the source checkout", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kl-feishu-skills-")));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const entry = fileURLToPath(new URL("./connectors/plugins/feishu-skills.ts", import.meta.url));
  const script = join(dir, "agent-runner.mjs");
  await build({
    entryPoints:[entry], platform:"node", bundle:true, format:"esm", outfile:script,
    define: {KEYLINE_BUILTIN_SKILLS:"[]"},
    banner:{ js:'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);' },
  });
  const dest = join(dir, "plugin-skills", "feishu-skills");
  cpSync(new URL("./connectors/plugins/feishu-skills/", import.meta.url), dest, {recursive:true});
  const restrictedCount = (...permissions) => execFileSync(process.execPath, [
    "--permission", "--allow-fs-read=" + script, ...permissions, "--input-type=module", "-e",
    `import { feishuSkills } from ${JSON.stringify(pathToFileURL(script).href)}; console.log(feishuSkills.length);`,
  ], { encoding: "utf8" }).trim();
  assert.equal(restrictedCount(), "0");
  assert.equal(restrictedCount("--allow-fs-read=" + join(dir, "plugin-skills")), String(binding.skills.length));
  const {feishuSkills} = await import(pathToFileURL(script).href);
  assert.equal(feishuSkills.length, binding.skills.length);
  for (const original of binding.skills) {
    const guide = feishuSkills.find(s => s.id === original.id);
    assert.equal(guide.directory, join(dest, original.id));
    assert.equal(computeSkillPackageContentHash(guide.directory), computeSkillPackageContentHash(original.directory));
  }
});
