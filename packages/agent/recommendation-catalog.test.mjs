import { test } from "node:test";
import assert from "node:assert/strict";
import { availableListings, officialKitArchive } from "./recommendation-catalog.ts";

const kit = { listing: { localKitId: "local", slug: "local", title: "Local" }, toolSlug: "quotes",
  filename: "test.kpack", archiveBase64: "sensitive" };
const item = { id: "team", slug: "remote", kind: "tool", official: true, visibility: "public",
  moderationStatus: "approved", downloadUrl: "sensitive", authorName: "test" };

test("directory never returns private listings, unapproved items, package bytes, or arbitrary file paths", () => {
  const entries = availableListings([], [], [], [
    item, { ...item, official: false }, { ...item, visibility: "unlisted" }, { ...item, spaceId: "a" },
    { ...item, moderationStatus: "removed" }, { ...item, slug: kit.listing.slug },
  ], [kit]);
  assert.deepEqual(entries.map(e => e.slug), ["local", "remote"]);
  assert.doesNotMatch(JSON.stringify(entries), /sensitive/);
  assert.throws(() => officialKitArchive("../unexpected.kpack"));
});

test("installed and disabled tools are not offered again but a deleted tool can be reinstalled", () => {
  const receipt = { templateId: "team", templateSlug: "remote", entityIds: { tools: ["old"], partners: ["saved"] } };
  const tools = [{ id: "old", slug: "renamed" }, { id: "disabled", slug: "quotes", enabled: false }];
  assert.equal(availableListings(tools, [], [receipt], [item], [kit]).length, 0);
  assert.equal(availableListings([], [{ id: "saved" }], [receipt], [item], [kit]).length, 2);
});
