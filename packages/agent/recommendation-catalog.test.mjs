import { test } from "node:test";
import assert from "node:assert/strict";
import { availableListings, officialKitArchive } from "./recommendation-catalog.ts";

const item = { id: "team", slug: "remote", kind: "tool", official: true, visibility: "public",
  moderationStatus: "approved", downloadUrl: "sensitive", authorName: "test" };

test("directory never returns private listings, unapproved items, package bytes, or arbitrary file paths", () => {
  const entries = availableListings([], [], [], [
    item, { ...item, official: false }, { ...item, visibility: "unlisted" }, { ...item, spaceId: "a" },
    { ...item, moderationStatus: "removed" },
  ]);
  assert.deepEqual(entries.map(e => e.slug), ["remote"]);
  assert.doesNotMatch(JSON.stringify(entries), /sensitive/);
  for (const id of ["keyline-purchase-comparison", "keyline-store-insights", "../unexpected.kpack"]) {
    assert.throws(() => officialKitArchive(id), /请从广场获取套装/);
  }
});

test("installed and disabled tools are not offered again but a deleted tool can be reinstalled", () => {
  const receipt = { templateId: "team", templateSlug: "remote", entityIds: { tools: ["old"], partners: ["saved"] } };
  assert.equal(availableListings([{ id: "old", slug: "renamed" }], [], [receipt], [item]).length, 0);
  assert.equal(availableListings([{ id: "disabled", slug: "remote", enabled: false }], [], [], [item]).length, 0);
  assert.equal(availableListings([], [{ id: "saved" }], [receipt], [item]).length, 1);
});
