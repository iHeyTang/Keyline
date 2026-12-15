import assert from "node:assert/strict";
import test from "node:test";
import {
  extractApprovalTextSegments,
  extractFirstApprovalExternalUrl,
  formatCompactExternalUrl,
  formatSecretGuidanceMarkdown,
  linkifyApprovalTextToMarkdown,
  normalizeApprovalExternalUrl,
} from "./approval-links.ts";

test("normalizeApprovalExternalUrl accepts safe https/http and bare domain URLs while rejecting unsafe schemes and code identifiers", () => {
  assert.equal(
    normalizeApprovalExternalUrl("https://github.com/settings/personal-access-tokens/new"),
    "https://github.com/settings/personal-access-tokens/new",
  );
  assert.equal(
    normalizeApprovalExternalUrl("github.com/settings/personal-access-tokens/new"),
    "https://github.com/settings/personal-access-tokens/new",
  );
  assert.equal(
    normalizeApprovalExternalUrl("open.feishu.cn/app"),
    "https://open.feishu.cn/app",
  );
  assert.equal(
    normalizeApprovalExternalUrl("www.github.com"),
    "https://www.github.com/",
  );
  assert.equal(normalizeApprovalExternalUrl("javascript:alert(1)"), undefined);
  assert.equal(normalizeApprovalExternalUrl("file:///etc/passwd"), undefined);
  assert.equal(normalizeApprovalExternalUrl("https://user:pass@github.com/a"), undefined);
  assert.equal(normalizeApprovalExternalUrl("iHeyTang/mofli-deskpet"), undefined);
  assert.equal(normalizeApprovalExternalUrl("ctx.secrets"), undefined);
  assert.equal(normalizeApprovalExternalUrl("src/index.ts"), undefined);
  assert.equal(normalizeApprovalExternalUrl("package.json"), undefined);
});

test("extractApprovalTextSegments handles bare URLs in CJK parens, explicit URLs, balanced parens, Markdown links, and ignores non-URLs", () => {
  const sample = "在 GitHub 的 Fine-grained personal access tokens 页面（github.com/settings/personal-access-tokens/new）创建令牌，读取 iHeyTang/mofli-deskpet 或 ctx.secrets，勿联 user@github.com。";
  const segments = extractApprovalTextSegments(sample);
  const links = segments.filter((s) => s.kind === "link");
  assert.equal(links.length, 1);
  assert.equal(links[0].label, "github.com/settings/personal-access-tokens/new");
  assert.equal(links[0].href, "https://github.com/settings/personal-access-tokens/new");
  assert.equal(links[0].external, true);
  assert.equal(
    extractFirstApprovalExternalUrl(sample),
    "https://github.com/settings/personal-access-tokens/new",
  );

  // Explicit URL inside ASCII parentheses & URL containing balanced parentheses
  const parenText = "See (https://en.wikipedia.org/wiki/Token_(computing)) and [控制台](https://console.cloud.google.com/apis/credentials).";
  const parenLinks = extractApprovalTextSegments(parenText).filter((s) => s.kind === "link");
  assert.deepEqual(parenLinks, [
    {
      kind: "link",
      label: "https://en.wikipedia.org/wiki/Token_(computing)",
      href: "https://en.wikipedia.org/wiki/Token_(computing)",
      external: true,
    },
    {
      kind: "link",
      label: "控制台",
      href: "https://console.cloud.google.com/apis/credentials",
      external: true,
    },
  ]);

  // Internal keyline:// link
  const internalLinks = extractApprovalTextSegments("打开 [工作区](keyline://tools) 查看").filter((s) => s.kind === "link");
  assert.deepEqual(internalLinks, [
    { kind: "link", label: "工作区", href: "keyline://tools", external: false },
  ]);
});

test("linkifyApprovalTextToMarkdown converts bare URLs cleanly while skipping code spans and staying idempotent", () => {
  const input = "在页面（github.com/settings/personal-access-tokens/new）生成令牌，不要改 `github.com/in-code` 里的代码。";
  const linked = linkifyApprovalTextToMarkdown(input);
  assert.equal(
    linked,
    "在页面（[github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new)）生成令牌，不要改 `github.com/in-code` 里的代码。",
  );
  // Idempotent on second pass
  assert.equal(linkifyApprovalTextToMarkdown(linked), linked);
});

test("formatSecretGuidanceMarkdown deduplicates actionUrl already present in summary and appends button link when absent", () => {
  const withExisting = formatSecretGuidanceMarkdown({
    summary: "前往 github.com/settings/personal-access-tokens/new 创建只读令牌。",
    actionUrl: "https://github.com/settings/personal-access-tokens/new",
    actionLabel: "打开 GitHub 令牌页面",
  });
  assert.equal(
    withExisting,
    "前往 [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new) 创建只读令牌。",
  );

  const withSeparateUrl = formatSecretGuidanceMarkdown({
    title: "配置 GitHub 只读令牌",
    summary: "请选择 Public repositories 公开仓库只读权限。",
    actionUrl: "https://github.com/settings/personal-access-tokens/new",
    actionLabel: "打开 GitHub 令牌页面",
    includeTitle: true,
  });
  assert.equal(
    withSeparateUrl,
    "**配置 GitHub 只读令牌**\n\n请选择 Public repositories 公开仓库只读权限。\n\n[打开 GitHub 令牌页面 ↗](https://github.com/settings/personal-access-tokens/new)",
  );

  assert.equal(
    formatCompactExternalUrl("https://github.com/settings/personal-access-tokens/new"),
    "github.com/settings/personal-access-tokens/new",
  );
});
