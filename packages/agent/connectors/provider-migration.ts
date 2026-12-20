import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentStore } from "../store.ts";
import { KeylinePluginRegistry } from "../plugins/plugin-registry.ts";
import { KEYLINE_PLUGINS_DATA_DIR_NAME, KEYLINE_PLUGINS_DIR_NAME, KEYLINE_PLUGIN_REGISTRY_FILE } from "../plugins/types.ts";
import { providerPins } from "./provider-trust.ts";

// No SQL or keychain writes: the new packages adopt the existing identities.
// The offline cache is populated by the distributor separately from the app.
// No credentials, endpoint IDs or messages are sent to obtain public packages.
export async function migrateConnectorProviders(store: AgentStore, options: {
  directory?:string;
  download?:(slug:string)=>Promise<Buffer>;
} = {}) {
  const installed:string[]=[], missing:string[]=[];
  const platforms=new Set<string>(store.connectors.listEndpoints().map(e=>e.platform));
  if (platforms.size===0) return {installed,missing};
  const packages=join(store.dataDir,KEYLINE_PLUGINS_DIR_NAME);
  const directory=options.directory ?? join(store.dataDir,"provider-upgrades");
  const registryPath=join(packages,KEYLINE_PLUGIN_REGISTRY_FILE);
  const existing=existsSync(registryPath)?JSON.parse(readFileSync(registryPath,"utf8")).plugins:{};
  if (!existing || typeof existing!=="object" || Array.isArray(existing)) throw new Error("无法读取插件注册表，已保留原文件。");
  const registry=new KeylinePluginRegistry({dataDir:store.dataDir});
  for(const pin of providerPins){
    if (!platforms.has(pin.id) || Object.hasOwn(existing,pin.slug) ||
        existsSync(join(store.dataDir,KEYLINE_PLUGINS_DATA_DIR_NAME,".removed-"+pin.slug))) continue;
    try {
      if(existsSync(join(packages,pin.slug))) throw new Error("已有包目录，未覆盖");
      const file=join(directory,pin.filename);
      const archiveBuffer=existsSync(file)?readFileSync(file):await options.download?.(pin.slug);
      if (!archiveBuffer || createHash("sha256").update(archiveBuffer).digest("hex")!==pin.sha256)
        throw new Error("缺少匹配版本的连接器");
      await registry.importPlugin({archiveBuffer,enable:true});
      installed.push(pin.id);
    } catch {
      missing.push(pin.id);
    }
  }
  return {installed,missing};
}
