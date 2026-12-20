// Optional offline upgrade cache. This never writes the plugin registry,
// enables a provider, or accesses the agent database or credential store.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { providerPins } from "../packages/agent/connectors/provider-trust.ts";

const [source, dataDir] = process.argv.slice(2);
if (!source || !dataDir) throw new Error("Usage: node scripts/stage-connector-upgrades.mjs <packages> <agent-data-dir>");
const archives = providerPins.map(({ filename, sha256 }) => {
  const bytes = readFileSync(join(resolve(source), filename));
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Unverified connector package " + filename);
  }
  return { filename, bytes };
});
const target = join(resolve(dataDir), "provider-upgrades");
mkdirSync(target, { recursive: true, mode: 0o700 });
for (const {filename, bytes} of archives) {
  const temp = join(target, randomUUID() + ".tmp");
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  renameSync(temp, join(target, filename));
}
console.log("Verified and staged", archives.length, "external connector packages.");
