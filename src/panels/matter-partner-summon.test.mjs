import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildCanonicalPartnerHref,
  buildMatterPartnerSummonDraft,
  extractPartnerTaskFromMarkdownContext,
} from "./matter-partner-summon.ts";

const AGENTS = [
  { id: "agent:dev", slug: "superun-dev", name: "superun 开发工程师", archived: false },
  { id: "agent:43d36d85-541", slug: "superun-ops", name: "superun 运维工程师", archived: false },
  { id: "agent:qa", slug: "superun-qa", name: "测试专家", archived: false },
  { id: "agent:old", slug: "old-ops", name: "归档运维", archived: true },
];

test("buildMatterPartnerSummonDraft formats in-task @mention cleanly and preserves manual user edits", () => {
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

  // 6. Inferred prefill never overwrites text the user manually typed, but cleanly swaps untouched auto-prefill
  assert.equal(
    buildMatterPartnerSummonDraft("帮我先回滚一下", ops, AGENTS, "Glow 发布生产", { inferred: true }),
    "@superun 运维工程师 帮我先回滚一下",
  );
  const auto1 = buildMatterPartnerSummonDraft("", ops, AGENTS, "Glow 发布生产", { inferred: true });
  assert.equal(auto1, "@superun 运维工程师 Glow 发布生产");
  assert.equal(
    buildMatterPartnerSummonDraft(auto1, qa, AGENTS, "请回归英文真机登录流程", {
      inferred: true,
      lastAutoText: auto1,
    }),
    "@测试专家 请回归英文真机登录流程",
  );
});

test("extractPartnerTaskFromMarkdownContext extracts actionable task from surrounding prose and bullets", () => {
  // 1. Exact screenshot bullet with parenthetical context + delegation clause
  const screenshotMd = [
    "距离重新提审只剩最后 3 步收口",
    "1. **Glow 发布生产**（把 `!2613 + !2620` 推上 `www.superun.com` 生产，提审前必须生效；需要的话你确认授权，可以交 [superun 运维工程师](keyline://agent/43d36d85-541) 发并验收线上两个协议页与入口限制）。",
    "2. 核对 App Store Connect 后台：",
  ].join("\n");
  assert.equal(
    extractPartnerTaskFromMarkdownContext(screenshotMd, {
      href: "keyline://agent/43d36d85-541",
      labelText: "superun 运维工程师",
    }),
    "Glow 发布生产（把 !2613 + !2620 推上 www.superun.com 生产，提审前必须生效），请发并验收线上两个协议页与入口限制",
  );

  // 2. Direct verb after partner
  const directVerbMd = "接下来建议让 [superun 运维工程师](keyline://agent/ops) 把 !2613 和 !2620 发布到生产环境并验证 HTTPS 证书。";
  assert.equal(
    extractPartnerTaskFromMarkdownContext(directVerbMd, { href: "keyline://agent/ops" }),
    "请把 !2613 和 !2620 发布到生产环境并验证 HTTPS 证书",
  );

  // 3. Task described before partner in the same sentence
  const taskBeforeMd = "把 !2613 和 !2620 发布到生产环境并验收，这部分建议交给 [superun 运维工程师](keyline://agent/ops) 处理。";
  assert.equal(
    extractPartnerTaskFromMarkdownContext(taskBeforeMd, { href: "keyline://agent/ops" }),
    "把 !2613 和 !2620 发布到生产环境并验收",
  );

  // 4. Bullet with bold label + colon
  const labeledBulletMd = "- **线上发布**：请 [superun 运维工程师](keyline://agent/ops) 执行灰度发布并观察错误日志 10 分钟。";
  assert.equal(
    extractPartnerTaskFromMarkdownContext(labeledBulletMd, { href: "keyline://agent/ops" }),
    "线上发布：执行灰度发布并观察错误日志 10 分钟",
  );

  // 5. Preceding sentence in the same paragraph supplies the task
  const twoSentenceMd = "需要把登录接口的 502 问题定位并修复。这一步建议交给 [superun 运维工程师](keyline://agent/ops) 处理。";
  assert.equal(
    extractPartnerTaskFromMarkdownContext(twoSentenceMd, { href: "keyline://agent/ops" }),
    "需要把登录接口的 502 问题定位并修复",
  );

  // 6. Markdown GFM table row
  const tableMd = [
    "| 事项 | 伙伴 | 具体动作 |",
    "| --- | --- | --- |",
    "| Glow 生产发布 | [superun 运维工程师](keyline://agent/ops) | 推送 !2613 + !2620 并验收协议页 |",
  ].join("\n");
  assert.equal(
    extractPartnerTaskFromMarkdownContext(tableMd, { href: "keyline://agent/ops" }),
    "Glow 生产发布：推送 !2613 + !2620 并验收协议页",
  );

  // 7. Parent bullet with indented child checklist
  const nestedBulletsMd = [
    "- 交由 [测试专家](keyline://agent/qa) 验证：",
    "  - 英文真机回归登录流程",
    "  - 检查 5.1.2(i) 弹窗文案",
  ].join("\n");
  assert.equal(
    extractPartnerTaskFromMarkdownContext(nestedBulletsMd, { href: "keyline://agent/qa" }),
    "请验证：英文真机回归登录流程；检查 5.1.2(i) 弹窗文案",
  );

  // 8. English sentence
  const enMd = "You can ask [DevOps Engineer](keyline://agent/ops) to deploy !2613 and verify the privacy policy pages.";
  assert.equal(
    extractPartnerTaskFromMarkdownContext(enMd, { href: "keyline://agent/ops" }),
    "deploy !2613 and verify the privacy policy pages",
  );

  // 9. Uses exact startOffset/endOffset when the same partner appears twice in one message
  const duplicateMd = [
    "1. 第一步：请 [superun 运维工程师](keyline://agent/ops) 清理测试环境缓存。",
    "2. 第二步：请 [superun 运维工程师](keyline://agent/ops) 发布 Glow 生产版本并核对监控。",
  ].join("\n");
  const secondToken = "[superun 运维工程师](keyline://agent/ops)";
  const secondStart = duplicateMd.lastIndexOf(secondToken);
  assert.equal(
    extractPartnerTaskFromMarkdownContext(duplicateMd, {
      href: "keyline://agent/ops",
      startOffset: secondStart,
      endOffset: secondStart + secondToken.length,
    }),
    "第二步：发布 Glow 生产版本并核对监控",
  );

  // 10. Does not confuse a roster mention in an earlier clause with an actionable handoff clause
  const mixedClauseMd = "当前负责人 [superun 开发工程师](keyline://agent/dev) 负责打包，建议由 [superun 运维工程师](keyline://agent/ops) 发布生产并验收。";
  assert.equal(
    extractPartnerTaskFromMarkdownContext(mixedClauseMd, { href: "keyline://agent/ops" }),
    "当前负责人 superun 开发工程师 负责打包，请发布生产并验收",
  );
});

test("extractPartnerTaskFromMarkdownContext returns undefined when no concrete task is provided", () => {
  const nonTaskCases = [
    "当前协作伙伴：[superun 运维工程师](keyline://agent/ops)",
    "已完成，如有需要可以随时找 [superun 运维工程师](keyline://agent/ops)。",
    "这一步之前由 [superun 运维工程师](keyline://agent/ops) 完成。",
    "已创建新伙伴 [superun 运维工程师](keyline://agent/ops)。",
    "[superun 运维工程师](keyline://agent/ops)",
    "可以联系 [superun 运维工程师](keyline://agent/ops) 协助。",
    "团队成员包括 [superun 开发工程师](keyline://agent/dev) 和 [superun 运维工程师](keyline://agent/ops)。",
  ];
  for (const md of nonTaskCases) {
    assert.equal(
      extractPartnerTaskFromMarkdownContext(md, { href: "keyline://agent/ops" }),
      undefined,
      `expected undefined for non-task context: ${md}`,
    );
  }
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

test("UI wiring: inline partner pill renders avatar + infers task, composer shows inline avatar without redundant intervene chip", () => {
  const refSrc = readFileSync(new URL("./AgentReferenceLink.tsx", import.meta.url), "utf8");
  assert.match(refSrc, /import \{ PartnerAvatar \} from "\.\/PartnerAvatar"/);
  assert.match(refSrc, /<PartnerAvatar[\s\S]*agent=\{resolved\}/);
  assert.match(refSrc, /extractPartnerTaskFromMarkdownContext/);
  assert.match(refSrc, /matterReply\.onSummonPartner/);
  assert.match(refSrc, /!canSummonInMatter && \(\s*<span className="agent-partner-pill-arrow"/);

  const composerSrc = readFileSync(new URL("./AgentComposer.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(composerSrc, /partner-intervene/, "redundant intervene chip above composer must be removed");
  assert.match(composerSrc, /agent-syntax-partner-at-glyph/, "composer backdrop must keep transparent @ glyph for exact caret alignment");
  assert.match(composerSrc, /className="agent-syntax-partner-avatar"/, "composer partner highlight must render PartnerAvatar");

  const xraySrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  assert.match(xraySrc, /onSummonPartner=\{handleSummonPartner\}/);
  assert.doesNotMatch(xraySrc, /defaultPartnerId=/);
});
