import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"kl-plugin-hardening-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test("Gemini ACP checks server, exact live tool name and run safety mode",()=>{
  const name = "kl_example_a0123456789bcdef";
  const check = (server_name,tool_name,risk,title="Query",mode="readonly") =>
    classifyAcpPermissionRequest(title,{toolCall:{kind:"other",_meta:{
      "gemini-cli":{mcp:{server_name,tool_name}},
    }}},mode,undefined,id=>id===name?risk:undefined).decision;
  assert.equal(check("keyline",name,"read"),"allow");
  assert.equal(check("keyline",name,"write"),"reject");
  assert.equal(check("keyline",name,"write","Query","workspace_write"),"allow");
  assert.equal(check("keyline",name,undefined),"reject");
  assert.equal(check("keyline",name.slice(0,-1)+"2","read"),"reject");
  assert.equal(check("foreign",name,"read","mcp__keyline__"+name),"reject");
  assert.notEqual(check("foreign",name,"read"),"allow");
  assert.notEqual(check("keyline",name+" extra","read"),"allow");
  assert.notEqual(classifyAcpPermissionRequest("Unrelated action",{
    toolCall:{kind:"other",rawInput:{server:"keyline",tool:name}},
  },"readonly",undefined,()=>"read").decision,"allow");
});

test("signed packages pin their publisher across restart and reject tampering, changed keys and unsigned replacement",async t=>{
  const root = fixture(t), source = join(root,"source");
  mkdirSync(source);
  const manifest = {schemaVersion:1,kind:"plugin",slug:"signed-demo",name:"Demo",version:"1.0.0",
    author:"Publisher",category:"tools",tagline:"test",runtime:{mode:"daemon",transport:"stdio",
      entry:"index.mjs",permissions:["net:all"]},contributes:{
        connectors:[{role:"account_bridge",capabilities:{ingestion:["pull_poll"]}}],
      }};
  writeFileSync(join(source,"manifest.json"),JSON.stringify(manifest));
  writeFileSync(join(source,"index.mjs"),"");
  const {privateKey} = generateKeyPairSync("ed25519");
  const registry = new KeylinePluginRegistry({dataDir:root});
  const pack = signingKey=>({archiveBuffer:packKeylinePluginDir(source,{signingKey}).archive,enable:false});
  const signed = pack(privateKey);
  const first = await registry.importPlugin(signed);
  assert.match(first.publisherFingerprint,/^[a-f0-9]{64}$/);
  const again = new KeylinePluginRegistry({dataDir:root});
  assert.throws(()=>again.inspectImport(pack()),/未签名/);
  await assert.rejects(again.importPlugin(pack(generateKeyPairSync("ed25519").privateKey)),/公钥指纹/);
  assert.equal((await again.importPlugin(pack(privateKey))).publisherFingerprint,first.publisherFingerprint);
  writeFileSync(join(again.packageDirFor(manifest.slug),"index.mjs"),"unexpected");
  const restarted = new KeylinePluginRegistry({dataDir:root});
  assert.ok(!restarted.loadInstalledPlugins().some(p=>p.slug===manifest.slug));
});
