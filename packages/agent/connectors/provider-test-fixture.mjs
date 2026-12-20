// Import this module only in integration suites that exercise external providers.
// A source checkout alone must never register a provider in production or other tests.
import { rmSync } from "node:fs";
import { after } from "node:test";
import { providerPacks } from "./provider-test-packs.mjs";
import { loadProviderFixtures } from "./provider-fixture-utils.mjs";
import { providerExports } from "./provider-runtime.ts";

export const providerRoot = loadProviderFixtures(providerPacks);
after(() => rmSync(providerRoot, { recursive: true, force: true }));
export { providerExports, providerPacks };
