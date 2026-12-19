import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createZipArchive, extractZipArchive } from "./ktool-zip.ts";
import { KeylinePluginRegistry, packKeylinePluginDir, validateKeylinePluginManifest } from "./plugins/plugin-registry.ts";

const id = "summarize-ticket";
const folder = "skills/" + id;
const skill = {id, path: folder + "/SKILL.md", title: "工单摘要"};
const document = "---\nname: " + id + "\ndescription: Read a ticket.\n---\n\nReview the record.\n";
const account = { id: "service", title: "Service", mcpUrl: "https://example.com/mcp", mcpDiscovery: true, mcpTimeoutSeconds: 1200 };
const action = {
  id: "inspect", title: "Inspect", account: account.id, handler: "mcp.inspect", risk: "read", expose: ["agent"],
  inputSchema: {type:"object", properties:{}},
};
const manifest = {
  schemaVersion: 2, kind:"plugin", slug:"example-tickets", name:"Tickets", version:"2.0.0", tagline:"Triage",
  runtime: {mode:"sandbox-fn", transport:"stdio", entry:"manifest.json", permissions:["net:all"]},
  contributes: {accounts:[account], skills:[skill]},
};
const {slug} = manifest;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-plugin-skills-"));
  const source = join(dir,"source");
  const dataDir = join(dir,"data");
  const registry = new KeylinePluginRegistry({dataDir});
  t.after(async () => { await registry.stopAll(); rmSync(dir,{recursive:true,force:true}); });
  const write = (path, value, mode = 0o644) => {
    const dest = join(source,path);
    mkdirSync(dirname(dest), {recursive:true});
    writeFileSync(dest, value, {mode});
  };
  write("manifest.json",JSON.stringify(manifest));
  write(skill.path,document);
  write(folder+"/references/guide.md","How to read tickets.");
  write(folder+"/scripts/run.py","raise RuntimeError('must not run')",0o755);
  write(folder+"/assets/score.mid",Buffer.from([0x4d,0x54,0x68,0x64,0,0xff]));
  return {registry,source,dataDir,write};
}

test("v2 skill declaration validates the action scope and a standalone MCP discovery account", () => {
  const validate = contributes => validateKeylinePluginManifest({...manifest,contributes});
  assert.deepEqual(validate(manifest.contributes).contributes.accounts,[account]);
  for (const patch of [{mcpDiscovery:1},{mcpDiscovery:false},{mcpPlan:{}},{mcpUrl:"http://example.com"},
    {mcpTimeoutSeconds:0},{mcpTimeoutSeconds:1201},{mcpTimeoutSeconds:1.1},{connectorId:"alt"}]) {
    assert.throws(()=>validate({accounts:[{...account,...patch}]}));
  }
  assert.throws(()=>validate({accounts:[account],actions:[action]}),/动态 MCP/);
  const staticAccount = {accounts:[{...account,mcpDiscovery:false}],actions:[action]};
  const scoped = {...skill,actionIds:[action.id]};
  assert.deepEqual(validate({...staticAccount,skills:[scoped]}).contributes.skills,[scoped]);
  for (const patch of [{id:"Upper"},{path:"../SKILL.md"},{path:"skills/another/SKILL.md"},
    {title:"\n"},{summary:12},{summary:"a\nb"},{summary:"".padEnd(161,"x")},{summary:" "},
    {actionIds:[]},{actionIds:["inspect","inspect"]},{actionIds:["other"]}]) {
    assert.throws(()=>validate({...staticAccount,skills:[{...skill,...patch}]}),/技能/);
  }
  assert.throws(()=>validate({...staticAccount,skills:[skill,skill]}),/技能/);
  assert.throws(()=>validate({...staticAccount,actions:[{...action,expose:["panel"]}],skills:[scoped]}),/技能/);
});

test("optional plugin display summaries do not replace skill metadata or instructions", async t => {
  const {registry,source,write} = fixture(t);
  const summary = "提取状态和负责人";
  write("manifest.json",JSON.stringify({...manifest,contributes:{...manifest.contributes,skills:[{...skill,summary}]}}));
  await registry.importPlugin({archiveBuffer:packKeylinePluginDir(source).archive});
  const [record] = registry.listCapabilitySkills(slug);
  assert.equal(record.summary,summary);
  assert.equal(record.description,"Read a ticket.");
  assert.equal(record.instructions,"Review the record.");
});

test("package metadata, documents and assets follow install, restart, toggle, upgrade and removal", async t => {
  const {registry,source,dataDir,write} = fixture(t);
  const {archive} = packKeylinePluginDir(source);
  const preview = registry.inspectImport({archiveBuffer:archive});
  assert.equal(preview.contributionSummary.skills,1);
  assert.equal(preview.checksumVerified,true);
  const saved = await registry.importPlugin({archiveBuffer:archive,enable:false});
  assert.deepEqual(registry.listCapabilitySkills(slug),[]);
  await registry.togglePlugin(slug,true);
  const [record] = registry.listCapabilitySkills(slug);
  assert.deepEqual(record,{
    id, title:skill.title, description:"Read a ticket.", instructions:"Review the record.",
    directory:join(saved.packageDir,folder),
  });
  const midi = join(record.directory,"assets/score.mid");
  assert.deepEqual(readFileSync(midi),readFileSync(join(source,folder,"assets/score.mid")));
  if (process.platform !== "win32") assert.equal(statSync(join(record.directory,"scripts/run.py")).mode & 0o111,0);
  const restarted = new KeylinePluginRegistry({dataDir});
  t.after(()=>restarted.stopAll());
  restarted.loadInstalledPlugins();
  assert.deepEqual(restarted.listCapabilitySkills(slug),[record]);
  await restarted.togglePlugin(slug,false);
  assert.deepEqual(restarted.listCapabilitySkills(slug),[]);
  write("manifest.json",JSON.stringify({...manifest,version:"2.1.0"}));
  write(skill.path,document.replace("Review","Check"));
  await restarted.importPlugin({directoryPath:source});
  assert.deepEqual(restarted.listCapabilitySkills(slug),[]);
  await restarted.togglePlugin(slug,true);
  assert.equal(restarted.listCapabilitySkills(slug)[0].instructions,"Check the record.");
  await restarted.uninstallPlugin(slug);
  assert.deepEqual(restarted.listCapabilitySkills(slug),[]);
});

test("invalid skill contents and checksum changes fail before an existing package is replaced", async t => {
  const {registry,source,write} = fixture(t);
  const {archive} = packKeylinePluginDir(source);
  await registry.importPlugin({archiveBuffer:archive});
  const entries = extractZipArchive(archive);
  entries.find(e=>e.name.endsWith("guide.md")).data = Buffer.from("tampered");
  await assert.rejects(registry.importPlugin({archiveBuffer:createZipArchive(entries)}),/校验/);
  write("manifest.json",JSON.stringify({...manifest,version:"3.0.0"}));
  for (const content of ["",document.replace(id,"different"),document+"x".repeat(65536),Buffer.from([0xff])]) {
    write(skill.path,content);
    assert.throws(()=>packKeylinePluginDir(source));
    assert.throws(()=>registry.inspectImport({directoryPath:source}));
    await assert.rejects(registry.importPlugin({directoryPath:source}));
  }
  write(skill.path,document);
  write(folder+"/scripts/run.py",Buffer.from([0,1]));
  await assert.rejects(registry.importPlugin({directoryPath:source}),/UTF-8/);
  write(folder+"/scripts/run.py","pass");
  write(folder+"/nested/SKILL.md",document);
  await assert.rejects(registry.importPlugin({directoryPath:source}),/入口/);
  assert.equal(registry.getPlugin(slug).manifest.version,"2.0.0");
  assert.equal(registry.listCapabilitySkills(slug)[0].instructions,"Review the record.");
});

test("installed directory imports fail closed on asset changes or links, even after restart", async t => {
  const {registry,source,dataDir} = fixture(t);
  const installed = await registry.importPlugin({directoryPath:source});
  const root = join(installed.packageDir,"skills");
  const asset = join(installed.packageDir,folder,"references/guide.md");
  writeFileSync(asset,"replaced");
  assert.deepEqual(registry.listCapabilitySkills(slug),[]);
  const next = new KeylinePluginRegistry({dataDir});
  t.after(()=>next.stopAll());
  next.loadInstalledPlugins();
  assert.deepEqual(next.listCapabilitySkills(slug),[]);
  if (process.platform !== "win32") {
    renameSync(asset,asset+".old");
    symlinkSync(join(source,folder,"references/guide.md"),asset);
    assert.deepEqual(next.listCapabilitySkills(slug),[]);
    renameSync(root,root+".old");
    symlinkSync(join(source,"skills"),root,"dir");
    assert.deepEqual(next.listCapabilitySkills(slug),[]);
  }
});

test("legacy plugins and undeclared directories never gain implicit skills", async t => {
  const {registry,source,write} = fixture(t);
  write(skill.path,"unrelated docs");
  for (const schemaVersion of [1,2]) {
    write("manifest.json",JSON.stringify({...manifest,schemaVersion,contributes:schemaVersion===1
      ? {skills:[skill]} : {accounts:[account]}}));
    assert.equal(registry.inspectImport({directoryPath:source}).contributionSummary.skills,undefined);
    await registry.importPlugin({directoryPath:source});
    assert.deepEqual(registry.listCapabilitySkills(slug),[]);
  }
});
