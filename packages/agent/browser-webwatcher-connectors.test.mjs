import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import {
  WebWatcherService,
  WebWatcherStore,
  computeWebDiffSummary,
  extractWebWatcherContent,
} from "./web-watcher.ts";
import {
  isAppleEcosystemSupported,
  createAppleCalendarEvent,
  createAppleReminder,
  searchAppleMail,
} from "./connectors/apple-ecosystem.ts";
import { slackPlugin } from "./connectors/plugins/slack-plugin.ts";
import { telegramPlugin } from "./connectors/plugins/telegram-plugin.ts";
import {
  notionPlugin,
  createNotionPage,
  readNotionPageText,
} from "./connectors/plugins/notion-plugin.ts";
import {
  linearPlugin,
  createLinearIssue,
} from "./connectors/plugins/linear-plugin.ts";
import {
  caldavPlugin,
  buildICalendarEvent,
  parseICalendarEvents,
} from "./connectors/plugins/caldav-plugin.ts";
import { emailImapPlugin } from "./connectors/plugins/email-imap-plugin.ts";
import { DEFAULT_CONNECTOR_PLUGINS } from "./connectors/connector-manager.ts";

function createMockPluginContext(platform, config = {}, secrets = {}, overrides = {}) {
  const cursors = new Map();
  return {
    endpoint: {
      id: `ep_${platform}_test`,
      platform,
      identityKind: "bot",
      label: `Test ${platform}`,
      enabled: true,
      credentialKey: `cred_${platform}`,
      externalActorId: overrides.externalActorId,
      externalActorName: overrides.externalActorName,
      config,
      status: "connected",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    secrets,
    getCursor: (k) => cursors.get(k) ?? null,
    setCursor: (k, v) => { cursors.set(k, v); },
    _cursors: cursors,
  };
}

function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("Browser Multi-Profile isolation & Action Recorder export to Playbook", async () => {
  const createdProfiles = [];
  const driver = {
    async createTab(tabId, url, opts) {
      createdProfiles.push({ tabId, url, profileId: opts?.profileId });
      return { tabId, url, title: "Example", isLoading: false, progress: 1, canGoBack: false, canGoForward: false };
    },
    async navigate(tabId, url) {
      return { tabId, url, title: "Updated", isLoading: false, progress: 1, canGoBack: true, canGoForward: false };
    },
    async goBack(tabId) {
      return { tabId, url: "https://example.com", title: "Example", isLoading: false, progress: 1, canGoBack: false, canGoForward: true };
    },
    async goForward(tabId) {
      return { tabId, url: "https://example.com/pricing", title: "Pricing", isLoading: false, progress: 1, canGoBack: true, canGoForward: false };
    },
    async reload(tabId) {
      return { tabId, url: "https://example.com", title: "Example", isLoading: false, progress: 1, canGoBack: false, canGoForward: false };
    },
    async closeTab() {},
    async closeAll() {},
    async setViewport() {},
    async evalScript() { return {}; },
    async captureScreenshot() { return { dataBase64: "", mime: "image/png", width: 100, height: 100 }; },
  };

  const mgr = new ControlledBrowserManager({
    driver,
    hostCall: async () => ({}),
  });

  const rec = mgr.startRecording({ title: "竞品价格巡检" });
  assert.equal(rec.active, true);

  const opened = await mgr.open({
    url: "https://example.com/pricing",
    profileId: "work-account",
    context: { actor: "agent", agentId: "agent-1", agentName: "调研伙伴" },
  });
  const snap1 = mgr.getSnapshot();
  assert.equal(snap1.tabs.find((t) => t.tabId === opened.tabId)?.profileId, "work-account");
  assert.equal(createdProfiles.length, 1);
  assert.equal(createdProfiles[0].profileId, "work-account");

  const openedEphemeral = await mgr.open({
    url: "https://example.com/docs",
    profileId: "ephemeral",
    newTab: true,
    context: { actor: "agent", agentId: "agent-1", agentName: "调研伙伴" },
  });
  const snap2 = mgr.getSnapshot();
  assert.equal(snap2.tabs.find((t) => t.tabId === openedEphemeral.tabId)?.profileId, "ephemeral");
  assert.equal(createdProfiles[1].profileId, "ephemeral");

  const stopped = mgr.stopRecording();
  assert.equal(stopped?.active, false);
  assert.ok((stopped?.steps.length ?? 0) >= 2);

  const exported = mgr.exportRecordedPlaybook();
  assert.equal(exported.title, "竞品价格巡检");
  assert.ok(exported.steps.length >= 2);
  assert.ok(exported.promptTemplate.includes("work-account"));
  assert.ok(exported.promptTemplate.includes("{{目标网址}}"));
  assert.ok(exported.recipeJson.includes("竞品价格巡检"));
});

test("WebWatcher: 0-Token extractor, baseline seeding, unchanged skip & change diff trigger", async () => {
  const htmlRes = extractWebWatcherContent(
    `<html><body><div id="price"><span>$19/mo</span></div><div class="noise">ignore</div></body></html>`,
    { selector: "#price", extractMode: "text" },
  );
  assert.equal(htmlRes.extracted, "$19/mo");
  assert.ok(htmlRes.hash.length === 40);

  const jsonRes = extractWebWatcherContent(
    JSON.stringify({ release: { latest: { tag: "v2.5.0" } } }),
    { selector: "release.latest.tag", extractMode: "json" },
  );
  assert.equal(jsonRes.extracted, '"v2.5.0"');

  const diff = computeWebDiffSummary("Line A\nPrice: $19", "Line A\nPrice: $29\nNew Plan");
  assert.ok(diff.includes("Price: $29"));
  assert.ok(diff.includes("Price: $19"));

  let pageBody = `<html><body><section id="changelog"><h2>v1.0</h2><p>Initial launch</p></section></body></html>`;
  const srv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(pageBody);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-webwatcher-"));
  const db = new DatabaseSync(path.join(tmpDir, "test.db"));
  try {
    const store = new WebWatcherStore(db);
    store.initialize();
    const triggered = [];
    const service = new WebWatcherService({
      store,
      onChanged: (watcher, diffSummary, excerpt) => {
        triggered.push({ id: watcher.id, diffSummary, excerpt });
      },
    });

    const watcher = store.upsert({
      title: "产品更新日志",
      url: `${srv.baseUrl}/changelog`,
      selector: "#changelog",
      extractMode: "text",
      intervalMinutes: 15,
    });
    assert.equal(store.list().length, 1);

    // 1st poll: seeds baseline without waking any LLM agent (0-Token)
    const first = await service.pollNow(watcher.id);
    assert.equal(first.seeded, true);
    assert.equal(first.changed, false);
    assert.equal(triggered.length, 0);

    // 2nd poll: unchanged content -> 0-Token skip
    const second = await service.pollNow(watcher.id);
    assert.equal(second.skippedUnchanged, true);
    assert.equal(second.changed, false);
    assert.equal(triggered.length, 0);

    // 3rd poll: content mutates -> wakes onChanged with diff
    pageBody = `<html><body><section id="changelog"><h2>v1.1</h2><p>Added WebWatcher 0-Token gate</p></section></body></html>`;
    const third = await service.pollNow(watcher.id);
    assert.equal(third.changed, true);
    assert.equal(third.skippedUnchanged, false);
    assert.equal(triggered.length, 1);
    assert.ok(triggered[0].diffSummary.includes("v1.1"));
    assert.equal(store.get(watcher.id).triggerCount, 1);

    assert.equal(store.delete(watcher.id).deleted, true);
    assert.equal(store.list().length, 0);
  } finally {
    db.close();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Connector registry registers all 6 new external data source platforms", () => {
  const byPlatform = new Map(DEFAULT_CONNECTOR_PLUGINS.map((p) => [p.platform, p]));
  for (const platform of ["slack", "telegram", "email", "caldav", "notion", "linear"]) {
    const plugin = byPlatform.get(platform);
    assert.ok(plugin, `Expected connector plugin for ${platform}`);
    assert.equal(plugin.platform, platform);
  }
  assert.ok(DEFAULT_CONNECTOR_PLUGINS.length >= 13);
});

test("Slack & Telegram plugins: verify, listChats, poll with cursor & send against mock HTTP servers", async () => {
  const sentSlack = [];
  const slackSrv = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/auth.test") {
      res.end(JSON.stringify({ ok: true, user_id: "U_BOT", user: "keyline_bot", team: "KeylineTeam" }));
    } else if (req.url === "/conversations.list") {
      res.end(JSON.stringify({ ok: true, channels: [{ id: "C100", name: "general", is_im: false }, { id: "D200", is_im: true }] }));
    } else if (req.url === "/conversations.history") {
      res.end(JSON.stringify({
        ok: true,
        messages: [
          { ts: "1760000100.000100", user: "U_ALICE", text: "<@U_BOT> 请总结今日进展" },
          { ts: "1760000050.000100", user: "U_BOT", bot_id: "B1", text: "ignore self" },
        ],
      }));
    } else if (req.url === "/chat.postMessage") {
      sentSlack.push(body);
      res.end(JSON.stringify({ ok: true, ts: "1760000200.000100" }));
    } else {
      res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
    }
  });

  const sentTg = [];
  const tgSrv = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.endsWith("/getMe")) {
      res.end(JSON.stringify({ ok: true, result: { id: 999, username: "keyline_tg_bot", first_name: "Keyline" } }));
    } else if (req.url?.endsWith("/getUpdates")) {
      res.end(JSON.stringify({
        ok: true,
        result: [{
          update_id: 500,
          message: {
            message_id: 42,
            date: 1760000000,
            text: "批准发布",
            from: { id: 777, first_name: "Dehui", is_bot: false },
            chat: { id: 777, type: "private", first_name: "Dehui" },
          },
        }],
      }));
    } else if (req.url?.endsWith("/sendMessage")) {
      sentTg.push(body);
      res.end(JSON.stringify({ ok: true, result: { message_id: 88 } }));
    }
  });

  try {
    const slackCtx = createMockPluginContext(
      "slack",
      { slackApiBase: slackSrv.baseUrl, allowChatIds: ["C100"] },
      { slackBotToken: "xoxb-test" },
      { externalActorId: "U_BOT" },
    );
    const slackVerify = await slackPlugin.verify(slackCtx);
    assert.equal(slackVerify.ok, true);
    assert.equal(slackVerify.externalActorId, "U_BOT");

    const chats = await slackPlugin.listChats(slackCtx);
    assert.equal(chats.length, 2);
    assert.equal(chats[0].sourceKind, "group");
    assert.equal(chats[1].sourceKind, "owner_dm");

    slackCtx.setCursor("slack_oldest", "1760000000.000000");
    const slackEvents = await slackPlugin.poll(slackCtx, new AbortController().signal);
    assert.equal(slackEvents.length, 1);
    assert.equal(slackEvents[0].mentionsBotSelf, true);
    assert.equal(slackCtx.getCursor("slack_oldest"), "1760000100.000100");

    const slackSend = await slackPlugin.send(slackCtx, { externalChatId: "C100", externalThreadId: "1760000100.000100" }, { text: "已完成汇总" });
    assert.equal(slackSend.chunksSent, 1);
    assert.equal(sentSlack[0].thread_ts, "1760000100.000100");

    const tgCtx = createMockPluginContext(
      "telegram",
      { telegramApiBase: tgSrv.baseUrl },
      { telegramBotToken: "123:ABC" },
      { externalActorName: "keyline_tg_bot" },
    );
    const tgVerify = await telegramPlugin.verify(tgCtx);
    assert.equal(tgVerify.ok, true);
    assert.equal(tgVerify.externalActorName, "keyline_tg_bot");

    const tgEvents = await telegramPlugin.poll(tgCtx, new AbortController().signal);
    assert.equal(tgEvents.length, 1);
    assert.equal(tgEvents[0].sourceKind, "owner_dm");
    assert.equal(tgCtx.getCursor("telegram_offset"), "501");

    const tgSend = await telegramPlugin.send(tgCtx, { externalChatId: "777", replyToMessageId: "42" }, { text: "已执行发布" });
    assert.equal(tgSend.externalMessageId, "88");
    assert.equal(sentTg[0].reply_to_message_id, 42);
  } finally {
    await slackSrv.close();
    await tgSrv.close();
  }
});

test("Notion & Linear plugins: verify, read/create, poll & comment against mock API servers", async () => {
  const notionSrv = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/users/me") {
      res.end(JSON.stringify({ id: "bot-notion", name: "Keyline Notion" }));
    } else if (req.url === "/search") {
      res.end(JSON.stringify({
        results: [{
          id: "page-1",
          url: "https://notion.so/page-1",
          last_edited_time: "2026-12-13T10:00:00.000Z",
          properties: { Name: { title: [{ plain_text: "Q4 架构设计" }] } },
        }],
      }));
    } else if (req.url === "/pages/page-1") {
      res.end(JSON.stringify({
        id: "page-1",
        url: "https://notion.so/page-1",
        properties: { Name: { title: [{ plain_text: "Q4 架构设计" }] } },
      }));
    } else if (req.url?.startsWith("/blocks/page-1/children")) {
      res.end(JSON.stringify({
        results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "核心目标：打通知识库" }] } }],
      }));
    } else if (req.url === "/pages" && req.method === "POST") {
      res.end(JSON.stringify({ id: "page-new", url: "https://notion.so/page-new", echo: body }));
    } else if (req.url === "/comments" && req.method === "POST") {
      res.end(JSON.stringify({ id: "cmt-1" }));
    }
  });

  const linearSrv = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { query } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    if (query.includes("viewer")) {
      res.end(JSON.stringify({ data: { viewer: { id: "u-lin", name: "Dehui", email: "d@example.com" } } }));
    } else if (query.includes("issueCreate")) {
      res.end(JSON.stringify({ data: { issueCreate: { success: true, issue: { id: "iss-2", identifier: "ENG-2", url: "https://linear.app/ENG-2" } } } }));
    } else if (query.includes("commentCreate")) {
      res.end(JSON.stringify({ data: { commentCreate: { success: true, comment: { id: "lc-1" } } } }));
    } else {
      res.end(JSON.stringify({
        data: {
          issues: {
            nodes: [{
              id: "iss-1",
              identifier: "ENG-1",
              title: "支持 CalDAV 同步",
              priority: 2,
              url: "https://linear.app/ENG-1",
              updatedAt: "2026-12-13T11:00:00.000Z",
              state: { name: "In Progress" },
              assignee: { name: "Dehui" },
            }],
          },
        },
      }));
    }
  });

  try {
    const notionCtx = createMockPluginContext("notion", { notionApiBase: notionSrv.baseUrl }, { notionToken: "ntn_test" });
    const nv = await notionPlugin.verify(notionCtx);
    assert.equal(nv.ok, true);
    const nEvents = await notionPlugin.poll(notionCtx, new AbortController().signal);
    assert.equal(nEvents.length, 1);
    assert.equal(nEvents[0].externalTitle, "Q4 架构设计");
    // Second poll with saved cursor skips already-seen edit time
    const nEvents2 = await notionPlugin.poll(notionCtx, new AbortController().signal);
    assert.equal(nEvents2.length, 0);

    const readRes = await readNotionPageText(notionCtx, "page-1");
    assert.ok(readRes.content.includes("打通知识库"));
    const createdPage = await createNotionPage(notionCtx, { parentPageId: "page-1", title: "新文档", contentMarkdown: "正文" });
    assert.equal(createdPage.id, "page-new");
    const nComment = await notionPlugin.send(notionCtx, { externalChatId: "page-1" }, { text: "评审通过" });
    assert.equal(nComment.externalMessageId, "cmt-1");

    const linearCtx = createMockPluginContext("linear", { linearApiUrl: linearSrv.baseUrl }, { linearApiKey: "lin_api_test" });
    const lv = await linearPlugin.verify(linearCtx);
    assert.equal(lv.ok, true);
    const lEvents = await linearPlugin.poll(linearCtx, new AbortController().signal);
    assert.equal(lEvents.length, 1);
    assert.ok(lEvents[0].text.includes("ENG-1"));
    const createdIssue = await createLinearIssue(linearCtx, { teamId: "team-1", title: "补齐测试" });
    assert.equal(createdIssue.identifier, "ENG-2");
    const lComment = await linearPlugin.send(linearCtx, { externalChatId: "iss-1" }, { text: "LGTM" });
    assert.equal(lComment.externalMessageId, "lc-1");
  } finally {
    await notionSrv.close();
    await linearSrv.close();
  }
});

test("CalDAV & Universal Email (IMAP/SMTP) plugins + Apple Ecosystem guardrails", async () => {
  // 1. iCalendar roundtrip + mock CalDAV server
  const built = buildICalendarEvent({
    summary: "团队架构评审",
    startIso: "2026-12-14T09:00:00.000Z",
    endIso: "2026-12-14T10:00:00.000Z",
    location: "Room A",
    description: "评审里程碑8",
  });
  const parsed = parseICalendarEvents(built.ics);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].summary, "团队架构评审");
  assert.equal(parsed[0].location, "Room A");

  let putCount = 0;
  const calSrv = await startHttpServer(async (req, res) => {
    for await (const _c of req) { /* drain */ }
    if (req.method === "PROPFIND") {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end("<multistatus/>");
    } else if (req.method === "REPORT") {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(`<multistatus><response><cal:calendar-data>${built.ics}</cal:calendar-data></response></multistatus>`);
    } else if (req.method === "PUT") {
      putCount += 1;
      res.writeHead(201);
      res.end();
    }
  });

  // 2. Mock plaintext IMAP & SMTP servers
  const imapSrv = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.write("* OK Mock IMAP ready\r\n");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\r\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const [tag, cmd] = line.split(" ");
        if (cmd === "LOGIN") socket.write(`${tag} OK LOGIN completed\r\n`);
        else if (cmd === "SELECT") socket.write(`* 1 EXISTS\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`);
        else if (cmd === "SEARCH") socket.write(`* SEARCH 1\r\n${tag} OK SEARCH completed\r\n`);
        else if (cmd === "FETCH") {
          socket.write(`* 1 FETCH (BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)] {96}\r\nFrom: Alice <alice@example.com>\r\nSubject: Release Ready\r\nDate: Sun, 13 Dec 2026\r\nMessage-ID: <m1@example.com>\r\n)\r\n${tag} OK FETCH completed\r\n`);
        } else if (cmd === "LOGOUT") {
          socket.write(`* BYE\r\n${tag} OK LOGOUT\r\n`);
          socket.end();
        }
      }
    });
  });
  await new Promise((r) => imapSrv.listen(0, "127.0.0.1", r));
  const imapPort = imapSrv.address().port;

  let smtpReceivedBody = "";
  const smtpSrv = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.write("220 mock.smtp ESMTP\r\n");
    let inData = false;
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\r\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 OK queued\r\n");
          } else {
            smtpReceivedBody += `${line}\n`;
          }
          continue;
        }
        if (line.startsWith("EHLO")) socket.write("250-mock.smtp\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN")) socket.write("235 Auth ok\r\n");
        else if (line.startsWith("MAIL FROM")) socket.write("250 OK\r\n");
        else if (line.startsWith("RCPT TO")) socket.write("250 OK\r\n");
        else if (line === "DATA") { inData = true; socket.write("354 Go ahead\r\n"); }
        else if (line === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
      }
    });
  });
  await new Promise((r) => smtpSrv.listen(0, "127.0.0.1", r));
  const smtpPort = smtpSrv.address().port;

  try {
    const calCtx = createMockPluginContext(
      "caldav",
      { caldavUrl: `${calSrv.baseUrl}/calendars/me/`, caldavUsername: "dehui" },
      { caldavPassword: "secret" },
    );
    assert.equal((await caldavPlugin.verify(calCtx)).ok, true);
    const calEvents = await caldavPlugin.poll(calCtx, new AbortController().signal);
    assert.equal(calEvents.length, 1);
    assert.ok(calEvents[0].text.includes("团队架构评审"));
    assert.equal((await caldavPlugin.poll(calCtx, new AbortController().signal)).length, 0);
    await caldavPlugin.send(calCtx, { externalChatId: "caldav:calendar" }, { title: "同步会议", text: "议题讨论" });
    assert.equal(putCount, 1);

    const emailCtx = createMockPluginContext(
      "email",
      { imapHost: "127.0.0.1", imapPort, imapTls: false, smtpHost: "127.0.0.1", smtpPort, smtpTls: false, emailUsername: "me@example.com" },
      { emailPassword: "app-password" },
    );
    assert.equal((await emailImapPlugin.verify(emailCtx)).ok, true);
    const mailEvents = await emailImapPlugin.poll(emailCtx, new AbortController().signal);
    assert.equal(mailEvents.length, 1);
    assert.equal(mailEvents[0].externalChatId, "alice@example.com");
    assert.ok(mailEvents[0].text.includes("Release Ready"));
    assert.equal((await emailImapPlugin.poll(emailCtx, new AbortController().signal)).length, 0);

    await emailImapPlugin.send(emailCtx, { externalChatId: "alice@example.com" }, { title: "Re: Release", text: "Approved!" });
    assert.ok(smtpReceivedBody.includes("Approved!"));

    // 3. Apple Ecosystem validation checks (safe without touching user's Calendar/Mail apps)
    assert.equal(isAppleEcosystemSupported(), process.platform === "darwin");
    await assert.rejects(() => createAppleCalendarEvent({ summary: "", startIso: "bad", endIso: "bad" }));
    await assert.rejects(() => createAppleReminder({ name: "" }));
    await assert.rejects(() => createAppleReminder({ name: "Test", dueIso: "not-a-date" }));
  } finally {
    await calSrv.close();
    await new Promise((r) => imapSrv.close(() => r()));
    await new Promise((r) => smtpSrv.close(() => r()));
  }
});
