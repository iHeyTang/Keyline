// Exercise the real compiled runner against disposable old endpoints. The probe
// returns dummy host replies and uses neither a desktop account nor a keychain.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { AgentStore } from "../packages/agent/store.ts";
import { providerPins } from "../packages/agent/connectors/provider-trust.ts";
import { providerPacks } from "../packages/agent/connectors/provider-test-packs.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "keyline-upgrade-probe-"));
const runner = resolve(process.argv[2] ?? "src-tauri/runtime-dist/agent-runner.mjs");
const node = process.argv[3] ?? process.execPath;
const ids = providerPins.map(p => p.id).sort();
const {KEYLINE_PROVIDER_PACKS, ...env} = process.env;
async function probe(active) {
  const child = spawn(node,[runner,"--data-dir",dataDir],{env:{...env,HOME:dataDir},stdio:["pipe","pipe","inherit"]});
  const done = once(child,"exit");
  const timeout = setTimeout(() => child.kill(),15000);
  const results = new Map();
  const methods = ["connector_platforms_list","connector_provider_ui_list","endpoints_list","plugin_capability_list"];
  const send = packet => child.stdin.write(JSON.stringify(packet)+"\n");
  const lines = createInterface({input: child.stdout});
  methods.forEach((method,id) => send({method,id:id+1,args:{}}));
  try {
    for await (const text of lines) {
      const packet = JSON.parse(text);
      if (packet.hostCall) send({hostReply:packet.hostCall,ok:true,result:null});
      if (!packet.id) continue;
      assert.equal(packet.ok,true,packet.error);
      results.set(packet.id, packet.result);
      if (results.size === methods.length) break;
    }
    assert.equal(results.size, methods.length);
    for (const key of [1,2]) assert.deepEqual(results.get(key).map(p=>p.platform).sort(),active);
    assert.ok(results.get(1).every(p=>p.providerApi === 1 && p.isBuiltin === false));
    assert.ok(results.get(2).every(p=>p.ui?.schemaVersion === 1 && p.iconDataUrl));
    assert.deepEqual(results.get(3).map(ep=>ep.endpoint.id).sort(), active.map(id=>"old-"+id));
    console.log("compiled runner",active.length ? active.join(", ") : "fresh profile, no providers");
  } finally {
    child.stdin.end();
    const [code] = await done;
    clearTimeout(timeout);
    assert.equal(code,0);
  }
}
try {
  execFileSync(process.execPath,[fileURLToPath(new URL("./stage-connector-upgrades.mjs",import.meta.url)),providerPacks,dataDir]);
  await probe([]);
  const store = new AgentStore(dataDir);
  try {
    for (const platform of ids) {
      const endpoint = store.connectors.upsertEndpoint({endpointId:"old-"+platform,platform,label:platform,enabled:false});
      assert.equal(endpoint.id,"old-"+platform);
    }
  } finally { store.close(); }
  await probe(ids);
  await probe(ids);
} finally { rmSync(dataDir,{recursive:true,force:true}); }
