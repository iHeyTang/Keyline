import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildCanonicalPartnerHref,
  buildMatterPartnerSummonDraft,
  removeMatterPartnerMention,
  resolveMatterComposerTargetAgent,
} from "./matter-partner-summon.ts";

const AGENTS = [
  { id: "agent:dev", slug: "superun-dev", name: "superun 开发工程师", archived: false },
  { id: "agent:43d36d85-541", slug: "superun-ops", name: "superun 运维工程师", archived: false },
  { id: "agent:qa", slug: "superun-qa", name: "测试专家", archived: false },
  { id: "agent:old", slug: "old-ops", name: "归档运维", archived: true },
];

test("buildMatterPartnerSummonDraft formats in-task @mention cleanly across draft states", () => {
  const ops = AGENTS[1];
  const qa = AGENTS[2];

  // 1. Empty draft inserts @name + trailing space
  assert.equal(
    buildMatterPartnerSummonDraft("", ops, AGENTS),
    "@superun 运维工程师 ",
  );

  // 2. Existing typed instructions are preserved after @name
  assert.equal(
    buildMatterPartnerSummonDraft("把 Glow 发布生产并验收", ops, AGENTS),
    "@superun 运维工程师 把 Glow 发布生产并验收",
  );

  // 3. Re-clicking same partner is idempotent (no duplicate @mention)
  assert.equal(
    buildMatterPartnerSummonDraft("@superun 运维工程师 把 Glow 发生产", ops, AGENTS),
    "@superun 运维工程师 把 Glow 发生产",
  );
  assert.equal(
    buildMatterPartnerSummonDraft("@superun 运维工程师", ops, AGENTS),
    "@superun 运维工程师 ",
  );

  // 4. Switching partner when composer only has a bare @OtherPartner replaces cleanly
  assert.equal(
    buildMatterPartnerSummonDraft("@测试专家 ", ops, AGENTS),
    "@superun 运维工程师 ",
  );
  assert.equal(
    buildMatterPartnerSummonDraft("@superun 运维工程师 ", qa, AGENTS),
    "@测试专家 ",
  );

  // 5. Prefill attaches cleanly without duplicating @mention
  assert.equal(
    buildMatterPartnerSummonDraft("", ops, AGENTS, "把 Glow 发上生产并验收协议页"),
    "@superun 运维工程师 把 Glow 发上生产并验收协议页",
  );
  assert.equal(
    buildMatterPartnerSummonDraft("", ops, AGENTS, "@superun 运维工程师 验收线上页面"),
    "@superun 运维工程师 验收线上页面",
  );
});

test("resolveMatterComposerTargetAgent identifies single non-owner intervening partner", () => {
  // Single non-owner partner (multi-word name with spaces)
  assert.equal(
    resolveMatterComposerTargetAgent("@superun 运维工程师 帮我发生产", AGENTS, "agent:dev")?.id,
    "agent:43d36d85-541",
  );

  // Mentioning the task's own owner does not trigger non-owner intervention banner
  assert.equal(
    resolveMatterComposerTargetAgent("@superun 开发工程师 继续打包", AGENTS, "agent:dev"),
    undefined,
  );

  // Multiple distinct partners stays with owner orchestration
  assert.equal(
    resolveMatterComposerTargetAgent("请 @superun 运维工程师 和 @测试专家 一起验收", AGENTS, "agent:dev"),
    undefined,
  );

  // Archived partner is ignored
  assert.equal(
    resolveMatterComposerTargetAgent("@归档运维 处理下", AGENTS, "agent:dev"),
    undefined,
  );

  // Plain text without mentions returns undefined
  assert.equal(
    resolveMatterComposerTargetAgent("继续推进打包", AGENTS, "agent:dev"),
    undefined,
  );
});

test("removeMatterPartnerMention strips mention token cleanly while preserving remaining text", () => {
  const ops = AGENTS[1];
  assert.equal(
    removeMatterPartnerMention("@superun 运维工程师 把 Glow 发上生产", ops),
    "把 Glow 发上生产",
  );
  assert.equal(
    removeMatterPartnerMention("@superun 运维工程师 ", ops),
    "",
  );
  assert.equal(
    removeMatterPartnerMention("请 @superun 运维工程师 检查线上协议页", ops),
    "请 检查线上协议页",
  );
});

test("buildCanonicalPartnerHref builds canonical agent deep links", () => {
  assert.equal(
    buildCanonicalPartnerHref("agent:43d36d85-541", "chat"),
    "keyline://agent/agent%3A43d36d85-541",
  );
  assert.equal(
    buildCanonicalPartnerHref("agent:43d36d85-541", "config"),
    "keyline://agent/agent%3A43d36d85-541/config",
  );
  assert.equal(
    buildCanonicalPartnerHref("agent:43d36d85-541", "chat", "发生产"),
    "keyline://agent/agent%3A43d36d85-541?prefill=%E5%8F%91%E7%94%9F%E4%BA%A7",
  );
});

test("inline partner pill renders PartnerAvatar and supports in-task summon without jump-out arrow", () => {
  const refSrc = readFileSync(new URL("./AgentReferenceLink.tsx", import.meta.url), "utf8");
  assert.match(refSrc, /import \{ PartnerAvatar \} from "\.\/PartnerAvatar"/);
  assert.match(refSrc, /<PartnerAvatar[\s\S]*agent=\{resolved\}/);
  assert.match(refSrc, /matterReply\.onSummonPartner/);
  assert.match(refSrc, /!canSummonInMatter && \(\s*<span className="agent-partner-pill-arrow"/);

  const xraySrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  assert.match(xraySrc, /onSummonPartner=\{handleSummonPartner\}/);
  assert.match(xraySrc, /defaultPartnerId=\{owner\?\.id\}/);
});
