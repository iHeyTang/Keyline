import { createHash } from "node:crypto";
import { isBuiltin, createRequire } from "node:module";
import { compileFunction } from "node:vm";
import { join } from "node:path";
import * as sdk from "./provider-sdk.ts";
import { historicalProviderPins, providerPins } from "./provider-trust.ts";
import type { ConnectorProvider } from "./provider-runtime.ts";

type File = { name:string; data:Buffer };
const sha = (data:Buffer|string) => createHash("sha256").update(data).digest("hex");
export function packageDigest(entries: readonly File[]): string {
  const files = entries.map(({ name, data }) => [name, sha(data)]);
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha(JSON.stringify(files));
}
export function verifyProviderPackage(slug:string, id:string|undefined, entries: readonly File[], installedDigest?:string) {
  const pin = providerPins.find(p=>p.slug===slug);
  const historical = historicalProviderPins.some(p=>p.slug===slug);
  if (!pin && !historical && !id) return;
  const digest = packageDigest(entries);
  if (pin && pin.id === id && pin.digest === digest) return;
  // A registry record alone cannot authorize code. Require the same reviewed
  // package (including its manifest/version) that was installed previously.
  if (installedDigest === digest && historicalProviderPins.some(previous =>
    previous.slug === slug && previous.id === id && previous.digest === digest)) return;
  throw new Error("无法验证连接器插件来源或版本，旧账号不会转交给该包。");
}

// This is a privileged extension point for reviewed code, not a sandbox.
// The executable, manifest, UI and resources are pinned together. Do not use
// a checksum supplied by a plugin, installation or registry as a trust root.
export function readProvider(dir:string, entries:readonly File[], installedDigest?:string):ConnectorProvider {
  const file = (name:string) => entries.find(e=>e.name===name)?.data;
  const manifest = JSON.parse(file("manifest.json")!.toString());
  const {id,entry}=manifest.contributes.provider;
  verifyProviderPackage(manifest.slug,id,entries,installedDigest);
  const trusted = providerPins.some(p=>p.id===id && p.slug===manifest.slug)
    || (Boolean(installedDigest) && historicalProviderPins.some(p=>p.id===id && p.slug===manifest.slug && p.digest===installedDigest));
  if (!id || !trusted) throw new Error("未受信的连接器");
  const localRequire = createRequire(import.meta.url);
  const module = {exports:{} as {default:ConnectorProvider}};
  const fn = compileFunction(file(entry)!.toString("utf8"), ["module","exports","require","__dirname","__filename"], {filename:join(dir,entry)});
  fn(module,module.exports,(specifier:string)=>{
    if (specifier==="@keyline/provider-sdk") return sdk;
    if (isBuiltin(specifier)) return localRequire(specifier);
    throw new Error("插件包缺少依赖 "+specifier);
  },dir,join(dir,entry));
  const provider=module.exports.default;
  if (provider?.meta?.platform!==id || provider.plugin?.platform!==id) throw new Error("连接器平台标识不符");
  const icon=file(manifest.icon);
  const iconDataUrl=icon ? "data:image/"+(manifest.icon.endsWith(".png")?"png":"svg+xml")+";base64,"+icon.toString("base64") : undefined;
  const ui=file("ui/index.json");
  return {...provider,ui:ui?JSON.parse(ui.toString()):undefined,
    meta:{...provider.meta,pluginSlug:manifest.slug,pluginVersion:manifest.version,iconDataUrl}};
}
