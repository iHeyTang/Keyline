import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  filterSharedEntriesByOrigin,
  resolveDocumentOrigin,
  resolveFilterForDocCreate,
  resolveFilterForRevealedOrigin,
} from "./conversation-files-model.ts";

test("resolveDocumentOrigin classifies user-authored docs as user and partner/system docs as agent", () => {
  assert.equal(resolveDocumentOrigin({ authorType: "user" }), "user");
  assert.equal(resolveDocumentOrigin({ authorType: "agent" }), "agent");
  assert.equal(resolveDocumentOrigin({ authorType: undefined }), "agent");
});

test("filterSharedEntriesByOrigin separates partner deliverables from user-sent files", () => {
  const entries = [
    { id: "doc-1", origin: "agent" },
    { id: "img-1", origin: "user" },
    { id: "pdf-1", origin: "agent" },
    { id: "doc-2", origin: "user" },
  ];

  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "all").map((e) => e.id),
    ["doc-1", "img-1", "pdf-1", "doc-2"],
  );
  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "agent").map((e) => e.id),
    ["doc-1", "pdf-1"],
  );
  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "user").map((e) => e.id),
    ["img-1", "doc-2"],
  );
  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "local").map((e) => e.id),
    ["doc-1", "img-1", "pdf-1", "doc-2"],
  );
});

test("resolveFilterForRevealedOrigin and resolveFilterForDocCreate preserve compatible tabs and fall back to all", () => {
  assert.equal(resolveFilterForRevealedOrigin("all", "agent"), "all");
  assert.equal(resolveFilterForRevealedOrigin("agent", "agent"), "agent");
  assert.equal(resolveFilterForRevealedOrigin("user", "agent"), "all");
  assert.equal(resolveFilterForRevealedOrigin("local", "user"), "all");

  assert.equal(resolveFilterForDocCreate("user"), "user");
  assert.equal(resolveFilterForDocCreate("all"), "all");
  assert.equal(resolveFilterForDocCreate("agent"), "all");
  assert.equal(resolveFilterForDocCreate("local"), "all");
});

test("ConversationFilesExtension uses single-row origin filter bar (all / agent / user | local)", () => {
  const extSrc = fs.readFileSync(
    path.join(import.meta.dirname, "ConversationFilesExtension.tsx"),
    "utf8",
  );
  assert.match(extSrc, /selectFileFilter\("agent"\)/);
  assert.match(extSrc, /selectFileFilter\("user"\)/);
  assert.match(extSrc, /tr\("伙伴交付", "Delivered"\)/);
  assert.match(extSrc, /tr\("我发送", "Sent by Me"\)/);
  assert.doesNotMatch(extSrc, /selectFileFilter\("media"\)/);
  assert.doesNotMatch(extSrc, /selectFileFilter\("other"\)/);
});
