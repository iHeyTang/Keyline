import assert from "node:assert/strict";
import test from "node:test";
import { checkCopilotAuth } from "./copilot-control.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("Copilot uses browser OAuth and probes the SDK without starting a session or returning account details", async (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-copilot-auth-");
  const entry = RUNTIME_CATALOG_BY_PRESET.get("copilot");
  assert.equal(entry.packageSpec.packageName, "@github/copilot");
  assert.equal(entry.authSpec.mode, "browser_oauth");
  assert.deepEqual(entry.authSpec.loginArgs, ["login", "--web-flow"]);
  const command = writeMockRuntime(dir, "copilot", `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "--headless --no-auto-update --stdio") process.exit(2);
const frame = msg => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  return "Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body;
};
process.stdin.once("data", chunk => {
  const request = JSON.parse(String(chunk).split("\\r\\n\\r\\n")[1]);
  if (request.method !== "auth.getStatus") process.exit(3);
  if (process.env.FIXTURE_STATUS === "broken") return process.exit(0);
  const data = frame({ method: "progress", params: { message: "处理中" } })
    + frame({ id: request.id, result: { isAuthenticated: JSON.parse(process.env.FIXTURE_STATUS), login: "private@example.test" } });
  process.stdout.write(data.slice(0, 6));
  setTimeout(() => process.stdout.write(data.slice(6)), 5);
});
`);
  for (const [fixture, expected] of [
    ["true", "authenticated"], ["false", "unauthenticated"], ['"false"', "unknown"], ["broken", "unknown"],
  ]) {
    const status = await checkCopilotAuth(command, { ...process.env, HOME: dir, FIXTURE_STATUS: fixture });
    assert.equal(status, expected);
  }
});
