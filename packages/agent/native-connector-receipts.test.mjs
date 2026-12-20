import { providerExports } from "./connectors/provider-test-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";

const { wechatPlugin, parseWeChatIlinkMessage } = providerExports("wechat");
const { wecomPlugin } = providerExports("wecom");
const { dingtalkPlugin } = providerExports("dingtalk");
const { webhookPlugin } = providerExports("webhook");

const chat = { externalChatId: "room", sourceKind: "group" };
const mention = { text: "check", mentions: [{ name: "Ada", openId: "u123" }] };
const file = { kind: "file", mime: "text/plain", name: "report.txt", base64: "c2FtcGxl" };

function context(platform, config = {}) {
  const cursors = new Map();
  return {
    endpoint: { platform, id: platform, config: { domain: "https://fixture.invalid", ...config } },
    secrets: { clientId: "fixture", clientSecret: "test", botId: "fixture", botSecret: "test", botToken: "test" },
    getCursor: key => cursors.get(key),
    setCursor: (key, value) => cursors.set(key, value),
  };
}

test("Webhook rejects failed business receipts and partial pages without losing cursor state", async t => {
  const ctx = context("webhook", { webhookUrl: "https://fixture.invalid/post", webhookFormat: "wecom", pollUrl: "https://fixture.invalid/feed" });
  let broken = true;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "POST") return Response.json({ errcode: 40001, errmsg: "rejected" });
    if (url.endsWith("/more")) {
      return broken ? new Response("", { status: 503 }) : Response.json([{ id: "more", text: "more" }]);
    }
    return Response.json({ items: Array.from({ length: 25 }, (_, i) => ({ id: i, text: String(i) })), next: "/more" });
  });
  assert.equal(webhookPlugin.verifySendsMessage, true);
  assert.equal((await webhookPlugin.verify(ctx)).ok, false);
  await assert.rejects(webhookPlugin.send(ctx, chat, mention), /40001/);
  const poll = () => webhookPlugin.poll(ctx, new AbortController().signal);
  await assert.rejects(poll(), /503/);
  assert.equal(ctx.getCursor("webhook_seen_ids"), undefined);
  broken = false;
  assert.equal((await poll()).length, 26);
  assert.equal((await poll()).length, 0);
  let fail = false;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("?cursor=")) return Response.json({ items: [{ id: "last", text: "last" }] });
    return Response.json({ items: [], hasMore: true, nextCursor: fail ? null : "abc" });
  });
  assert.equal((await poll()).length, 1);
  const known = ctx.getCursor("webhook_seen_ids");
  fail = true;
  await assert.rejects(poll(), /缺少下一页/);
  assert.equal(ctx.getCursor("webhook_seen_ids"), known);
});

test("iLink rejects either error code, distinguishes long polling from a timed-out send and never retries as text", async t => {
  const ctx = context("wechat", { ownerOpenIds: ["owner"] });
  const target = { ...chat, replyContext: { contextToken: "context" } };
  let payload, calls = 0;
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    calls++;
    if (payload) return Response.json(payload);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout"))));
  });
  for (payload of [{ ret: 3 }, { errcode: 4 }, { errcode: "4" }]) {
    await assert.rejects(wechatPlugin.verify(ctx), /失败/);
    await assert.rejects(wechatPlugin.send(ctx, target, mention), /失败/);
  }
  payload = null;
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", fn => original(fn, 2));
  const before = calls;
  await assert.rejects(wechatPlugin.send(ctx, target, { text: "", attachments: [{ ...file, base64: undefined, url: "https://fixture.invalid/file" }] }), /结果未知/);
  assert.equal(calls, before + 1);
  const ctrl = new AbortController();
  ctx.onStatus = () => ctrl.abort();
  await wechatPlugin.startStream(ctx, () => {}, ctrl.signal);
});

test("iLink uses the encrypted CDN media receipt and sends a file only after successful upload", async t => {
  const ctx = context("wechat");
  const target = { ...chat, replyContext: { contextToken: "context" } };
  let upload, item, ok = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/getuploadurl")) {
      upload = JSON.parse(init.body);
      return Response.json({ ret: 0, upload_full_url: "https://cdn.invalid/upload" });
    }
    if (url.endsWith("/upload")) {
      assert.equal(init.body.length, upload.filesize);
      assert.equal(upload.media_type, 3);
      assert.equal(upload.rawsize, 6);
      return new Response("", { headers: ok ? { "x-encrypted-param": "file-reference" } : {} });
    }
    if (url.endsWith("/sendmessage")) {
      item = JSON.parse(init.body).msg.item_list[0];
      return Response.json({ ret: 0 });
    }
    throw new Error("unexpected request");
  });
  const message = { text: "", attachments: [file] };
  await assert.rejects(wechatPlugin.send(ctx, target, message), /上传失败/);
  assert.equal(item, undefined);
  ok = true;
  assert.equal((await wechatPlugin.send(ctx, target, message)).chunksSent, 1);
  assert.equal(item.file_item.media.encrypt_query_param, "file-reference");
  const parsed = parseWeChatIlinkMessage("wx", { message_id: "id", message_type: 1, from_user_id: "sender", item_list: [item] });
  assert.match(parsed.attachments[0].downloadUrl, /encrypted_query_param=file-reference/);
});

test("DingTalk rejects business failures, routes valid mentions and checks native file receipts", async t => {
  const ctx = context("dingtalk");
  const bodies = [];
  let reject = true;
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    if (url.endsWith("/accessToken")) return Response.json({ accessToken: "fixture" });
    if (url.includes("/media/upload")) {
      assert.equal(body.get("media").name, "report.txt");
      return Response.json({ errcode: 0, media_id: "file-1" });
    }
    bodies.push(JSON.parse(body));
    return Response.json(reject ? { errcode: 40001 } : { errcode: 0, processQueryKey: "queued" });
  });
  const session = { ...chat, replyContext: { sessionWebhook: "https://fixture.invalid/webhook" } };
  await assert.rejects(dingtalkPlugin.send(ctx, session, mention), /40001/);
  await assert.rejects(dingtalkPlugin.send(ctx, chat, mention), /40001/);
  assert.deepEqual(bodies[0].at.atUserIds, ["u123"]);
  reject = false;
  const sent = await dingtalkPlugin.send(ctx, chat, { ...mention, attachments: [file] });
  assert.equal(sent.chunksSent, 2);
  assert.deepEqual(bodies.at(-2).atUserIds, ["u123"]);
  assert.equal(JSON.parse(bodies.at(-1).msgParam).mediaId, "file-1");
  await assert.rejects(dingtalkPlugin.send(ctx, chat, { ...mention, attachments: [{ name: "no-content" }] }), /未发送/);
});

test("WeCom binds passive requests to a fresh matching chat, checks ACKs and uploads encrypted inbound and native outbound files", async t => {
  let socket;
  const frames = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    receive(frame) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
    send(raw) {
      const frame = JSON.parse(raw);
      frames.push(frame);
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode: 0, body: { upload_id: "upload", media_id: "media" } }));
    }
    close() {}
  };
  const ctx = context("wecom");
  const ready = Promise.withResolvers();
  ctx.onStatus = status => { if (status === "connected") ready.resolve(); };
  const ctrl = new AbortController();
  const events = [];
  const started = wecomPlugin.startStream(ctx, e => events.push(e), ctrl.signal);
  t.after(async () => { ctrl.abort(); await started; });
  await ready.promise;
  const callback = id => socket.receive({ cmd: "aibot_msg_callback", headers: { req_id: id },
    body: { msgid: id, chattype: "group", chatid: "room", from: { userid: "someone" }, msgtype: "text", text: { content: "message" } } });
  callback("fresh");
  callback("stale");
  const target = { ...chat, replyContext: events[0].replyContext };
  await wecomPlugin.send(ctx, { ...target, externalChatId: "different" }, mention);
  assert.equal(frames.at(-1).cmd, "aibot_send_msg");
  await wecomPlugin.send(ctx, target, mention);
  assert.equal(frames.at(-1).cmd, "aibot_respond_msg");
  assert.match(frames.at(-1).body.stream.content, /<@u123>/);
  await wecomPlugin.send(ctx, target, mention);
  assert.equal(frames.at(-1).cmd, "aibot_send_msg");
  now += 11 * 60_000;
  callback("later");
  await wecomPlugin.send(ctx, { ...chat, replyContext: events[1].replyContext }, mention);
  assert.equal(frames.at(-1).cmd, "aibot_send_msg");
  assert.equal(await wecomPlugin.beginTypingIndicator(ctx, { ...chat, replyContext: events[1].replyContext }), null);
  const receipt = await wecomPlugin.send(ctx, chat, { text: "", attachments: [file] });
  assert.equal(receipt.chunksSent, 1);
  assert.deepEqual(frames.slice(-4).map(e => e.cmd), ["aibot_upload_media_init", "aibot_upload_media_chunk", "aibot_upload_media_finish", "aibot_send_msg"]);
  assert.equal(frames.at(-1).body.file.media_id, "media");
  const key = Buffer.alloc(32, 5);
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  const encoded = Buffer.concat([cipher.update("sample"), cipher.final()]);
  t.mock.method(globalThis, "fetch", async () => new Response(encoded));
  const decoded = await wecomPlugin.downloadAttachment(ctx, { kind: "file", downloadUrl: "https://fixture.invalid/media", aesKey: key.toString("base64") });
  assert.equal(decoded.base64, file.base64);
  const actions = [];
  ctx.onCardAction = async action => {
    actions.push(action);
    return { toast: { type: "success", content: "已处理" } };
  };
  const cardPayload = wecomPlugin.remoteCards.approval({
    approval: { id: "test-approval", title: "同意导出", detail: {} }, state: "pending", shortCode: "A123",
  });
  await wecomPlugin.send(ctx, { externalChatId: "boss", sourceKind: "owner_dm" }, { text: "test", cardPayload });
  const native = frames.at(-1).body.template_card;
  assert.equal(native.card_type, "button_interaction");
  const click = user => socket.receive({
    cmd: "aibot_event_callback", headers: { req_id: "click-" + user },
    body: { msgid: "e_" + user, aibotid: "fixture", chattype: "single", from: { userid: user },
      event: { eventtype: "template_card_event", task_id: native.task_id, event_key: native.button_list[1].key } },
  });
  click("someone");
  click("boss");
  click("boss");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].actionValue.approval_id, "test-approval");
  assert.equal(actions[0].actionValue.status, "rejected");
  assert.equal(frames.at(-1).cmd, "aibot_respond_update_msg");
});

test("DingTalk approval sends only configured owner cards, binds callbacks to track and recipient, and retires resolved buttons", async t => {
  let socket, subscriptions;
  const delivered = [];
  const updates = [];
  const plain = [];
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send() {}
    close() {}
    click(outTrackId, userId, actionIds, override = {}) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
        type: "CALLBACK", headers: { topic: "/v1.0/card/instances/callback", messageId: "event_" + outTrackId },
        data: JSON.stringify({ outTrackId, userId, userIdType: 1, spaceType: "IM_ROBOT",
          spaceId: "dtv1.card//IM_ROBOT." + userId,
          value: JSON.stringify({ cardPrivateData: { actionIds, params: { approval_id: "untrusted" } } }), ...override }),
      }) }));
    }
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    if (url.endsWith("connections/open")) {
      subscriptions = data.subscriptions;
      return Response.json({ endpoint: "wss://fixture.invalid", ticket: "mock" });
    }
    if (url.endsWith("/accessToken")) return Response.json({ accessToken: "test" });
    if (url.endsWith("/createAndDeliver")) {
      delivered.push(data);
      return Response.json({ success: true, result: {
        outTrackId: data.outTrackId, deliverResults: [{ success: data.cardTemplateId !== "broken" }],
      } });
    }
    if (url.endsWith("/card/instances") && init.method === "PUT") {
      updates.push(data);
      return Response.json({ success: true, result: true });
    }
    if (url.endsWith("/oToMessages/batchSend")) {
      plain.push(data);
      return Response.json({ processQueryKey: "text" });
    }
    throw new Error("unexpected request");
  });
  const actions = [];
  const owner = { externalChatId: "conv-one", sourceKind: "owner_dm", replyContext: { senderStaffId: "owner" } };
  const approval = { id: "request-id", title: "审批", status: "pending", detail: {} };
  const prompt = (options = undefined) => ({
    text: "fallback", format: "card",
    cardPayload: dingtalkPlugin.remoteCards.approval({ state: "pending", shortCode: "ABC", approval: { ...approval, options } }),
  });
  const start = async approvalCardTemplateId => {
    const ctx = context("dingtalk", { approvalCardTemplateId });
    const ctrl = new AbortController();
    const ready = Promise.withResolvers();
    ctx.onStatus = status => { if (status === "connected") ready.resolve(); };
    ctx.onCardAction = async action => {
      actions.push(action);
      await dingtalkPlugin.updateMessage(ctx, action.externalMessageId, {
        text: "approved", cardPayload: dingtalkPlugin.remoteCards.approval({
          state: "resolved", shortCode: "ABC", approval: { ...approval, status: action.actionValue.status },
        }),
      });
      return { toast: { type: "success", content: "已处理" } };
    };
    const running = dingtalkPlugin.startStream(ctx, () => {}, ctrl.signal);
    t.after(async () => { ctrl.abort(); await running; });
    await ready.promise;
    return { ctx, stop: async () => { ctrl.abort(); await running; } };
  };
  const disabled = await start("");
  assert.equal(subscriptions.length, 1);
  await dingtalkPlugin.send(disabled.ctx, owner, prompt());
  assert.equal(plain.length, 1);
  await disabled.stop();
  const active = await start("template-id");
  assert.equal(subscriptions[1].topic, "/v1.0/card/instances/callback");
  await dingtalkPlugin.send(active.ctx, owner, prompt([{ id: "custom", label: "自定义" }]));
  assert.equal(plain.length, 2);
  const { externalMessageId } = await dingtalkPlugin.send(active.ctx, owner, prompt());
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].callbackType, "STREAM");
  assert.equal(delivered[0].openSpaceId, "dtv1.card//IM_ROBOT.owner");
  assert.equal(delivered[0].cardData.cardParamMap.status, "pending");
  socket.click("wrong", "owner", ["approve"]);
  socket.click(externalMessageId, "another", ["approve"]);
  socket.click(externalMessageId, "owner", ["approve"], { spaceType: "IM_GROUP" });
  socket.click(externalMessageId, "owner", ["approve", "reject"]);
  socket.click(externalMessageId, "owner", ["not-a-button"]);
  assert.equal(actions.length, 0);
  socket.click(externalMessageId, "owner", ["reject"]);
  socket.click(externalMessageId, "owner", ["approve"]);
  await new Promise(resolve => setImmediate(resolve));
  socket.click(externalMessageId, "owner", ["approve"]);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].actionValue.approval_id, approval.id);
  assert.equal(actions[0].actionValue.status, "rejected");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].cardData.cardParamMap.status, "rejected");
  const second = await dingtalkPlugin.send(active.ctx, owner, prompt());
  await dingtalkPlugin.updateMessage(active.ctx, second.externalMessageId, {
    text: "resolved", cardPayload: dingtalkPlugin.remoteCards.approval({
      state: "resolved", shortCode: "ABC", approval: { ...approval, status: "approved" },
    }),
  });
  socket.click(second.externalMessageId, "owner", ["reject"]);
  assert.equal(actions.length, 1);
  await active.stop();
  const broken = await start("broken");
  await assert.rejects(dingtalkPlugin.send(broken.ctx, owner, prompt()), /未确认/);
  socket.click(delivered.at(-1).outTrackId, "owner", ["approve"]);
  assert.equal(actions.length, 1);
  assert.equal(plain.length, 2, "no text retry after an indeterminate delivery");
});
