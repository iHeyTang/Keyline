import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { emptyAgentDraft } from "./agent-draft.ts";
import {
  createComposerDraftCache,
  composerDraftCache,
  selectWebDraftScope,
  isAgentDraftEmpty,
  matterDraftKey,
  newTaskDraftKey,
  partnerDraftKey,
} from "./draft-cache.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test("draft keys and emptiness helpers classify drafts accurately", () => {
  assert.equal(partnerDraftKey(" ch-1 "), "partner:ch-1");
  assert.equal(matterDraftKey(" task-9 "), "matter:task-9");
  assert.equal(newTaskDraftKey(), "new-task");
  assert.equal(newTaskDraftKey("task"), "new-task");
  assert.equal(newTaskDraftKey("micro_tool"), "new-micro-tool");

  assert.equal(isAgentDraftEmpty(null), true);
  assert.equal(isAgentDraftEmpty(emptyAgentDraft()), true);
  assert.equal(isAgentDraftEmpty({ ...emptyAgentDraft(), text: "   \n  " }), true);
  assert.equal(isAgentDraftEmpty({ ...emptyAgentDraft(), text: "hello" }), false);
  assert.equal(
    isAgentDraftEmpty({
      ...emptyAgentDraft(),
      skills: [{ id: "skill:1", name: "review" }],
    }),
    false,
  );
  assert.equal(
    isAgentDraftEmpty({
      ...emptyAgentDraft(),
      contextRefs: [{ id: "ref:1", kind: "file", label: "README.md", path: "README.md" }],
    }),
    false,
  );
});

test("composerDraftCache keeps stable snapshot references, isolates scopes, and survives app restart", () => {
  const storage = createMemoryStorage();
  let clock = 1_700_000_000_000;
  const cache1 = createComposerDraftCache({ storage, debounceMs: 0, now: () => clock });

  // Referential stability for useSyncExternalStore on empty keys
  const emptyA1 = cache1.get(matterDraftKey("task-a"));
  const emptyA2 = cache1.get(matterDraftKey("task-a"));
  assert.equal(emptyA1, emptyA2);

  // Save drafts across partner, existing matters, new task, and micro-tool independently
  const fakeFile = { name: "screenshot.png", size: 1234 };
  cache1.set(partnerDraftKey("ch-partner-a"), {
    requestId: "req-partner-a",
    text: "帮我看下今天线上日志",
    attachments: [
      { id: "att-file", name: "screenshot.png", type: "image/png", size: 1234, file: fakeFile },
      { id: "att-ctx", name: "temp.txt", type: "text/plain", contextId: "ctx-temp" },
      { id: "att-art", name: "report.md", type: "text/markdown", size: 512, artifactId: "art-1" },
    ],
    skills: [{ id: "skill:ops", name: "运维排查" }],
    contextRefs: [{ id: "ctx:file:1", kind: "file", label: "server.log", path: "logs/server.log" }],
  });
  cache1.set(partnerDraftKey("ch-partner-b"), {
    requestId: "req-partner-b",
    text: "第二个伙伴的草稿",
    attachments: [],
  });
  cache1.set(matterDraftKey("task-1"), {
    requestId: "req-task-1",
    text: "补充一下：先跑回归再发版",
    attachments: [],
    command: { id: "review", label: "/review", title: "代码审查" },
  });
  cache1.set(newTaskDraftKey("task"), {
    requestId: "req-new-task",
    text: "新建任务：重构登录链路",
    attachments: [{ id: "art-2", name: "spec.pdf", type: "application/pdf", artifactId: "art-2" }],
  });
  cache1.set(newTaskDraftKey("micro_tool"), {
    requestId: "req-new-tool",
    text: "做一个日报汇总小工具",
    attachments: [],
  });

  // Same-session switching preserves live File & contextId attachments
  const partnerAInSession = cache1.get(partnerDraftKey("ch-partner-a"));
  assert.equal(partnerAInSession.attachments.length, 3);
  assert.equal(partnerAInSession.attachments[0].file, fakeFile);
  assert.equal(partnerAInSession.attachments[1].contextId, "ctx-temp");
  assert.equal(cache1.get(partnerDraftKey("ch-partner-b")).text, "第二个伙伴的草稿");
  assert.equal(cache1.get(matterDraftKey("task-1")).text, "补充一下：先跑回归再发版");
  assert.equal(cache1.get(newTaskDraftKey("task")).text, "新建任务：重构登录链路");
  assert.equal(cache1.get(newTaskDraftKey("micro_tool")).text, "做一个日报汇总小工具");

  // Simulate full app restart by instantiating a brand-new cache over the same storage
  clock += 5_000;
  const cache2 = createComposerDraftCache({ storage, debounceMs: 0, now: () => clock });

  const restoredPartnerA = cache2.get(partnerDraftKey("ch-partner-a"));
  assert.equal(restoredPartnerA.text, "帮我看下今天线上日志");
  assert.notEqual(restoredPartnerA.requestId, "req-partner-a");
  // Ephemeral File and contextId attachments are stripped on restart; artifactId attachment survives
  assert.deepEqual(restoredPartnerA.attachments, [
    { id: "att-art", name: "report.md", type: "text/markdown", size: 512, artifactId: "art-1" },
  ]);
  assert.deepEqual(restoredPartnerA.skills, [{ id: "skill:ops", name: "运维排查" }]);
  assert.deepEqual(restoredPartnerA.contextRefs, [
    { id: "ctx:file:1", kind: "file", label: "server.log", path: "logs/server.log" },
  ]);

  assert.equal(cache2.get(partnerDraftKey("ch-partner-b")).text, "第二个伙伴的草稿");
  assert.equal(cache2.get(matterDraftKey("task-1")).text, "补充一下：先跑回归再发版");
  assert.equal(cache2.get(matterDraftKey("task-1")).command?.id, "review");
  assert.equal(cache2.get(newTaskDraftKey("task")).text, "新建任务：重构登录链路");
  assert.equal(cache2.get(newTaskDraftKey("task")).attachments[0]?.artifactId, "art-2");
  assert.equal(cache2.get(newTaskDraftKey("micro_tool")).text, "做一个日报汇总小工具");
});

test("clearIfRequestMatches clears only matching request and removing all content clears persisted entry", () => {
  const storage = createMemoryStorage();
  const cache = createComposerDraftCache({ storage, debounceMs: 0 });
  const key = matterDraftKey("task-42");

  let notifications = 0;
  const unsub = cache.subscribe(key, () => {
    notifications += 1;
  });

  cache.set(key, { requestId: "req-1", text: "第一版草稿", attachments: [] });
  assert.equal(notifications, 1);

  // Stale / mismatched requestId does NOT wipe newer draft
  assert.equal(cache.clearIfRequestMatches(key, "req-other"), false);
  assert.equal(cache.get(key).text, "第一版草稿");

  // Matching requestId clears draft from both memory and storage
  assert.equal(cache.clearIfRequestMatches(key, "req-1"), true);
  assert.equal(cache.get(key).text, "");
  assert.equal(cache.hasNonEmpty(key), false);
  assert.equal(notifications, 2);

  // Restart does not resurrect cleared draft
  const afterRestart = createComposerDraftCache({ storage, debounceMs: 0 });
  assert.equal(afterRestart.get(key).text, "");

  // Manually erasing text back to empty also deletes persisted entry
  cache.set(key, { requestId: "req-2", text: "临时输入", attachments: [] });
  assert.equal(cache.hasNonEmpty(key), true);
  cache.update(key, (prev) => ({ ...prev, text: "   " }));
  assert.equal(cache.hasNonEmpty(key), false);
  const afterEraseRestart = createComposerDraftCache({ storage, debounceMs: 0 });
  assert.equal(afterEraseRestart.get(key).text, "");

  unsub();
});

test("composerDraftCache flushes debounced writes, prunes expired/overflow entries, protects new-task keys, and handles corrupt storage", () => {
  const storage = createMemoryStorage();
  let clock = 1_700_000_000_000;
  const cache = createComposerDraftCache({
    storage,
    debounceMs: 5_000,
    maxEntries: 4,
    maxAgeMs: 1_000,
    now: () => clock,
  });

  cache.set(newTaskDraftKey("task"), { requestId: "r-nt", text: "长期未发的新建任务", attachments: [] });
  clock += 10;
  cache.set(matterDraftKey("t1"), { requestId: "r-1", text: "t1", attachments: [] });
  clock += 10;
  cache.set(matterDraftKey("t2"), { requestId: "r-2", text: "t2", attachments: [] });
  clock += 10;
  cache.set(matterDraftKey("t3"), { requestId: "r-3", text: "t3", attachments: [] });
  clock += 10;
  cache.set(matterDraftKey("t4"), { requestId: "r-4", text: "t4", attachments: [] });

  // Not yet written due to debounce; flush writes immediately
  assert.equal(storage.map.size, 0);
  cache.flush();
  assert.equal(storage.map.size, 1);

  const afterOverflow = createComposerDraftCache({ storage, debounceMs: 0, maxAgeMs: 1_000, now: () => clock });
  // Protected new-task key survives LRU eviction even though it was oldest; oldest non-protected t1 is evicted
  assert.equal(afterOverflow.get(newTaskDraftKey("task")).text, "长期未发的新建任务");
  assert.equal(afterOverflow.get(matterDraftKey("t1")).text, "");
  assert.equal(afterOverflow.get(matterDraftKey("t4")).text, "t4");

  // Past TTL: expired entries are pruned cleanly on hydration
  clock += 2_000;
  const afterTtl = createComposerDraftCache({ storage, debounceMs: 0, maxAgeMs: 1_000, now: () => clock });
  assert.equal(afterTtl.get(newTaskDraftKey("task")).text, "");
  assert.equal(afterTtl.get(matterDraftKey("t4")).text, "");

  // Corrupt JSON does not throw
  storage.setItem("keyline.composer.drafts.v1", "{not valid json");
  const afterCorrupt = createComposerDraftCache({ storage, debounceMs: 0, now: () => clock });
  assert.equal(afterCorrupt.get(matterDraftKey("t4")).text, "");
});

test("newTaskMeta persists assignee, project, and safety mode across restarts and clears on submit", () => {
  const storage = createMemoryStorage();
  let clock = 1_700_000_000_000;
  const cache = createComposerDraftCache({ storage, debounceMs: 0, now: () => clock });

  cache.saveNewTaskMeta({
    assigneeId: "agent:coder",
    projectId: "proj:keyline",
    safetyOverride: "workspace_write",
  });

  const restarted = createComposerDraftCache({ storage, debounceMs: 0, now: () => clock + 100 });
  assert.deepEqual(restarted.loadNewTaskMeta(), {
    assigneeId: "agent:coder",
    projectId: "proj:keyline",
    safetyOverride: "workspace_write",
    updatedAt: clock,
  });

  restarted.clearNewTaskMeta();
  assert.equal(restarted.loadNewTaskMeta(), null);
});

test("AgentComposer, MatterXrayView, and AgentWorkspaceWindow wire persistent draft cache across all three composers", () => {
  const composerSrc = readFileSync(join(import.meta.dirname, "AgentComposer.tsx"), "utf8");
  const matterSrc = readFileSync(join(import.meta.dirname, "MatterXrayView.tsx"), "utf8");
  const workspaceSrc = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");

  // AgentComposer supports persistenceKey backed by composerDraftCache
  assert.match(composerSrc, /persistenceKey\?:\s*string \| null/);
  assert.match(composerSrc, /composerDraftCache\.subscribe\(/);

  // MatterXrayView persists drafts per matterId and no longer resets draft on matter switch
  assert.match(matterSrc, /matterDraftKey\(matterId\)/);
  assert.match(matterSrc, /useIsolatedAgentDraft\(undefined,\s*undefined,\s*matterDraftPersistenceKey\)/);
  assert.match(matterSrc, /composerDraftCache\.clearIfRequestMatches\(matterDraftKey\(submittedMatterId\),\s*submission\.requestId\)/);
  assert.doesNotMatch(matterSrc, /setInstructionDraft\(emptyAgentDraft\(\)\)/);

  // AgentWorkspaceWindow persists drafts per partner channel and for New Task / Micro-Tool modal
  assert.match(workspaceSrc, /partnerDraftKey\(activeChatChannelIdForDraft\)/);
  assert.match(workspaceSrc, /useIsolatedAgentDraft\(controlledDraft,\s*onDraftChange,\s*chatDraftPersistenceKey\)/);
  assert.match(workspaceSrc, /newTaskDraftKey\(taskModalIntent\)/);
  assert.match(workspaceSrc, /composerDraftCache\.loadNewTaskMeta\(\)/);
  assert.match(workspaceSrc, /composerDraftCache\.saveNewTaskMeta\(/);
  assert.match(workspaceSrc, /composerDraftCache\.clearNewTaskMeta\(\)/);
  assert.match(workspaceSrc, /composerDraftCache\.flush\(\)/);
  assert.match(workspaceSrc, /updateChatDraftForChannel\(/);
  assert.match(workspaceSrc, /clearChatDraftIfMatches\(/);
});

test("desktop web isolates draft text, attachments, and new-task metadata by account and computer", () => {
  const saved = globalThis.window;
  globalThis.window = { localStorage: createMemoryStorage() };
  try {
    selectWebDraftScope("one", "office");
    const key = newTaskDraftKey();
    composerDraftCache.set(key, {
      requestId: "a", text: "office draft",
      attachments: [{ id: "a", name: "report", artifactId: "office-file" }],
    });
    composerDraftCache.saveNewTaskMeta({ projectId: "office-project" });
    for (const [userId, deviceId] of [["one", "home"], ["two", "office"], ["one", undefined]]) {
      selectWebDraftScope(userId, deviceId);
      assert.equal(composerDraftCache.hasNonEmpty(key), false);
      assert.equal(composerDraftCache.loadNewTaskMeta(), null);
    }
    selectWebDraftScope("one", "office");
    assert.equal(composerDraftCache.get(key).text, "office draft");
    assert.equal(composerDraftCache.get(key).attachments[0].artifactId, "office-file");
    assert.equal(composerDraftCache.loadNewTaskMeta().projectId, "office-project");
  } finally {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  }
});
