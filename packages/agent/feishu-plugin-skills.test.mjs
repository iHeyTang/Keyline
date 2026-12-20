import { providerExports, providerPacks, providerRoot } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractZipArchive } from "./ktool-zip.ts";
import { providers, replaceProvider } from "./connectors/provider-runtime.ts";
import { computeSkillPackageContentHash, SkillStore } from "./skills.ts";

const { feishuBinding, feishuLegacySkills } = providerExports("feishu");

const binding = feishuBinding({store:{listEndpoints: () => []}});

test("the liaison skill follows provider activation without deleting a personal skill with the same ID", t => {
  const id = "feishu-liaison";
  const provider = providers.find(p => p.meta.platform === "feishu");
  assert.ok(provider);
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    replaceProvider("feishu", provider);
    db.close();
  });
  const store = new SkillStore(db);
  store.initialize();
  assert.equal(store.get(id).name, "飞书联络与代办");
  assert.equal(store.get(id).source, "builtin");
  assert.match(store.readPackageFile(id, "SKILL.md").content, /feishu_workspace_status/);
  assert.throws(() => store.setEnabled(id, false), /内置技能/);
  replaceProvider("feishu");
  assert.equal(store.get(id), undefined);
  assert.equal(store.list().some(s => s.id === id), false);
  store.import("---\nname: feishu-liaison\ndescription: personal\n---\nMy private instructions.");
  store.setEnabled(id, false);
  replaceProvider("feishu", provider);
  store.syncBuiltinSkills();
  assert.equal(store.list().filter(s => s.id === id).length, 1);
  assert.equal(store.get(id).source, "builtin");
  assert.equal(store.get(id).enabled, true);
  replaceProvider("feishu");
  assert.equal(store.get(id).instructions, "My private instructions.");
  assert.equal(store.get(id).enabled, false);
});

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

test("Feishu guides and references are loaded from the verified plugin without a source checkout", () => {
  const dir = realpathSync(join(providerRoot, "keyline-provider-feishu"));
  const pack = realpathSync(join(providerPacks, "keyline-provider-feishu.kplugin"));
  const dest = join(dir, "feishu-skills");
  const entries = extractZipArchive(readFileSync(pack));
  const guides = [...binding.skills, ...feishuLegacySkills.map(skill => ({id:skill.id, directory:skill.packageDir}))];
  assert.equal(guides.length, 7);
  for (const skill of guides) {
    assert.equal(realpathSync(skill.directory), join(dest, skill.id));
    const prefix = "feishu-skills/" + skill.id + "/";
    const files = entries.filter(file => file.name.startsWith(prefix));
    assert.ok(files.some(file => file.name === prefix + "SKILL.md"));
    for (const file of files) {
      assert.deepEqual(readFileSync(join(dir, file.name)), file.data, file.name);
    }
  }
  assert.ok(entries.some(file => file.name.includes("/references/")));

  // Run the production loader from a fresh process with access to the package,
  // but do not grant access to its unpacked skill files until the second run.
  const host = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
  const script = `
    import { readFileSync } from "node:fs";
    import { extractZipArchive } from "./ktool-zip.ts";
    import { readProvider } from "./connectors/provider-loader.ts";
    import { computeSkillPackageContentHash } from "./skills.ts";
    const provider = readProvider(process.argv[1], extractZipArchive(readFileSync(process.argv[2])));
    const skills = [...provider.exports.feishuSkills, ...provider.legacySkills]
      .map(s => [s.id, computeSkillPackageContentHash(s.directory ?? s.packageDir)]);
    process.stdout.write(JSON.stringify(skills));
  `;
  function readSkills(...permissions) {
    return JSON.parse(execFileSync(process.execPath, [
      "--permission", "--allow-fs-read=" + host, "--allow-fs-read=" + realpathSync(join(host, "node_modules")),
      "--allow-fs-read=" + pack, ...permissions, "--input-type=module", "-e", script, dir, pack,
    ], { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8", stdio: "pipe" }));
  }
  assert.deepEqual(readSkills(), []);
  assert.deepEqual(readSkills("--allow-fs-read=" + realpathSync(dest)),
    guides.map(skill => [skill.id, computeSkillPackageContentHash(skill.directory)]));
});
