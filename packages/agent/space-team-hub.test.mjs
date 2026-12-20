import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { listInstalledTemplates } from "./template-pack.ts";

function makeTempDir(t, prefix = "kl-space-hub-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Pure in-memory Keyline-Cloud Spaces + Space Hub HTTP fetch handler (no TCP ports required).
 */
function createMockSpaceCloudFetch(baseUrl = "https://mock-cloud.keyline.local") {
  const spaces = new Map(); // spaceId -> space record
  const members = new Map(); // spaceId -> Map<userId, { userId, email, displayName, role, joinedAt }>
  const invites = new Map(); // code -> invite record
  const templates = new Map(); // `${scope}:${slug}` -> template record
  const usersByToken = new Map([
    ["tok-alice", { id: "u-alice", email: "alice@keyline.test", displayName: "Alice" }],
    ["tok-bob", { id: "u-bob", email: "bob@keyline.test", displayName: "Bob" }],
  ]);

  function jsonResp(status, body, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...extraHeaders },
    });
  }

  function resolveUser(headers) {
    const auth = headers?.get?.("authorization") || headers?.authorization || headers?.Authorization || "";
    const token = String(auth).replace(/^Bearer\s+/i, "").trim();
    return usersByToken.get(token) || null;
  }

  function serializeSpace(spaceId, userId) {
    const sp = spaces.get(spaceId);
    const memMap = members.get(spaceId);
    const me = memMap?.get(userId);
    if (!sp || !me) return null;
    const tplCount = [...templates.values()].filter((t) => t.spaceId === spaceId).length;
    return {
      ...sp,
      myRole: me.role,
      memberCount: memMap.size,
      templateCount: tplCount,
      joinedAt: me.joinedAt,
    };
  }

  async function mockFetch(input, init = {}) {
    const urlStr = typeof input === "string" ? input : input.url;
    if (!urlStr.startsWith(baseUrl)) {
      throw new Error(`Unexpected fetch URL in mock test: ${urlStr}`);
    }
    const u = new URL(urlStr);
    const method = (init.method || "GET").toUpperCase();
    const reqHeaders = new Headers(init.headers || {});
    const user = resolveUser(reqHeaders);
    const rawBody = typeof init.body === "string" ? init.body : "";
    const body = rawBody ? JSON.parse(rawBody) : {};

    // Auth OTP helpers for cloud_auth_*
    if (u.pathname === "/v1/auth/email/code" && method === "POST") {
      return jsonResp(200, { ok: true, sent: true, devCode: "123456" });
    }
    if (u.pathname === "/v1/auth/email/verify" && method === "POST") {
      const email = String(body.email || "");
      const entry = [...usersByToken.entries()].find(([, v]) => v.email === email);
      assert.ok(entry, `Unknown test email: ${email}`);
      const [token, profile] = entry;
      return jsonResp(200, {
        ok: true,
        user: { ...profile, plan: "beta", region: "cn-test" },
        device: {
          deviceId: body.device?.deviceId || `dev-${profile.id}`,
          name: body.device?.deviceName || "Test Mac",
          platform: "darwin",
          arch: "arm64",
          appVersion: "0.4.0",
          capabilities: {},
          online: true,
          lastSeenAt: Date.now(),
        },
        tokens: { accessToken: token, refreshToken: `ref-${token}`, expiresAt: Date.now() + 3600_000 },
        regionRouting: { region: "cn-test", apiBaseUrl: baseUrl, wsUrl: `${baseUrl.replace(/^http/, "ws")}/v1/ws`, storageEndpoint: baseUrl },
      });
    }

    // Public invite preview
    const previewMatch = u.pathname.match(/^\/v1\/spaces\/invites\/([^/]+)\/preview$/);
    if (previewMatch && method === "GET") {
      const code = decodeURIComponent(previewMatch[1]).toLowerCase();
      const inv = invites.get(code);
      if (!inv || inv.revokedAt) {
        return jsonResp(200, { ok: true, invite: { valid: false, reason: inv ? "revoked" : "not_found", code } });
      }
      const sp = spaces.get(inv.spaceId);
      const memMap = members.get(inv.spaceId);
      return jsonResp(200, {
        ok: true,
        invite: {
          valid: true,
          code,
          role: inv.role,
          expiresAt: inv.expiresAt,
          inviterName: inv.createdByName,
          space: {
            id: sp.id,
            slug: sp.slug,
            name: sp.name,
            mission: sp.mission,
            icon: sp.icon,
            color: sp.color,
            memberCount: memMap.size,
          },
        },
      });
    }

    // Authenticated space routes
    if (u.pathname === "/v1/spaces" && method === "GET") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED", message: "Unauthorized" });
      const list = [...spaces.keys()].map((sid) => serializeSpace(sid, user.id)).filter(Boolean);
      return jsonResp(200, { ok: true, spaces: list });
    }

    if (u.pathname === "/v1/spaces" && method === "POST") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED", message: "Unauthorized" });
      const id = `spc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const now = Date.now();
      const sp = {
        id,
        slug: body.slug || `space-${id.slice(-6)}`,
        name: body.name,
        mission: body.mission || "",
        icon: body.icon || "sparkles",
        color: body.color || "#2563eb",
        ownerUserId: user.id,
        createdAt: now,
        updatedAt: now,
      };
      spaces.set(id, sp);
      members.set(id, new Map([[user.id, { ...user, role: "owner", joinedAt: now }]]));
      return jsonResp(201, { ok: true, space: serializeSpace(id, user.id) });
    }

    const inviteCreateMatch = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/invites$/);
    if (inviteCreateMatch && method === "POST") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const spaceId = decodeURIComponent(inviteCreateMatch[1]);
      const mem = members.get(spaceId)?.get(user.id);
      if (!mem) return jsonResp(404, { ok: false, code: "SPACE_NOT_FOUND" });
      const code = `inv${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const inv = {
        id: `inv_${code}`,
        spaceId,
        code,
        role: body.role === "admin" ? "admin" : "member",
        createdByUserId: user.id,
        createdByName: user.displayName,
        maxUses: body.maxUses ?? null,
        usedCount: 0,
        expiresAt: Date.now() + 86400_000,
        revokedAt: null,
        active: true,
        inviteUrl: `${baseUrl}/join/${code}`,
        deepLink: `keyline://join-space/${code}`,
        createdAt: Date.now(),
      };
      invites.set(code, inv);
      return jsonResp(201, { ok: true, invite: inv });
    }

    const inviteAcceptMatch = u.pathname.match(/^\/v1\/spaces\/invites\/([^/]+)\/accept$/);
    if (inviteAcceptMatch && method === "POST") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const code = decodeURIComponent(inviteAcceptMatch[1]).toLowerCase();
      const inv = invites.get(code);
      if (!inv || inv.revokedAt) return jsonResp(404, { ok: false, code: "INVITE_NOT_FOUND" });
      const memMap = members.get(inv.spaceId);
      const alreadyMember = memMap.has(user.id);
      if (!alreadyMember) {
        memMap.set(user.id, { ...user, role: inv.role, joinedAt: Date.now() });
        inv.usedCount += 1;
      }
      return jsonResp(200, { ok: true, alreadyMember, space: serializeSpace(inv.spaceId, user.id) });
    }

    const leaveMatch = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/leave$/);
    if (leaveMatch && method === "POST") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const spaceId = decodeURIComponent(leaveMatch[1]);
      const memMap = members.get(spaceId);
      if (!memMap?.has(user.id)) return jsonResp(404, { ok: false, code: "SPACE_NOT_FOUND" });
      memMap.delete(user.id);
      return jsonResp(200, { ok: true, left: true, spaceDeleted: false });
    }

    const spaceTplRoot = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/templates$/);
    if (spaceTplRoot) {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const spaceId = decodeURIComponent(spaceTplRoot[1]);
      const mem = members.get(spaceId)?.get(user.id);
      if (!mem) return jsonResp(404, { ok: false, code: "SPACE_NOT_FOUND" });
      if (method === "GET") {
        const items = [...templates.values()].filter((t) => t.spaceId === spaceId);
        return jsonResp(200, { ok: true, items, total: items.length });
      }
      if (method === "POST") {
        const buf = Buffer.from(body.archiveBase64, "base64");
        const sha = createHash("sha256").update(buf).digest("hex");
        const slug = String(body.slug || "pack").toLowerCase();
        const key = `${spaceId}:${slug}`;
        const existing = templates.get(key);
        const now = Date.now();
        const rec = {
          id: existing?.id || `tpl_${randomUUID().slice(0, 8)}`,
          slug,
          kind: body.kind,
          title: body.title,
          summary: body.summary || "",
          description: body.description || "",
          category: body.category || "other",
          tags: body.tags || [],
          icon: body.icon || "🧩",
          version: body.version || "1.0.0",
          authorUserId: existing?.authorUserId || user.id,
          authorName: existing?.authorName || user.displayName,
          updatedByUserId: user.id,
          updatedByName: user.displayName,
          spaceId,
          spacePinned: Boolean(body.spacePinned ?? existing?.spacePinned ?? false),
          visibility: "space",
          moderationStatus: "approved",
          featured: false,
          official: false,
          counts: body.counts || { partners: 0, playbooks: 0, tools: 0, skills: 0, automations: 0 },
          security: body.security || { hasMicroToolScripts: false, hasSkillScripts: false, elevatedToolPermissions: [], toolExecCommands: [] },
          manifest: body.manifest,
          packSha256: sha,
          packSizeBytes: buf.byteLength,
          installCount: existing?.installCount || 0,
          remixCount: 0,
          starCount: 0,
          shareUrl: `${baseUrl}/s/${spaceId}/t/${slug}`,
          deepLink: `keyline://space/${spaceId}/template/${slug}`,
          downloadUrl: `${baseUrl}/v1/spaces/${spaceId}/templates/${slug}/download`,
          createdAt: existing?.createdAt || now,
          updatedAt: now,
          _archiveBuf: buf,
        };
        templates.set(key, rec);
        const { _archiveBuf: _ignored, ...dto } = rec;
        return jsonResp(existing ? 200 : 201, { ok: true, template: dto, updatedExisting: Boolean(existing) });
      }
    }

    const checkUpdatesMatch = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/templates\/check-updates$/);
    if (checkUpdatesMatch && method === "POST") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const spaceId = decodeURIComponent(checkUpdatesMatch[1]);
      if (!members.get(spaceId)?.has(user.id)) return jsonResp(404, { ok: false, code: "SPACE_NOT_FOUND" });
      const updates = [];
      const missingSlugs = [];
      for (const item of body.items || []) {
        const rec = templates.get(`${spaceId}:${String(item.slug).toLowerCase()}`);
        if (!rec) {
          missingSlugs.push(item.slug);
          continue;
        }
        if (item.installedSha256 && item.installedSha256 !== rec.packSha256) {
          updates.push({
            templateId: rec.id,
            spaceId,
            slug: rec.slug,
            title: rec.title,
            kind: rec.kind,
            installedVersion: item.installedVersion,
            installedSha256: item.installedSha256,
            latestVersion: rec.version,
            latestSha256: rec.packSha256,
            updatedAt: rec.updatedAt,
            updatedByName: rec.updatedByName,
            authorName: rec.authorName,
          });
        }
      }
      return jsonResp(200, { ok: true, updates, missingSlugs });
    }

    const spaceTplDlMatch = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/templates\/([^/]+)\/download$/);
    if (spaceTplDlMatch && method === "GET") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const spaceId = decodeURIComponent(spaceTplDlMatch[1]);
      const slug = decodeURIComponent(spaceTplDlMatch[2]).toLowerCase();
      if (!members.get(spaceId)?.has(user.id)) return jsonResp(404, { ok: false, code: "SPACE_NOT_FOUND" });
      const rec = templates.get(`${spaceId}:${slug}`);
      if (!rec) return jsonResp(404, { ok: false, code: "NOT_FOUND" });
      return new Response(rec._archiveBuf, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-keyline-pack-sha256": rec.packSha256,
        },
      });
    }

    const spaceTplInstallMatch = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/templates\/([^/]+)\/install$/);
    if (spaceTplInstallMatch && method === "POST") {
      const spaceId = decodeURIComponent(spaceTplInstallMatch[1]);
      const slug = decodeURIComponent(spaceTplInstallMatch[2]).toLowerCase();
      const rec = templates.get(`${spaceId}:${slug}`);
      if (!rec) return jsonResp(404, { ok: false, code: "NOT_FOUND" });
      rec.installCount += 1;
      return jsonResp(200, { ok: true, installCount: rec.installCount });
    }

    const spaceTplDetailMatch = u.pathname.match(/^\/v1\/spaces\/([^/]+)\/templates\/([^/]+)$/);
    if (spaceTplDetailMatch && method === "GET") {
      if (!user) return jsonResp(401, { ok: false, code: "UNAUTHORIZED" });
      const spaceId = decodeURIComponent(spaceTplDetailMatch[1]);
      const slug = decodeURIComponent(spaceTplDetailMatch[2]).toLowerCase();
      if (!members.get(spaceId)?.has(user.id)) return jsonResp(404, { ok: false, code: "SPACE_NOT_FOUND" });
      const rec = templates.get(`${spaceId}:${slug}`);
      if (!rec) return jsonResp(404, { ok: false, code: "NOT_FOUND" });
      const { _archiveBuf: _ignored, ...dto } = rec;
      return jsonResp(200, { ok: true, template: { ...dto, recentRemixes: [] } });
    }

    return jsonResp(404, { ok: false, code: "NOT_FOUND", message: `Unhandled mock route: ${method} ${u.pathname}` });
  }

  return { mockFetch, baseUrl };
}

test("Space Hub E2E: offline local space -> lazy cloud bind -> publish -> invite join -> global install with provenance -> upgrade -> leave preserves local assets", async (t) => {
  const prevDisableAutoSync = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  const originalFetch = globalThis.fetch;
  const { mockFetch, baseUrl } = createMockSpaceCloudFetch();
  globalThis.fetch = mockFetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (prevDisableAutoSync === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisableAutoSync;
  });

  // Alice's Keyline desktop instance
  const aliceDir = makeTempDir(t, "kl-alice-");
  const aliceStore = new AgentStore(aliceDir);
  const aliceEngine = new AgentEngine(aliceStore, async () => ({}), () => {});
  t.after(() => {
    aliceEngine.close();
    aliceStore.close();
  });

  // 1. Alice works completely offline without signing in: creates local Space + Skill
  const aliceOrg = aliceEngine.handle("organization_upsert", {
    name: "星尘研发部",
    mission: "高质量迭代桌面工作台",
    color: "#2563eb",
  });
  assert.equal(aliceOrg.cloudSpaceId, undefined);

  const skillV1 = aliceStore.skills.import(
    "---\nname: stardust-review\ndescription: 星尘内部审码清单 v1\n---\n检查类型安全与测试覆盖（v1）。\n",
    true,
  );
  assert.ok(skillV1.id);

  // Attempting to publish to space while signed out prompts login cleanly
  await assert.rejects(
    () =>
      aliceEngine.handle("marketplace_publish", {
        title: "星尘审码技能",
        slug: "stardust-review",
        kind: "skill",
        visibility: "space",
        orgId: aliceOrg.id,
        skillIds: [skillV1.id],
      }),
    /登录/,
  );

  // 2. Alice signs in and publishes directly to current space -> lazy-binds cloudSpaceId automatically!
  await aliceEngine.handle("cloud_auth_verify_code", {
    email: "alice@keyline.test",
    code: "123456",
    serverUrl: baseUrl,
  });

  const pub1 = await aliceEngine.handle("marketplace_publish", {
    title: "星尘审码技能",
    slug: "stardust-review",
    summary: "团队审码检查清单",
    kind: "skill",
    version: "1.0.0",
    visibility: "space",
    orgId: aliceOrg.id,
    skillIds: [skillV1.id],
  });
  assert.equal(pub1.updatedExisting, false);
  assert.equal(pub1.template.visibility, "space");
  assert.ok(pub1.template.spaceId);
  const spaceId = pub1.template.spaceId;

  const refreshedAliceOrg = aliceStore.workspace.getOrganization(aliceOrg.id);
  assert.equal(refreshedAliceOrg.cloudSpaceId, spaceId);
  assert.equal(refreshedAliceOrg.cloudSpaceRole, "owner");

  // 3. Alice generates an invite link for her space
  const invRes = await aliceEngine.handle("space_invite_create", {
    orgId: aliceOrg.id,
    role: "member",
  });
  assert.equal(invRes.spaceId, spaceId);
  assert.ok(invRes.invite.code);

  // 4. Bob's Keyline desktop instance signs in, previews invite, and joins -> materializes local Organization automatically
  const bobDir = makeTempDir(t, "kl-bob-");
  const bobStore = new AgentStore(bobDir);
  const bobEngine = new AgentEngine(bobStore, async () => ({}), () => {});
  t.after(() => {
    bobEngine.close();
    bobStore.close();
  });

  await bobEngine.handle("cloud_auth_verify_code", {
    email: "bob@keyline.test",
    code: "123456",
    serverUrl: baseUrl,
  });

  const preview = await bobEngine.handle("space_invite_preview", {
    code: invRes.invite.inviteUrl,
  });
  assert.equal(preview.invite.valid, true);
  assert.equal(preview.invite.space.name, "星尘研发部");

  const joined = await bobEngine.handle("space_invite_accept", {
    code: invRes.invite.code,
  });
  assert.equal(joined.alreadyMember, false);
  assert.equal(joined.organization.cloudSpaceId, spaceId);
  assert.equal(joined.organization.cloudSpaceRole, "member");
  assert.equal(joined.organization.cloudMemberCount, 2);

  // 5. Bob browses the space catalog and installs the skill globally (preserving origin provenance!)
  const catalog = await bobEngine.handle("marketplace_catalog_list", { spaceId });
  assert.equal(catalog.items.length, 1);
  assert.equal(catalog.items[0].slug, "stardust-review");

  const installed1 = await bobEngine.handle("marketplace_install_remix", {
    slug: "stardust-review",
    spaceId,
    orgId: joined.organization.id,
  });
  assert.equal(installed1.created.skills.length, 1);

  const bobLedger1 = listInstalledTemplates(bobStore);
  assert.equal(bobLedger1.length, 1);
  assert.equal(bobLedger1[0].originScope, "space");
  assert.equal(bobLedger1[0].originSpaceId, spaceId);
  assert.equal(bobLedger1[0].originSpaceName, "星尘研发部");
  assert.equal(bobLedger1[0].version, "1.0.0");
  assert.ok(bobLedger1[0].packSha256);

  // Check updates before v1.1 -> zero updates
  const checkBefore = await bobEngine.handle("marketplace_check_updates", { spaceId });
  assert.equal(checkBefore.updates.length, 0);
  assert.equal(checkBefore.checkedCount, 1);

  // 6. Alice upgrades the skill to v1.1.0 and publishes update to space
  const skillV2 = aliceStore.skills.import(
    "---\nname: stardust-review\ndescription: 星尘内部审码清单 v2\n---\n新增安全审计与回归检查（v2）。\n",
    true,
  );
  const pub2 = await aliceEngine.handle("marketplace_publish", {
    title: "星尘审码技能",
    slug: "stardust-review",
    summary: "团队审码检查清单 v1.1",
    kind: "skill",
    version: "1.1.0",
    visibility: "space",
    orgId: aliceOrg.id,
    skillIds: [skillV2.id],
  });
  assert.equal(pub2.updatedExisting, true);
  assert.equal(pub2.template.version, "1.1.0");

  // Bob checks for updates -> detects v1.1.0!
  const checkAfter = await bobEngine.handle("marketplace_check_updates", { spaceId });
  assert.equal(checkAfter.updates.length, 1);
  assert.equal(checkAfter.updates[0].latestVersion, "1.1.0");

  // Bob upgrades via overwrite -> ledger deduplicates in place & reflects v1.1.0
  await bobEngine.handle("marketplace_install_remix", {
    slug: "stardust-review",
    spaceId,
    orgId: joined.organization.id,
    conflictMode: "overwrite",
  });
  const bobLedger2 = listInstalledTemplates(bobStore);
  assert.equal(bobLedger2.length, 1);
  assert.equal(bobLedger2[0].version, "1.1.0");
  assert.equal(bobLedger2[0].packSha256, pub2.template.packSha256);

  // 7. Bob leaves space -> local organization becomes detached, installed global skill stays intact!
  await bobEngine.handle("space_leave", { spaceId });
  const bobOrgAfterLeave = bobStore.workspace.getOrganization(joined.organization.id);
  assert.equal(bobOrgAfterLeave.cloudSpaceDetached, true);
  assert.ok(bobStore.skills.list().some((s) => s.name === "stardust-review"));
});

test("team creation, joining, signing back in and explicit publishing leave both local workspaces independent", async t => {
  const { mockFetch, baseUrl } = createMockSpaceCloudFetch();
  const previous = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = previous;
  });
  t.mock.method(globalThis, "fetch", mockFetch);
  function desktop(user) {
    const dir = mkdtempSync(join(tmpdir(), "kl-team-directory-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({}), () => {});
    t.after(() => {
      engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const login = () => engine.handle("cloud_auth_verify_code", {
      serverUrl: baseUrl, email: user + "@keyline.test", code: "123456",
    });
    return { engine, store, login };
  }
  const alice = desktop("alice");
  const bob = desktop("bob");
  const local = alice.engine.handle("organization_upsert", { name: "我的本机空间" });
  const active = alice.store.workspace.getActiveOrganizationId();
  await assert.rejects(alice.engine.handle("team_list", {}), /登录/);
  await alice.login();
  const first = (await alice.engine.handle("team_create", { name: "  星尘团队  " })).space;
  const second = (await alice.engine.handle("team_create", { name: "另一个团队" })).space;
  assert.equal(first.name, "星尘团队");
  assert.equal(first.myRole, "owner");
  assert.deepEqual((await alice.engine.handle("team_list", {})).spaces.map(s => s.id), [first.id, second.id]);
  const { invite } = await alice.engine.handle("space_invite_create", { spaceId: first.id });
  await bob.login();
  const status = await bob.engine.handle("cloud_status_get", {});
  assert.equal(status.projectionEnabled, false);
  const preview = await bob.engine.handle("space_invite_preview", { code: baseUrl + "/app/?invite=" + invite.code });
  assert.equal(preview.invite.space.id, first.id);
  const joined = await bob.engine.handle("team_join", { code: invite.deepLink });
  assert.equal(joined.space.myRole, "member");
  assert.equal(joined.space.id, first.id);
  assert.equal(joined.alreadyMember, false);
  assert.equal(joined.organization, undefined);
  assert.equal(bob.engine.cloudService.projectionEnabled(), false);
  const consent = { enabled: true, userId: status.user.id, serverUrl: status.serverUrl };
  await assert.rejects(bob.engine.handleInboundCloudRpc({ method: "cloud_projection_set", args: consent }), /本机/);
  assert.throws(() => bob.engine.handle("cloud_projection_set", { ...consent, userId: "different" }), /账号/);
  assert.equal(bob.engine.handle("cloud_projection_set", consent).projectionEnabled, true);
  assert.equal((await bob.engine.handle("team_join", { code: invite.code })).alreadyMember, true);
  assert.equal(bob.store.workspace.getActiveOrganizationId(), null);
  assert.deepEqual(bob.store.workspace.listOrganizations(), []);
  await bob.engine.handle("cloud_auth_logout", {});
  await assert.rejects(bob.engine.handle("team_files", { spaceId: first.id }), /登录/);
  await bob.login();
  assert.equal((await bob.engine.handle("cloud_status_get", {})).projectionEnabled, true);
  assert.equal(bob.engine.handle("cloud_projection_set", { ...consent, enabled: false }).projectionEnabled, false);
  await assert.rejects(bob.engine.cloudService.pushWorkspaceProjection({}), /已关闭/);
  const synced = await bob.engine.handle("space_sync_memberships", {});
  assert.equal(synced.spaces[0].id, first.id);
  assert.deepEqual(synced.organizations, []);
  assert.equal(bob.store.workspace.getActiveOrganizationId(), null);

  const skill = alice.store.skills.import(
    "---\nname: team-review\ndescription: 星尘团队内部清单\n---\n检查测试覆盖率。\n",
    true,
  );
  const share = {
    title: "团队检查清单", slug: "team-review", kind: "skill",
    visibility: "space", requireTeam: true, skillIds: [skill.id], orgId: local.id,
  };
  await assert.rejects(alice.engine.handle("marketplace_publish", share), /团队/);
  await assert.rejects(alice.engine.handle("marketplace_publish", {
    ...share, visibility: "public", spaceId: first.id,
  }), /团队/);
  const published = await alice.engine.handle("marketplace_publish", { ...share, spaceId: first.id });
  assert.equal(published.template.spaceId, first.id);
  assert.equal(published.organization, undefined);
  const catalog = await bob.engine.handle("marketplace_catalog_list", { spaceId: first.id });
  assert.deepEqual(catalog.items.map(x => x.slug), ["team-review"]);
  assert.deepEqual((await alice.engine.handle("marketplace_catalog_list", { spaceId: second.id })).items, []);
  assert.equal((await alice.engine.handle("team_list", {})).spaces.length, 2);
  await alice.engine.handle("space_sync_memberships", {});
  assert.equal(alice.store.workspace.getActiveOrganizationId(), active);
  assert.deepEqual(alice.store.workspace.listOrganizations().map(o => o.id), [local.id]);
  assert.equal(alice.store.workspace.getOrganization(local.id).cloudSpaceId, undefined);
  const aliceAgent = alice.engine.handle("agent_upsert", { name: "星尘伙伴", orgId: local.id });
  await alice.engine.handle("marketplace_publish", {
    title: "星尘伙伴", slug: "team-partner", agentIds:[aliceAgent.id],
    visibility: "space", requireTeam: true, spaceId: first.id,
  });
  assert.deepEqual(bob.store.workspace.listOrganizations(), []);
  const runtime = bob.store.workspace.upsertProvider({
    id: "rt:bob-local", name: "Bob's CLI", kind: "cli_process", available: true, command: "test-cli",
  });
  const install = await bob.engine.handle("marketplace_install_remix", {
    slug: "team-partner", spaceId: first.id, teamProvider: runtime.id,
  });
  assert.equal(install.created.partners.length, 1);
  const personal = bob.store.workspace.listOrganizations();
  assert.equal(personal.length, 1);
  assert.equal(personal[0].cloudSpaceId, undefined);
  await bob.engine.handle("space_leave", { spaceId: first.id });
  assert.deepEqual((await bob.engine.handle("team_list", {})).spaces, []);
  const afterLeave = bob.engine.handle("channel_workspace_bundle", {});
  assert.equal(afterLeave.activeOrgId, personal[0].id);
  assert.equal(afterLeave.agents[0].runtimeProviderId, runtime.id);
  assert.equal(afterLeave.agents[0].id, install.created.partners[0].id);
});

test("desktop team relay negotiates capabilities and uses scoped requests with the original file bytes", async t => {
  const { mockFetch, baseUrl } = createMockSpaceCloudFetch();
  const previous = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  const dir = mkdtempSync(join(tmpdir(), "kl-team-files-"));
  const capabilities = ["spaces.v1", "marketplace.v1"];
  const calls = [];
  const bytes = Buffer.from([0, 10, 13, 127, 128, 200, 255]);
  const contentType = "application/octet-stream";
  const uploadUrl = "https://object.example.invalid/upload";
  const attachmentId = "team_0a-1b";
  let base;
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const json = body => Response.json({ ok: true, ...body });
    if (url === baseUrl + "/v1/meta/region") return json({ capabilities });
    if (url === uploadUrl) {
      assert.equal(init.method, "PUT");
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.get("content-type"), contentType);
      assert.equal(headers.get("if-none-match"), "*");
      assert.deepEqual(Buffer.from(await init.body.arrayBuffer()), bytes);
      calls.push("PUT");
      return new Response(null, { status: 200 });
    }
    assert.equal(url.includes("/v1/attachments/"), false);
    if (base && url.startsWith(base)) {
      assert.equal(headers.get("authorization"), "Bearer tok-alice");
      assert.ok(headers.get("x-keyline-protocol-version"));
      const path = url.slice(base.length);
      calls.push(init.method + " " + path);
      if (path.includes("?page=")) return json({ items: [], page: 1, total: 0, teamUsedBytes: 0 });
      if (path === "/presign-upload") {
        assert.deepEqual(JSON.parse(init.body), { ownership: "personal", filename: "sample.bin", mimeType: contentType, sizeBytes: bytes.length });
        return json({ attachmentId, uploadUrl, headers: { "content-type": contentType, "if-none-match": "*" } });
      }
      if (path === "/" + attachmentId + "/complete") return json({ item: { attachmentId } });
      if (path === "/" + attachmentId + "/presign-download") return json({ downloadUrl: uploadUrl + "/read" });
      if (init.method === "DELETE") return json({});
    }
    return mockFetch(input, init);
  });
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = previous;
  });
  await engine.handle("cloud_auth_verify_code", { email: "alice@keyline.test", code: "123456", serverUrl: baseUrl });
  const { space } = await engine.handle("team_create", { name: "Files" });
  const spaceId = space.id;
  base = baseUrl + "/v1/spaces/" + spaceId + "/attachments";
  await engine.handle("cloud_status_get", { refreshMeta: true });
  await assert.rejects(engine.handle("team_files", { spaceId }), /不支持/);
  assert.deepEqual(calls, []);
  capabilities.push("team_relay.v1");
  await engine.handle("cloud_status_get", { refreshMeta: true });
  await assert.rejects(engine.handle("team_file_remove", { spaceId, attachmentId }), /个人资源分享/);
  await assert.rejects(engine.handle("personal_resource_unshare", { spaceId, slug: "draft" }), /个人资源分享/);
  assert.deepEqual(calls, []);
  capabilities.push("personal_sharing.v1");
  await engine.handle("cloud_status_get", { refreshMeta: true });
  assert.equal((await engine.handle("team_files", { spaceId })).teamUsedBytes, 0);
  const uploaded = await engine.handle("team_file_upload", {
    spaceId, filename: "sample.bin", mimeType: contentType, data: bytes.toString("base64"),
  });
  assert.equal(uploaded.item.attachmentId, attachmentId);
  const signed = await engine.handle("team_file_download", { spaceId, attachmentId });
  assert.equal(signed.downloadUrl, uploadUrl + "/read");
  await engine.handle("team_file_remove", { spaceId, attachmentId });
  assert.deepEqual(calls, [
    "GET ?page=1&pageSize=30", "POST /presign-upload", "PUT",
    "POST /" + attachmentId + "/complete", "POST /" + attachmentId + "/presign-download",
    "DELETE /" + attachmentId,
  ]);
  assert.deepEqual(store.workspace.listOrganizations(), []);
});
