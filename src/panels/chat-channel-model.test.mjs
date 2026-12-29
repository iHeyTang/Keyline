import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readDeskCss } from "./read-desk-css.mjs";
import test from "node:test";
import {
  findCanonicalDirectChannel,
  isExpertDirectSelected,
  isExternalChannel,
  isExternalChannelSelected,
  isPartnerExternalListExpanded,
  isPrimaryDirectChannel,
  isTopicChannel,
  isTopicSelected,
  resolveActiveDirectChannel,
  selectExternalChannels,
  selectTopicChannels,
} from "./chat-channel-model.ts";

function makeAgent(id, name, slug) {
  return {
    id,
    name,
    slug,
    description: `${name}简介`,
    systemPrompt: "",
    runtimeProviderId: "rt:codex",
    workspacePolicy: "isolated_dir",
    memoryMode: "read_global_write_private",
    skillIds: [],
    extensionIds: ["*"],
    mcpPolicy: { mode: "none", allowedServerIds: [] },
    isBuiltin: true,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeChannel(overrides) {
  return {
    id: "channel:test",
    kind: "direct",
    title: "测试频道",
    description: "",
    guardrails: { maxReviewRounds: 2 },
    pinned: false,
    archived: false,
    lastActivityAt: 100,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

const agents = [
  makeAgent("agent:general", "通用助手", "general"),
  makeAgent("agent:coordinator", "项目总控", "coordinator"),
  makeAgent("agent:coder", "研发工程师", "coder"),
];
const agentsById = new Map(agents.map((a) => [a.id, a]));

const sampleChannels = [
  makeChannel({ id: "channel:secretary", kind: "direct", title: "日常交代", primaryAgentId: "agent:coordinator", pinned: true, lastActivityAt: 200 }),
  makeChannel({ id: "channel:general", kind: "direct", title: "通用助手", primaryAgentId: "agent:general", lastActivityAt: 150 }),
  makeChannel({ id: "channel:team-1", kind: "team", title: "新品发布冲刺", primaryAgentId: "agent:coordinator", lastActivityAt: 400 }),
  makeChannel({ id: "channel:sec:1442", kind: "direct", title: "新对话 · 14:42", primaryAgentId: "agent:coordinator", lastActivityAt: 300 }),
  makeChannel({ id: "channel:topic:coder1", kind: "direct", title: "新对话 · 14:50", primaryAgentId: "agent:coder", lastActivityAt: 320 }),
  makeChannel({ id: "channel:direct-coder", kind: "direct", title: "研发工程师", primaryAgentId: "agent:coder", lastActivityAt: 120 }),
];

test("topic list strictly excludes legacy group chats and all 1:1 primary direct channels", () => {
  const topics = selectTopicChannels(sampleChannels, agentsById, "");
  assert.deepEqual(
    topics.map((c) => c.id),
    ["channel:topic:coder1", "channel:sec:1442"],
  );
  assert.equal(topics.some((c) => c.kind === "team"), false);
  assert.equal(topics.some((c) => c.id === "channel:secretary"), false);
  assert.equal(topics.some((c) => c.id === "channel:general"), false);
  assert.equal(topics.some((c) => c.id === "channel:direct-coder"), false);
});

test("legacy team channel automatically falls back to a clean 1:1 direct channel", () => {
  const resolved = resolveActiveDirectChannel(sampleChannels, "channel:team-1", agents);
  assert.equal(resolved?.kind, "direct");
  assert.equal(resolved?.id, "channel:general");
});

test("selecting a topic never highlights the underlying agent in experts list", () => {
  const topic = sampleChannels.find((c) => c.id === "channel:sec:1442");
  assert.equal(isTopicChannel(topic), true);
  assert.equal(isPrimaryDirectChannel(topic), false);
  assert.equal(isTopicSelected(topic, "channel:sec:1442"), true);
  assert.equal(isExpertDirectSelected(topic, "agent:coordinator"), false);
  assert.equal(isExpertDirectSelected(topic, "agent:general"), false);
});

test("clicking 通用助手 or 项目总控 highlights only that expert and never jumps to topics", () => {
  const general = findCanonicalDirectChannel(sampleChannels, "agent:general");
  assert.equal(general?.id, "channel:general");
  assert.equal(isExpertDirectSelected(general, "agent:general"), true);
  assert.equal(isExpertDirectSelected(general, "agent:coordinator"), false);

  const topics = selectTopicChannels(sampleChannels, agentsById, "");
  assert.equal(topics.some((c) => c.id === general.id), false);

  const coord = findCanonicalDirectChannel(sampleChannels, "agent:coordinator");
  assert.equal(coord?.id, "channel:secretary");
  assert.equal(isExpertDirectSelected(coord, "agent:coordinator"), true);
  assert.equal(isTopicSelected(coord, "channel:sec:1442"), false);
});

test("findCanonicalDirectChannel never hijacks a newer topic thread", () => {
  const coderDirect = findCanonicalDirectChannel(sampleChannels, "agent:coder");
  assert.equal(coderDirect?.id, "channel:direct-coder");
  assert.equal(isTopicChannel(coderDirect), false);
});

test("strict global single-selection invariant holds for every 1:1 direct and topic channel", () => {
  const topics = selectTopicChannels(sampleChannels, agentsById, "");
  const directChannels = sampleChannels.filter((c) => c.kind === "direct");
  for (const ch of directChannels) {
    const selectedTopics = topics.filter((item) => isTopicSelected(ch, item.id)).length;
    const selectedExperts = agents.filter((ag) => isExpertDirectSelected(ch, ag.id)).length;
    assert.equal(selectedTopics + selectedExperts, 1, `Expected exactly 1 selection for ${ch.id}, got topics=${selectedTopics}, experts=${selectedExperts}`);
  }
});

test("external Feishu DM and group channels appear in selectExternalChannels and NEVER hijack partner's local direct chat", () => {
  const feishuDm = makeChannel({
    id: "ext:feishu:dm1234567890ab",
    kind: "direct",
    title: "[飞书] 我的单聊",
    primaryAgentId: "agent:coder",
    lastActivityAt: 9999,
  });
  const feishuGroup = makeChannel({
    id: "ext:feishu:grp1234567890a",
    kind: "direct",
    title: "[飞书] 研发核心群",
    primaryAgentId: "agent:coder",
    lastActivityAt: 10000,
  });
  const all = [...sampleChannels, feishuDm, feishuGroup];

  assert.equal(isExternalChannel(feishuDm), true);
  assert.equal(isExternalChannel(feishuGroup), true);
  assert.equal(isPrimaryDirectChannel(feishuDm), false);
  assert.equal(isPrimaryDirectChannel(feishuGroup), false);

  // Even though Feishu chats have much newer lastActivityAt, partner's canonical local direct chat is preserved!
  const canonical = findCanonicalDirectChannel(all, "agent:coder");
  assert.equal(canonical?.id, "channel:direct-coder");

  // External chats are cleanly surfaced by selectExternalChannels (newest first), not mixed into local topic channels.
  const exts = selectExternalChannels(all, agentsById, "");
  assert.deepEqual(exts.map((c) => c.id), [feishuGroup.id, feishuDm.id]);
  assert.equal(selectTopicChannels(all, agentsById, "").some((c) => c.id.startsWith("ext:")), false);

  // Selecting an external group does not highlight the local partner row as active.
  assert.equal(isExternalChannelSelected(feishuGroup, feishuGroup.id), true);
  assert.equal(isExpertDirectSelected(feishuGroup, "agent:coder"), false);
});

test("partner external group/DM lists default to collapsed and respond cleanly to toggle, selection, and search", () => {
  // Collapsed by default regardless of small count (1, 3, 5)
  for (const extCount of [1, 3, 5, 8]) {
    assert.equal(
      isPartnerExternalListExpanded({
        extCount,
        hasSelectedExt: false,
        hasSearchQuery: false,
        userExpanded: undefined,
      }),
      false,
    );
  }

  // Never expands when there are zero external chats
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 0,
      hasSelectedExt: true,
      hasSearchQuery: true,
      userExpanded: true,
    }),
    false,
  );

  // Explicit user toggle opens and closes
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 3,
      hasSelectedExt: false,
      hasSearchQuery: false,
      userExpanded: true,
    }),
    true,
  );
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 3,
      hasSelectedExt: true,
      hasSearchQuery: false,
      userExpanded: false,
    }),
    false,
  );

  // Active external chat expands unless user explicitly collapsed it
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 3,
      hasSelectedExt: true,
      hasSearchQuery: false,
      userExpanded: undefined,
    }),
    true,
  );

  // Active search query expands matching external chats
  assert.equal(
    isPartnerExternalListExpanded({
      extCount: 2,
      hasSelectedExt: false,
      hasSearchQuery: true,
      userExpanded: false,
    }),
    true,
  );
});

test("external messages reader flattens channels without partner trees and uses collapsible reader bar", async () => {
  const {
    formatExternalChannelShortTime,
    isExternalChannelUnread,
    partitionExternalChannelsForRail,
    resolveExternalChannelPreviewText,
  } = await import("./external-messages-model.ts");

  const feishuGroup = makeChannel({
    id: "ext:feishu:grp_1",
    title: "[飞书] 产品研发群",
    description: "发布清单核对",
    lastActivityAt: 300,
    lastReplyAt: 300,
    lastViewedAt: 100,
  });
  const wecomDm = makeChannel({
    id: "ext:wecom:dm_1",
    title: "[企微] 客户对接",
    description: "客户对接",
    lastActivityAt: 500,
    lastReplyAt: 500,
    lastViewedAt: 500,
  });
  const feishuPending = makeChannel({
    id: "ext:feishu:grp_2",
    title: "[飞书] 线上告警群",
    description: "",
    lastActivityAt: 200,
  });

  assert.equal(isExternalChannelUnread(feishuGroup), true);
  assert.equal(isExternalChannelUnread(wecomDm), false);
  assert.equal(resolveExternalChannelPreviewText(feishuGroup, "产品研发群"), "发布清单核对");
  assert.equal(resolveExternalChannelPreviewText(wecomDm, "客户对接"), undefined);
  assert.equal(formatExternalChannelShortTime(1000, (zh) => zh, 30_000), "刚刚");
  assert.equal(formatExternalChannelShortTime(1000, (zh) => zh, 181_000), "3m");

  const partitioned = partitionExternalChannelsForRail({
    channels: [feishuGroup, wecomDm, feishuPending],
    pendingApprovalsByChannel: new Map([[feishuPending.id, 1]]),
    platformFilter: "all",
    getPlatformInfo: (ch) => (ch.id.includes(":feishu:")
      ? { platformKey: "feishu", platformLabel: "飞书" }
      : { platformKey: "wecom", platformLabel: "企微" }),
  });

  assert.deepEqual(partitioned.attentionChannels.map((c) => c.id), ["ext:feishu:grp_2"]);
  assert.deepEqual(partitioned.regularChannels.map((c) => c.id), ["ext:wecom:dm_1", "ext:feishu:grp_1"]);
  assert.deepEqual(partitioned.platformOptions.map((p) => p.key), ["feishu", "wecom"]);

  const feishuOnly = partitionExternalChannelsForRail({
    channels: [feishuGroup, wecomDm, feishuPending],
    pendingApprovalsByChannel: new Map([[feishuPending.id, 1]]),
    platformFilter: "feishu",
    getPlatformInfo: (ch) => (ch.id.includes(":feishu:")
      ? { platformKey: "feishu", platformLabel: "飞书" }
      : { platformKey: "wecom", platformLabel: "企微" }),
  });
  assert.deepEqual(feishuOnly.attentionChannels.map((c) => c.id), ["ext:feishu:grp_2"]);
  assert.deepEqual(feishuOnly.regularChannels.map((c) => c.id), ["ext:feishu:grp_1"]);

  const workspaceSource = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(workspaceSource, /className="pp-ext-rail-item"/);
  assert.match(workspaceSource, /className="pp-ext-rail-heading"/);
  assert.match(workspaceSource, /data-tour-target="external"/);
  assert.match(workspaceSource, /<ExternalMessagesReaderBar/);
  assert.doesNotMatch(workspaceSource, /pp-partner-ext-toggle|pp-partner-ext-list|pp-ext-switcher|pp-ext-channel-banner/);

  const deskCss = readDeskCss(join(import.meta.dirname, "paperclip-desk.css"));
  assert.match(deskCss, /\.pp-ext-rail-item\s*\{/);
  assert.match(deskCss, /\.pp-ext-reader-bar\s*\{[^}]*width:\s*fit-content;[^}]*border:\s*0;[^}]*border-radius:\s*999px;/s);
  assert.match(deskCss, /\.pp-ext-reader-bar\[data-state="running"\]\s*\{/);
  assert.match(deskCss, /\.pp-ext-composer-strip\s*\{/);
  assert.doesNotMatch(deskCss, /\.pp-ext-reply-box\s*\{|\.pp-ext-reply-textarea\s*\{|\.pp-ext-followup-head\s*\{/);
  assert.doesNotMatch(deskCss, /\.pp-partner-ext-toggle\s*\{|\.pp-ext-switcher\s*\{|\.pp-ext-channel-banner\s*\{/);
});

test("ExternalMessagesReaderBar unifies external reply and local follow-up on AgentComposer and supports collapsed/running modes", async () => {
  const { transformSync } = await import("esbuild");
  const { runInNewContext } = await import("node:vm");
  const React = await import("react");
  const jsxRuntime = await import("react/jsx-runtime");
  const { renderToStaticMarkup } = await import("react-dom/server");

  const src = readFileSync(join(import.meta.dirname, "ExternalMessagesReaderBar.tsx"), "utf8");
  const { code } = transformSync(src, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const capturedComposerProps = [];
  const mod = { exports: {} };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === "react") return React;
      if (id === "react/jsx-runtime") return jsxRuntime;
      if (id === "../../packages/ui/index.js") {
        return {
          Button: ({ children, ...rest }) => React.createElement("button", rest, children),
        };
      }
      if (id === "../shared/i18n") {
        return {
          useI18n: () => ({
            tr: (zh, _en, vars) => (vars
              ? zh.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""))
              : zh),
          }),
        };
      }
      if (id === "./AgentComposer") {
        return {
          AgentComposer: (props) => {
            capturedComposerProps.push(props);
            return React.createElement(
              "div",
              { className: `stub-agent-composer ${props.className ?? ""}`, "data-allow-attachments": String(props.allowAttachments), "data-submit-mode": props.submitMode ?? "enter" },
              props.statusBanner,
              React.createElement("textarea", { "aria-label": props.label, placeholder: props.placeholder, defaultValue: props.draft?.text ?? "" }),
              props.secondarySubmitAction,
              React.createElement("button", { type: "submit" }, props.submitLabel ?? "发送"),
            );
          },
        };
      }
      if (id === "./agent-draft") {
        return {
          emptyAgentDraft: () => ({ requestId: "req-1", text: "", attachments: [] }),
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  const { ExternalMessagesReaderBar } = mod.exports;
  const capturedLocalOverrides = [];
  const baseProps = {
    onModeChange: () => {},
    platformLabel: "飞书",
    chatTitle: "产品研发群",
    botLabel: "研发机器人",
    canReplyExternally: true,
    isRunning: false,
    stopping: false,
    onStopRun: () => {},
    onSendExternalReply: async () => {},
    renderLocalComposer: (overrides) => {
      capturedLocalOverrides.push(overrides);
      return React.createElement("div", { className: `stub-composer ${overrides?.className ?? ""}` }, overrides?.statusBanner, "COMPOSER");
    },
  };

  const collapsedHtml = renderToStaticMarkup(React.createElement(ExternalMessagesReaderBar, { ...baseProps, mode: "collapsed" }));
  assert.match(collapsedHtml, /data-state="actions"/);
  assert.match(collapsedHtml, /回复到飞书/);
  assert.match(collapsedHtml, /本地追问/);
  assert.doesNotMatch(collapsedHtml, /COMPOSER/);

  const readOnlyHtml = renderToStaticMarkup(React.createElement(ExternalMessagesReaderBar, {
    ...baseProps,
    mode: "collapsed",
    canReplyExternally: false,
  }));
  assert.match(readOnlyHtml, /data-state="readonly"/);
  assert.doesNotMatch(readOnlyHtml, /回复到飞书/);
  assert.match(readOnlyHtml, /本地追问/);

  const replyHtml = renderToStaticMarkup(React.createElement(ExternalMessagesReaderBar, { ...baseProps, mode: "external_reply" }));
  assert.match(replyHtml, /data-mode="reply"/);
  assert.match(replyHtml, /stub-agent-composer/);
  assert.match(replyHtml, /pp-ext-composer-strip/);
  assert.match(replyHtml, /以机器人「研发机器人」身份回复到「产品研发群」/);
  assert.match(replyHtml, /发送到飞书/);
  assert.match(replyHtml, /取消/);
  assert.equal(capturedComposerProps.length, 1);
  assert.equal(capturedComposerProps[0].allowAttachments, false);
  assert.equal(capturedComposerProps[0].showReviewQueue, false);
  assert.equal(capturedComposerProps[0].submitMode, "enter");
  assert.equal(typeof capturedComposerProps[0].onEscape, "function");

  const followupHtml = renderToStaticMarkup(React.createElement(ExternalMessagesReaderBar, { ...baseProps, mode: "local_followup" }));
  assert.match(followupHtml, /data-mode="followup"/);
  assert.match(followupHtml, /pp-ext-composer-strip/);
  assert.match(followupHtml, /仅本地向 AI 追问这段记录，不会发回飞书/);
  assert.match(followupHtml, /COMPOSER/);
  assert.equal(capturedLocalOverrides.length, 1);
  assert.equal(typeof capturedLocalOverrides[0]?.onEscape, "function");
  assert.ok(capturedLocalOverrides[0]?.statusBanner);

  const runningHtml = renderToStaticMarkup(React.createElement(ExternalMessagesReaderBar, {
    ...baseProps,
    mode: "collapsed",
    isRunning: true,
  }));
  assert.match(runningHtml, /data-state="running"/);
  assert.match(runningHtml, /pp-ext-reader-running-text/);
  assert.match(runningHtml, /pp-ext-reader-stop/);
  assert.match(runningHtml, /AI 正在本地分析这段记录/);
  assert.match(runningHtml, /停止/);
});

test("ChatTurnRow inline edit and AgentComposer capability controls share unified composer", () => {
  const composerSrc = readFileSync(join(import.meta.dirname, "AgentComposer.tsx"), "utf8");
  assert.match(composerSrc, /allowAttachments\s*=\s*true/);
  assert.match(composerSrc, /allowVoice\s*=\s*true/);
  assert.match(composerSrc, /showReviewQueue\s*=\s*true/);
  assert.match(composerSrc, /submitMode\s*=\s*"enter"/);
  assert.match(composerSrc, /secondarySubmitAction/);
  assert.match(composerSrc, /event\.key === "Escape" && onEscape/);

  const chatTurnSrc = readFileSync(join(import.meta.dirname, "ChatTurnRow.tsx"), "utf8");
  assert.match(chatTurnSrc, /<AgentComposer[\s\S]*className="pp-inline-edit-composer"/);
  assert.match(chatTurnSrc, /allowAttachments=\{false\}/);
  assert.match(chatTurnSrc, /showReviewQueue=\{false\}/);
  assert.match(chatTurnSrc, /submitMode="enter"/);
  assert.doesNotMatch(chatTurnSrc, /pp-user-inline-edit-textarea/);

  const reviewQueueCss = readFileSync(join(import.meta.dirname, "review-queue.css"), "utf8");
  assert.match(reviewQueueCss, /\.agent-composer\.pp-inline-edit-composer\s*\{/);
  assert.doesNotMatch(reviewQueueCss, /\.pp-user-inline-edit-textarea\s*\{/);
});
