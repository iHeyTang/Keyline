import test from "node:test";
import assert from "node:assert/strict";
import { candidateInput, installationHandoff } from "./recommended-handoff.ts";
import { checkInstallRequest } from "./install-continuation.ts";
import { prepareToolMaterials } from "./tool-materials.ts";

test("only checked originals go to an install preview, no host-specific references or package metadata", async () => {
  const choice = { id: "read", name: "a.txt", selectedText: "hello", path: "/private/file", contextId: "private" };
  const listing = { id: "kit:quotes", localKitId: "quotes", slug: "unrelated", description: "no" };
  const selected = [choice];
  const prepared = await prepareToolMaterials(candidateInput(listing, selected), selected,
    () => { throw Error("should not touch disk"); }, () => "");
  const handoff = installationHandoff(listing, "my question", prepared, "work", "channel:chat");
  assert.deepEqual(handoff, {
    localKitId: "quotes", question: "my question",
    materials: [{ name: "a.txt", mime: "text/plain", text: "hello" }],
    returnOrgId: "work", returnScope: "channel:chat",
  });
  checkInstallRequest(handoff, { activeOrgId: "work", channels: [{ id: "chat" }] });
  assert.throws(() => checkInstallRequest(handoff, { activeOrgId: "other", channels: [{ id: "chat" }] }));
});

test("public handoff binds the exact expected template and ignores unrelated browser scopes", () => {
  const item = { id: "v1", slug: "compare", materialInput: { extensions: ["xlsx"], maxFiles: 4, acceptsText: false } };
  assert.deepEqual(candidateInput(item, []), item.materialInput);
  assert.deepEqual(installationHandoff(item, "compare prices", [], "org", "browser:any"), {
    slug: "compare", expectedTemplateId: "v1", question: "compare prices", materials: [], returnOrgId: "org",
  });
});
