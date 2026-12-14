import assert from "node:assert/strict";
import test from "node:test";
import { dedupeTurnArtifacts, extractReferencedArtifactIds } from "./matter-artifacts.ts";

test("dedupeTurnArtifacts collapses identical-size twin markdown exports and repeated filenames", () => {
  const replyText = "详见 [查看 14 个 MR 的链接和逐项复核依据](keyline://artifact/art-doc-1)";
  assert.deepEqual([...extractReferencedArtifactIds(replyText)], ["art-doc-1"]);

  const deduped = dedupeTurnArtifacts(
    [
      {
        id: "art-doc-1",
        name: "12 月前的 14 个个人 MR 复核",
        mimeType: "text/markdown",
        size: 5529,
        createdAt: 1000,
      },
      {
        id: "art-file-2",
        name: "12月前个人MR复核.md",
        mimeType: "text/markdown",
        size: 5529,
        createdAt: 1010,
      },
      {
        id: "art-worktree-old",
        name: "superun-工作树清理与打开MR.md",
        mimeType: "text/markdown",
        size: 3200,
        createdAt: 900,
      },
      {
        id: "art-worktree-new",
        name: "superun-工作树清理与打开MR.md",
        mimeType: "text/markdown",
        size: 3400,
        createdAt: 1200,
      },
      {
        id: "art-img",
        name: "screenshot.png",
        mimeType: "image/png",
        size: 5529,
        createdAt: 1300,
      },
    ],
    { replyText },
  );

  // art-doc-1 kept (referenced in reply) and art-file-2 collapsed; worktree collapsed to newest; image preserved
  assert.deepEqual(
    deduped.map((a) => a.id),
    ["art-doc-1", "art-worktree-new", "art-img"],
  );
});
