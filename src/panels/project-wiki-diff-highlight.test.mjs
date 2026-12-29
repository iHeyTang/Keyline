import assert from "node:assert/strict";
import test from "node:test";
import { computeTextDiff } from "../../packages/agent/text-diff.ts";
import { agentInternalLink, buildWikiInternalUrl } from "./agent-links.ts";
import { loadWikiChangePreview } from "./project-wiki-diff-highlight.ts";

const path = "wiki/交付验收 & 回归.md";

test("wiki links preserve the selected revisions and still accept ordinary links", () => {
  const projectId = "proj:fixture";
  const plain = buildWikiInternalUrl(projectId, path);
  assert.deepEqual(agentInternalLink(plain + "#section"), { kind: "wiki", projectId, relativePath: path });
  const link = buildWikiInternalUrl(projectId, path, { seqs: [10, 8, 10] });
  assert.deepEqual(agentInternalLink(link), {
    kind: "wiki",
    projectId,
    relativePath: path,
    highlightDiff: { seqs: [8, 10] },
  });
});

test("only highlights the selected changes at their current Markdown lines", async () => {
  const frontmatter = "---\r\nowner: delivery\r\n---\r\n";
  const original = frontmatter + "# 验收\n\n原说明\n\n保留段落\n";
  const firstChange = original.replace("原说明", "首次更新");
  const unrelated = firstChange.replace("# 验收", "# 验收\n\n其他任务新增");
  const secondChange = unrelated.replace("保留段落", "保留段落\n\n第二次新增");
  const current = secondChange.replace("首次更新", "后续覆盖");
  const revisions = new Map([[7, original], [8, firstChange], [9, unrelated], [10, secondChange], [11, current]]);
  const requested = [];
  const preview = await loadWikiChangePreview(
    { seqs: [8, 10] },
    { content: current, currentRevision: 11 },
    async (fromSeq, toSeq) => {
      requested.push([fromSeq, toSeq]);
      return { ...computeTextDiff(revisions.get(fromSeq), revisions.get(toSeq)), fromSeq, toSeq };
    },
  );
  assert.deepEqual(requested, [[7, 8], [9, 10], [8, 11], [10, 11]]);
  assert.deepEqual([...preview.changedLines], [[9, "add"]]);
});

test("keeps the exact revision diff available when deleted text has no live location", async () => {
  const original = "# 验收\n\n已删除说明\n\n保留段落\n";
  const content = "# 验收\n\n保留段落\n";
  const preview = await loadWikiChangePreview(
    { seqs: [8] },
    { content, currentRevision: 8 },
    async (fromSeq, toSeq) => ({ ...computeTextDiff(original, content), fromSeq, toSeq }),
  );
  assert.equal(preview.changedLines.size, 0);
  assert.match(preview.diffs[0].unified, /^-已删除说明$/m);
});
