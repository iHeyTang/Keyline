import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const siblings = dirname(checkout);
const workspace = basename(dirname(siblings)) === ".worktrees" ? resolve(siblings, "../..") : siblings;
const configured = process.env.KEYLINE_PROVIDER_PACKS?.trim();
const candidates = configured ? [resolve(configured)] : [
  ...new Set([siblings, join(workspace, ".worktrees/dev"), workspace]),
].map(root => join(root, "Keyline-Official-Plugins/dist/providers"));

export const providerPacks = candidates.find(path => existsSync(join(path, "catalog.json")));
if (!providerPacks) {
  throw new Error(
    "Missing connector integration fixtures. Run npm run pack:providers in Keyline-Official-Plugins " +
    "or set KEYLINE_PROVIDER_PACKS to its dist/providers directory. Checked " + candidates.join(", "),
  );
}
