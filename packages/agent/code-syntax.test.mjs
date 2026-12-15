import assert from "node:assert/strict";
import test from "node:test";
import {
  detectUnfencedCodeBlock,
  formatCode,
  formatSql,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
  shouldAutoFormatCode,
  tokenizeCode,
} from "./code-syntax.ts";

test("normalizeCodeLanguage and getCodeLanguageLabel handle common aliases cleanly", () => {
  assert.equal(normalizeCodeLanguage("language-sql"), "sql");
  assert.equal(normalizeCodeLanguage("MySQL"), "sql");
  assert.equal(normalizeCodeLanguage("postgresql"), "sql");
  assert.equal(normalizeCodeLanguage("ts"), "typescript");
  assert.equal(normalizeCodeLanguage("sh"), "bash");
  assert.equal(normalizeCodeLanguage("yml"), "yaml");
  assert.equal(normalizeCodeLanguage("plain"), "plain");
  assert.equal(normalizeCodeLanguage(undefined), "plain");

  assert.equal(getCodeLanguageLabel("sql"), "SQL");
  assert.equal(getCodeLanguageLabel("mysql"), "MySQL");
  assert.equal(getCodeLanguageLabel("postgresql"), "PostgreSQL");
  assert.equal(getCodeLanguageLabel("ts"), "TypeScript");
  assert.equal(getCodeLanguageLabel("bash"), "Bash");
  assert.equal(getCodeLanguageLabel("plain"), undefined);
  assert.equal(getCodeLanguageLabel("text"), undefined);
});

test("tokenizeCode highlights SQL DDL losslessly including keywords, types, strings, numbers, functions, and comments", () => {
  const ddl = [
    "CREATE TABLE `support_user_traffic_attribution` (",
    "  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键',",
    "  site_host VARCHAR(64) NOT NULL DEFAULT '' COMMENT '注册站点：www.superun.com / www.superun.ai',",
    "  -- Last-Touch (注册前最后一次有效外链触达)",
    "  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,",
    "  PRIMARY KEY (id)",
    ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
  ].join("\n");

  const tokens = tokenizeCode(ddl, "sql");
  assert.equal(tokens.map((t) => t.value).join(""), ddl, "tokenized output must be lossless");

  assert.ok(tokens.some((t) => t.kind === "keyword" && t.value === "CREATE"));
  assert.ok(tokens.some((t) => t.kind === "keyword" && t.value === "TABLE"));
  assert.ok(tokens.some((t) => t.kind === "property" && t.value === "`support_user_traffic_attribution`"));
  assert.ok(tokens.some((t) => t.kind === "type" && t.value === "BIGINT"));
  assert.ok(tokens.some((t) => t.kind === "type" && t.value === "VARCHAR"));
  assert.ok(tokens.some((t) => t.kind === "type" && t.value === "DATETIME"));
  assert.ok(tokens.some((t) => t.kind === "null" && t.value === "NULL"));
  assert.ok(tokens.some((t) => t.kind === "number" && t.value === "64"));
  assert.ok(tokens.some((t) => t.kind === "string" && t.value.includes("www.superun.com")));
  assert.ok(tokens.some((t) => t.kind === "comment" && t.value.startsWith("-- Last-Touch")));
  assert.ok(tokens.some((t) => t.kind === "function" && t.value === "CURRENT_TIMESTAMP"));
});

test("tokenizeCode highlights JSON, TypeScript, Python, Bash, YAML, Diff, XML, and CSS losslessly", () => {
  const samples = [
    ["json", '{"key": "value", "count": 42, "ok": true, "empty": null}'],
    ["ts", 'export async function fetchUser(id: number): Promise<User | null> {\n  // load\n  return api.get(`/users/${id}`);\n}'],
    ["python", '@dataclass\ndef greet(name: str = "world") -> bool:\n    # hi\n    return True'],
    ["bash", 'export NODE_ENV="prod"\ncurl -fsSL --retry 2 "$API_URL" | jq .status'],
    ["yaml", "service: keyline\nreplicas: 3\nenabled: true # active\nempty: null"],
    ["diff", "--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n-old()\n+new()"],
    ["html", '<!-- card --><div class="box" data-open="true">Hi</div>'],
    ["css", "@media (min-width: 640px) { .card { color: #0b5cab; gap: 8px; } }"],
  ];

  for (const [lang, sample] of samples) {
    const tokens = tokenizeCode(sample, lang);
    assert.equal(tokens.map((t) => t.value).join(""), sample, `lossless round-trip for ${lang}`);
    assert.ok(tokens.some((t) => t.kind !== "plain"), `expected highlighted tokens for ${lang}`);
  }
});

test("formatSql formats compact CREATE TABLE DDL, preserves comments and nested index columns", () => {
  const compactDdl = [
    "CREATE TABLE support_user_traffic_attribution ( id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键', user_id BIGINT NOT NULL DEFAULT 0 COMMENT '用户ID（唯一）', visitor_id VARCHAR(64) NOT NULL DEFAULT '' COMMENT '设备ID',",
    "",
    "-- Last-Touch (注册前最后一次有效外链触达)",
    "utm_source VARCHAR(64) NOT NULL DEFAULT '' COMMENT '末次来源', utm_campaign VARCHAR(128) NOT NULL DEFAULT '' COMMENT '末次活动', PRIMARY KEY (id), UNIQUE KEY uniq_user_id (user_id), KEY idx_source_campaign_reg (utm_source, utm_campaign, registered_at) ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户注册流量归因表';",
  ].join("\n");

  const formatted = formatSql(compactDdl);
  assert.equal(
    formatted,
    [
      "CREATE TABLE support_user_traffic_attribution (",
      "  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键',",
      "  user_id BIGINT NOT NULL DEFAULT 0 COMMENT '用户ID（唯一）',",
      "  visitor_id VARCHAR(64) NOT NULL DEFAULT '' COMMENT '设备ID',",
      "",
      "  -- Last-Touch (注册前最后一次有效外链触达)",
      "  utm_source VARCHAR(64) NOT NULL DEFAULT '' COMMENT '末次来源',",
      "  utm_campaign VARCHAR(128) NOT NULL DEFAULT '' COMMENT '末次活动',",
      "  PRIMARY KEY (id),",
      "  UNIQUE KEY uniq_user_id (user_id),",
      "  KEY idx_source_campaign_reg (utm_source, utm_campaign, registered_at)",
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户注册流量归因表';",
    ].join("\n"),
  );
});

test("formatSql formats SELECT, JOIN, WHERE, ALTER TABLE, INSERT, and CREATE TABLE AS SELECT cleanly", () => {
  const selectSql = "SELECT u.id, u.email, COUNT(o.id) AS cnt FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE u.status = 'active' AND u.age BETWEEN 18 AND 65 AND o.delta != -1 GROUP BY u.id, u.email ORDER BY cnt DESC LIMIT 20;";
  const formattedSelect = formatSql(selectSql);
  assert.match(formattedSelect, /^SELECT\n  u\.id,\n  u\.email,\n  COUNT\(o\.id\) AS cnt\nFROM users u\nLEFT JOIN orders o\n  ON o\.user_id = u\.id\nWHERE u\.status = 'active'\n  AND u\.age BETWEEN 18 AND 65\n  AND o\.delta != -1\nGROUP BY u\.id, u\.email\nORDER BY cnt DESC\nLIMIT 20;$/);

  const alterSql = "ALTER TABLE users ADD COLUMN role VARCHAR(32) NOT NULL DEFAULT 'member', ADD INDEX idx_role (role);";
  const formattedAlter = formatSql(alterSql);
  assert.equal(
    formattedAlter,
    [
      "ALTER TABLE users",
      "  ADD COLUMN role VARCHAR(32) NOT NULL DEFAULT 'member',",
      "  ADD INDEX idx_role (role);",
    ].join("\n"),
  );

  const ctasSql = "CREATE TABLE active_users AS SELECT id, email FROM users WHERE active = 1;";
  const formattedCtas = formatSql(ctasSql);
  assert.match(formattedCtas, /^CREATE TABLE active_users AS\nSELECT\n  id,\n  email\nFROM users\nWHERE active = 1;$/);
});

test("shouldAutoFormatCode auto-formats compact SQL/JSON while preserving already formatted multi-line code", () => {
  const compactSql = "CREATE TABLE t (id BIGINT NOT NULL, name VARCHAR(64) NOT NULL DEFAULT '', created_at DATETIME NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB;";
  assert.equal(shouldAutoFormatCode(compactSql, "sql"), true);
  assert.ok(formatCode(compactSql, "sql")?.includes("\n  name VARCHAR(64)"));

  const prettySql = [
    "CREATE TABLE t (",
    "  id BIGINT NOT NULL,",
    "  name VARCHAR(64) NOT NULL DEFAULT '',",
    "  PRIMARY KEY (id)",
    ") ENGINE=InnoDB;",
  ].join("\n");
  assert.equal(shouldAutoFormatCode(prettySql, "sql"), false);

  const compactJson = '{"table":"support_user_traffic_attribution","columns":23,"indexes":4,"engine":"InnoDB"}';
  assert.equal(shouldAutoFormatCode(compactJson, "json"), true);
  assert.ok(formatCode(compactJson, "json")?.includes('\n  "columns": 23'));

  const prettyJson = JSON.stringify({ a: 1, b: 2 }, null, 2);
  assert.equal(shouldAutoFormatCode(prettyJson, "json"), false);
});

test("detectUnfencedCodeBlock rescues raw SQL/JSON/Diff without false positives on prose or Markdown", () => {
  const rawDdl = [
    "CREATE TABLE support_user_traffic_attribution (",
    "  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '内部主键',",
    "  user_id BIGINT NOT NULL DEFAULT 0 COMMENT '用户ID（唯一）'",
    ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
  ].join("\n");
  assert.deepEqual(detectUnfencedCodeBlock(rawDdl, "展开查看完整建表 SQL"), {
    language: "sql",
    code: rawDdl,
  });

  const commentedSql = "-- 归因查询\nSELECT user_id, utm_source FROM support_user_traffic_attribution WHERE user_id > 0 LIMIT 10;";
  assert.equal(detectUnfencedCodeBlock(commentedSql)?.language, "sql");

  const rawJson = '{"version":"1.0.0","enabled":true}';
  assert.equal(detectUnfencedCodeBlock(rawJson)?.language, "json");

  const rawDiff = "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-old\n+new";
  assert.equal(detectUnfencedCodeBlock(rawDiff)?.language, "diff");

  // Already fenced Markdown must stay Markdown (not swallowed as raw code)
  const fencedMd = "```sql\nCREATE TABLE t (id BIGINT);\n```";
  assert.equal(detectUnfencedCodeBlock(fencedMd), null);

  // Normal Markdown & prose must NEVER trigger false positives
  assert.equal(detectUnfencedCodeBlock("1. 切预发版\n2. 测英文支付"), null);
  assert.equal(detectUnfencedCodeBlock("- **主站 BU1**：4/4 Pod 就绪"), null);
  assert.equal(detectUnfencedCodeBlock("| 列 | 类型 |\n| --- | --- |\n| id | BIGINT |"), null);
  assert.equal(detectUnfencedCodeBlock("Select an item from the list above to continue."), null);
  assert.equal(detectUnfencedCodeBlock("Update your profile settings after logging in."), null);
});
