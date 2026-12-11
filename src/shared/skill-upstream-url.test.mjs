import test from "node:test";
import assert from "node:assert/strict";
import { formatSkillUpstreamLabel, resolveSkillUpstreamUrl } from "./skill-upstream-url.ts";

test("resolveSkillUpstreamUrl builds direct GitHub folder URL when subpath is present", () => {
  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "github",
      repoUrl: "https://github.com/anthropics/skills",
      repoSlug: "anthropics/skills",
      ref: "main",
      subpath: "skills/doc-coauthoring",
    }),
    "https://github.com/anthropics/skills/tree/main/skills/doc-coauthoring",
  );
});

test("resolveSkillUpstreamUrl converts SSH GitHub repoUrl and handles root skill", () => {
  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "github",
      repoUrl: "git@github.com:anthropics/skills.git",
      repoSlug: "anthropics/skills",
      ref: "main",
      subpath: "",
    }),
    "https://github.com/anthropics/skills",
  );
});

test("resolveSkillUpstreamUrl encodes ref and subpath segments safely", () => {
  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "github",
      repoUrl: "https://github.com/owner/repo",
      repoSlug: "owner/repo",
      ref: "release/v1.0",
      subpath: "skills/my skill",
    }),
    "https://github.com/owner/repo/tree/release/v1.0/skills/my%20skill",
  );
});

test("resolveSkillUpstreamUrl resolves SkillHub links directly or from slug", () => {
  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "skillhub",
      repoUrl: "https://skillhub.cn/skills/dev-god",
      repoSlug: "@ake/dev-god",
      ref: "skillhub",
      subpath: "dev-god",
      skillhubSlug: "dev-god",
    }),
    "https://skillhub.cn/skills/dev-god",
  );

  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "skillhub",
      repoUrl: "",
      ref: "skillhub",
      subpath: "dev-god",
      skillhubSlug: "dev-god",
    }),
    "https://skillhub.cn/skills/dev-god",
  );
});

test("resolveSkillUpstreamUrl supports GitLab, Gitee, generic HTTPS git, and rejects file or credential URLs", () => {
  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "git",
      repoUrl: "git@gitlab.com:team/skills.git",
      ref: "main",
      subpath: "skills/review",
    }),
    "https://gitlab.com/team/skills/-/tree/main/skills/review",
  );

  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "git",
      repoUrl: "https://gitee.com/org/skills.git",
      ref: "master",
      subpath: "skills/audit",
    }),
    "https://gitee.com/org/skills/tree/master/skills/audit",
  );

  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "git",
      repoUrl: "https://git.corp.internal/ai/skills.git",
      ref: "main",
      subpath: "skills/internal",
    }),
    "https://git.corp.internal/ai/skills",
  );

  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "git",
      repoUrl: "file:///tmp/local-skills-repo",
      ref: "main",
      subpath: "skills/test",
    }),
    null,
  );

  assert.equal(
    resolveSkillUpstreamUrl({
      kind: "git",
      repoUrl: "https://user:token@git.example.com/team/skills.git",
      ref: "main",
      subpath: "",
    }),
    null,
  );
});

test("formatSkillUpstreamLabel formats SkillHub and Git labels", () => {
  assert.equal(
    formatSkillUpstreamLabel({
      kind: "skillhub",
      repoUrl: "https://skillhub.cn/skills/dev-god",
      repoSlug: "@ake/dev-god",
    }),
    "SkillHub",
  );
  assert.equal(
    formatSkillUpstreamLabel({
      kind: "github",
      repoUrl: "https://github.com/anthropics/skills",
      repoSlug: "anthropics/skills",
    }),
    "anthropics/skills",
  );
  assert.equal(
    formatSkillUpstreamLabel({
      kind: "git",
      repoUrl: "https://git.example.com/team/skills.git",
    }),
    "https://git.example.com/team/skills.git",
  );
});
