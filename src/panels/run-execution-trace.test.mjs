import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as execution from "../../packages/agent/execution-trace.ts";

const source = readFileSync(new URL("./RunExecutionTrace.tsx", import.meta.url), "utf8");

test("RunExecutionTrace stays collapsed by default for running sessions and resets when switching runs", () => {
  assert.match(
    source,
    /const \[manualOpen, setManualOpen\] = useState\(false\);/,
    "RunExecutionTrace must default to collapsed (false)",
  );
  assert.doesNotMatch(
    source,
    /showLiveWorking\s*&&\s*visibleSteps\.length\s*>\s*0/,
    "RunExecutionTrace must not auto-expand running execution traces",
  );
  assert.match(
    source,
    /const open = showTraceTrigger && canExpand \? manualOpen : false;/,
    "RunExecutionTrace open state must strictly follow explicit manual toggle",
  );
  assert.match(
    source,
    /useEffect\(\(\) => \{\s*setManualOpen\(false\);\s*setShowRawLogs\(false\);\s*requestedLogsRef\.current = false;\s*\}, \[run\.id\]\);/,
    "RunExecutionTrace must reset expansion state when switching to another run",
  );
});

test("expanding a paged trace uses native RPC only for local matters and keeps remote reads scoped", async () => {
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const detail = { tools: [], thinking: [{ ordinal: 1, detail: "检查记录", startedAt: 1 }] };
  const calls = [];
  const remote = { async readRunTrace(...args) { calls.push(args); return detail; } };
  const run = { id: "r", channelId: "chat", traceCount: 1, tools: [], status: "completed", createdAt: 1, updatedAt: 2 };
  function mount(matterTaskId, pages) {
    let cursor;
    const slots = [];
    const rendered = [];
    const element = (_, props) => { rendered.push(props); };
    const stubs = {
      react: {
        memo: fn => fn, useContext: () => pages, useCallback: fn => fn, useMemo: fn => fn(),
        useRef(value) { return slots[cursor++] ??= { current: value }; },
        useState(value) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
          return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
        },
        useEffect(fn, deps) {
          const previous = slots[cursor];
          slots[cursor++] = deps;
          if (!previous || deps.some((d, i) => d !== previous[i])) fn();
        },
      },
      "react/jsx-runtime": { jsx: element, jsxs: element },
      "@tauri-apps/api/core": { async invoke(...args) { calls.push(args); return detail; } },
      "../../packages/agent/execution-trace.ts": execution,
      "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
    };
    const module = {};
    runInNewContext(code, { module, require: name => stubs[name] ?? {} });
    return () => {
      cursor = 0;
      rendered.length = 0;
      module.exports.RunExecutionTrace({ run, matterTaskId });
      return rendered;
    };
  }

  const trigger = props => props.className === "pp-trace-trigger";
  assert.equal(mount(undefined, null)().some(trigger), false);
  for (const [taskId, pages, expected] of [
    ["task", null, ["agent_workspace_rpc", { method: "run_trace", args: { runId: "r", taskId: "task" } }]],
    ["task", remote, ["r", { taskId: "task" }]],
    [undefined, remote, ["r", { channelId: "chat" }]],
  ]) {
    const render = mount(taskId, pages);
    const toggle = render().find(trigger);
    assert.equal(toggle["aria-expanded"], false);
    assert.equal(calls.length, 0);
    toggle.onClick();
    render();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(structuredClone(calls.splice(0)), [expected]);
    assert.ok(render().some(props => props.step?.detail === "检查记录"));
  }
});

test("RunExecutionTrace surfaces inline media generation beats while collapsed and hides duplicates when expanded", () => {
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const run = {
    id: "run-media-inline",
    channelId: "chat",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 180_000,
    tools: [
      {
        id: "vid-1",
        name: "mcp__keyline__keyline_generate_video",
        input: JSON.stringify({
          ServerName: "keyline",
          ToolName: "keyline_generate_video",
          Arguments: {
            prompt: "雨窗暖光木桌玻璃棱镜折射彩虹",
            model: "seedance-2.6",
            aspectRatio: "16:9",
            resolution: "720p",
            durationSec: 5,
          },
        }),
        output: JSON.stringify({
          model: "seedance-2.6",
          aspectRatio: "16:9",
          resolution: "720p",
          durationSec: 5,
          usage: { costCny: 7.623 },
          artifact: {
            id: "art-vid-1",
            name: "seedance-2-6-vid.mp4",
            mimeType: "video/mp4",
            size: 4_887_305,
          },
        }),
        status: "completed",
        startedAt: 1_000,
        finishedAt: 180_000,
      },
    ],
    artifacts: [],
  };

  let cursor;
  const slots = [];
  const rendered = [];
  const element = (type, props) => { rendered.push({ type, props }); };
  const stubs = {
    react: {
      memo: fn => fn, useContext: () => null, useCallback: fn => fn, useMemo: fn => fn(),
      useRef(value) { return slots[cursor++] ??= { current: value }; },
      useState(value) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
        return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
      },
      useEffect(fn, deps) {
        const previous = slots[cursor];
        slots[cursor++] = deps;
        if (!previous || deps.some((d, i) => d !== previous[i])) fn();
      },
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@tauri-apps/api/core": { async invoke() { return null; } },
    "../../packages/agent/execution-trace.ts": execution,
    "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
  };
  const module = {};
  runInNewContext(code, { module, require: name => stubs[name] ?? {} });
  const render = () => {
    cursor = 0;
    rendered.length = 0;
    module.exports.RunExecutionTrace({ run });
    return [...rendered];
  };

  // Collapsed by default: inline media beat strip is shown, full trace rail is NOT open
  const collapsed = render();
  const beatList = collapsed.find(item => item.props?.className === "pp-media-beats");
  assert.ok(beatList, "Expected inline .pp-media-beats strip while trace is collapsed");
  assert.equal(collapsed.some(item => item.props?.className === "pp-trace-rail"), false);
  const inlineMediaItem = collapsed.find(item => item.props?.inline === true && item.props?.step?.kind === "media_gen");
  assert.ok(inlineMediaItem);
  assert.equal(inlineMediaItem.props.step.mediaMeta.modelBadge, "Keyline · Seedance 2.6");
  assert.equal(inlineMediaItem.props.step.title, "生成视频 · 雨窗暖光木桌玻璃棱镜折射彩虹");

  // Expanding the main trace hides the collapsed inline beat strip to prevent duplicates
  const toggle = collapsed.find(item => item.props?.className === "pp-trace-trigger");
  assert.ok(toggle);
  toggle.props.onClick();
  const expanded = render();
  assert.equal(expanded.some(item => item.props?.className === "pp-media-beats"), false);
  assert.equal(expanded.some(item => item.props?.className === "pp-trace-rail"), true);
});

test("RunExecutionTrace renders paged mediaTools on first paint while collapsed and avoids duplication on expand", () => {
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const pagedRun = {
    id: "run-media-paged-1",
    channelId: "chat",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 9_000,
    traceCount: 2,
    tools: [],
    mediaTools: [
      {
        id: "vid-q-1",
        name: "mcp__keyline__keyline_generate_video",
        input: JSON.stringify({ prompt: "云端日落延时摄影", model: "seedance-2.6", aspectRatio: "16:9", durationSec: 5 }),
        output: JSON.stringify({ status: "queued", jobId: "job-q-1", model: "seedance-2.6", warning: "当前队列繁忙" }),
        outputDeferred: true,
        status: "completed",
        startedAt: 1_000,
        finishedAt: 3_000,
      },
    ],
    artifacts: [],
  };

  let cursor;
  const slots = [];
  const rendered = [];
  const element = (type, props) => { rendered.push({ type, props }); };
  const stubs = {
    react: {
      memo: fn => fn, useContext: () => null, useCallback: fn => fn, useMemo: fn => fn(),
      useRef(value) { return slots[cursor++] ??= { current: value }; },
      useState(value) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
        return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
      },
      useEffect(fn, deps) {
        const previous = slots[cursor];
        slots[cursor++] = deps;
        if (!previous || deps.some((d, i) => d !== previous[i])) fn();
      },
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@tauri-apps/api/core": { async invoke() { return { tools: pagedRun.mediaTools }; } },
    "../../packages/agent/execution-trace.ts": execution,
    "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
  };
  const module = {};
  runInNewContext(code, { module, require: name => stubs[name] ?? {} });
  const render = () => {
    cursor = 0;
    rendered.length = 0;
    module.exports.RunExecutionTrace({ run: pagedRun, matterTaskId: "task-1" });
    return [...rendered];
  };

  const firstPaint = render();
  assert.ok(firstPaint.some(item => item.props?.className === "pp-media-beats"), "Paged first paint must surface inline media beats");
  const beat = firstPaint.find(item => item.props?.inline === true && item.props?.step?.kind === "media_gen");
  assert.ok(beat);
  assert.equal(beat.props.step.mediaMeta.modelBadge, "Keyline · Seedance 2.6");
  assert.equal(beat.props.step.mediaMeta.jobStatus, "queued");
  assert.equal(beat.props.step.mediaMeta.warning, "当前队列繁忙");

  const toggle = firstPaint.find(item => item.props?.className === "pp-trace-trigger");
  assert.ok(toggle);
  assert.equal(toggle.props["aria-expanded"], false);
  toggle.props.onClick();
  const opened = render();
  assert.equal(opened.some(item => item.props?.className === "pp-media-beats"), false);
  assert.equal(opened.some(item => item.props?.className === "pp-trace-rail"), true);
});

test("MediaStepItem reuses in-flight deferred read when collapsed and re-expanded before resolution", async () => {
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  let resolveRpc;
  let invokeCount = 0;
  const pagedRun = {
    id: "run-media-reexpand",
    channelId: "chat",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 9_000,
    traceCount: 1,
    tools: [],
    mediaTools: [
      {
        id: "sp-reexpand-1",
        name: "mcp__keyline__keyline_generate_speech",
        input: JSON.stringify({ text: "简短摘要…", model: "seed-audio-1.5-tts" }),
        output: JSON.stringify({ model: "seed-audio-1.5-tts", durationSec: 12 }),
        outputDeferred: true,
        status: "completed",
        startedAt: 1_000,
        finishedAt: 3_000,
      },
    ],
    artifacts: [],
  };

  let rootCursor;
  const rootSlots = [];
  let itemCursor;
  const itemSlots = [];
  const itemCleanups = [];
  const rendered = [];
  const element = (type, props) => { rendered.push({ type, props }); };

  const makeReact = (getCursor, setCursor, slots, cleanups) => ({
    memo: fn => fn,
    useContext: () => null,
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef(value) {
      const c = getCursor();
      setCursor(c + 1);
      return slots[c] ??= { current: value };
    },
    useState(value) {
      const c = getCursor();
      setCursor(c + 1);
      if (!(c in slots)) slots[c] = typeof value === "function" ? value() : value;
      return [slots[c], next => { slots[c] = typeof next === "function" ? next(slots[c]) : next; }];
    },
    useEffect(fn, deps) {
      const c = getCursor();
      setCursor(c + 1);
      const previous = slots[c];
      slots[c] = deps;
      if (!previous || deps.some((d, i) => d !== previous[i])) {
        if (cleanups[c]) cleanups[c]();
        cleanups[c] = fn();
      }
    },
  });

  let activeSlots = rootSlots;
  let activeCleanups = [];
  let getCur = () => rootCursor;
  let setCur = v => { rootCursor = v; };
  const reactStub = {
    memo: fn => fn,
    useContext: () => null,
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: v => makeReact(getCur, setCur, activeSlots, activeCleanups).useRef(v),
    useState: v => makeReact(getCur, setCur, activeSlots, activeCleanups).useState(v),
    useEffect: (fn, deps) => makeReact(getCur, setCur, activeSlots, activeCleanups).useEffect(fn, deps),
  };

  const stubs = {
    react: reactStub,
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@tauri-apps/api/core": {
      invoke(cmd, args) {
        if (cmd === "agent_tool_output") {
          invokeCount += 1;
          return new Promise(resolve => { resolveRpc = resolve; });
        }
        return Promise.resolve(null);
      },
    },
    "../../packages/agent/execution-trace.ts": execution,
    "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
  };
  const module = {};
  runInNewContext(code, { module, require: name => stubs[name] ?? {} });

  rootCursor = 0;
  rendered.length = 0;
  module.exports.RunExecutionTrace({ run: pagedRun, matterTaskId: "task-1" });
  const beatEl = rendered.find(item => item.props?.inline === true && typeof item.type === "function");
  assert.ok(beatEl, "Expected MediaStepItem element");
  const MediaStepItemFn = beatEl.type;
  const inlineMediaProps = beatEl.props;

  const renderItem = (propsOverride = inlineMediaProps) => {
    activeSlots = itemSlots;
    activeCleanups = itemCleanups;
    getCur = () => itemCursor;
    setCur = v => { itemCursor = v; };
    itemCursor = 0;
    rendered.length = 0;
    MediaStepItemFn(propsOverride);
    return [...rendered];
  };

  // 0) Inline media beat (Option A) is strictly non-expandable (no button, no chevron, no deferred RPC)
  const inlineRendered = renderItem(inlineMediaProps);
  assert.equal(
    inlineRendered.some(e => e.props?.["aria-expanded"] !== undefined),
    false,
    "Inline media beat must stay a pure non-expandable 1-line strip",
  );
  assert.equal(
    inlineRendered.some(e => e.props?.className === "pp-trace-chev"),
    false,
    "Inline media beat must not render an expand chevron",
  );
  assert.equal(invokeCount, 0, "Inline media beat must not fire deferred tool output RPC");

  // Failed inline media beat surfaces a quiet borderless error line directly underneath
  itemSlots.length = 0;
  itemCleanups.length = 0;
  const failedInline = renderItem({
    ...inlineMediaProps,
    step: { ...inlineMediaProps.step, status: "failed", error: "当前未启用模型" },
  });
  assert.ok(
    failedInline.some(e => e.props?.className === "pp-media-inline-error" && e.props?.children === "当前未启用模型"),
    "Failed inline media beat must surface concise plain-text error",
  );

  // Inside top execution trace rail (inline: false), media step expands borderless details and reuses in-flight RPC
  itemSlots.length = 0;
  itemCleanups.length = 0;
  const railMediaProps = { ...inlineMediaProps, inline: false };

  // 1) Expand -> starts deferred RPC
  const initial = renderItem(railMediaProps);
  const rowBtn1 = initial.find(e => e.props?.["aria-expanded"] === false && typeof e.props?.onClick === "function");
  assert.ok(rowBtn1, "Expected collapsible media row button inside execution trace rail");
  rowBtn1.props.onClick();
  const expanded1 = renderItem(railMediaProps);
  assert.equal(invokeCount, 1);
  assert.equal(expanded1.find(e => e.props?.loadingDeferred !== undefined)?.props.loadingDeferred, true);

  // 2) Collapse BEFORE RPC resolves -> cleans up first effect
  expanded1.find(e => typeof e.props?.onClick === "function" && e.props?.["aria-expanded"] === true).props.onClick();
  renderItem(railMediaProps);

  // 3) Re-expand BEFORE RPC resolves -> reuses in-flight promise instead of deadlocking
  const collapsedAgain = renderItem(railMediaProps);
  collapsedAgain.find(e => typeof e.props?.onClick === "function" && e.props?.["aria-expanded"] === false).props.onClick();
  renderItem(railMediaProps);
  assert.equal(invokeCount, 1, "Re-expanding before resolution should reuse the in-flight RPC");

  // 4) Resolve RPC -> details hydrate cleanly with full prompt, no stuck loading state, zero redundant cards/chips
  resolveRpc({
    input: JSON.stringify({ text: "完整未截断的播客朗读全文", model: "seed-audio-1.5-tts" }),
    output: JSON.stringify({ model: "seed-audio-1.5-tts", durationSec: 12 }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const hydrated = renderItem(railMediaProps);
  const detailsEl = hydrated.find(e => e.props?.loadingDeferred !== undefined);
  assert.ok(detailsEl);
  assert.equal(detailsEl.props.loadingDeferred, false);
  assert.equal(detailsEl.props.isPreviewPrompt, false);
  assert.equal(detailsEl.props.meta.promptText, "完整未截断的播客朗读全文");
  assert.doesNotMatch(source, /pp-media-meta-chips|pp-media-artifact-btn/, "Option A must remove redundant chip bar and duplicate artifact button");
});

test("RunExecutionTrace filters full-run deferred trace by segmentWindow on expand and marks preview copy state while deferred", async () => {
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const fullRunDetail = {
    tools: [
      {
        id: "img-before-steer",
        name: "mcp__keyline__keyline_generate_image",
        input: JSON.stringify({ prompt: "插话前草图", model: "seedream-5.5" }),
        output: JSON.stringify({ model: "seedream-5.5", artifact: { id: "art-1", name: "draft.png", mimeType: "image/png", size: 100 } }),
        status: "completed",
        startedAt: 2_000,
        finishedAt: 3_000,
      },
      {
        id: "img-after-steer",
        name: "mcp__keyline__keyline_generate_image",
        input: JSON.stringify({ prompt: "插话后终稿", model: "seedream-5.5" }),
        output: JSON.stringify({ model: "seedream-5.5", artifact: { id: "art-2", name: "final.png", mimeType: "image/png", size: 100 } }),
        status: "completed",
        startedAt: 7_000,
        finishedAt: 8_000,
      },
    ],
    thinking: [
      { id: 1, order: 1, detail: "前段思考", startedAt: 1_500, finishedAt: 2_000 },
      { id: 2, order: 2, detail: "后段思考", startedAt: 6_000, finishedAt: 6_500 },
    ],
  };
  const tailRun = {
    id: "run-seg-filter-1",
    channelId: "chat",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 10_000,
    traceCount: 2,
    tools: [],
    mediaTools: [fullRunDetail.tools[1]],
    segmentWindow: { afterAt: 5_000, isTail: true },
    artifacts: [],
  };

  let cursor;
  const slots = [];
  const rendered = [];
  const element = (type, props) => { rendered.push({ type, props }); };
  const stubs = {
    react: {
      memo: fn => fn, useContext: () => null, useCallback: fn => fn, useMemo: fn => fn(),
      useRef(value) { return slots[cursor++] ??= { current: value }; },
      useState(value) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
        return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
      },
      useEffect(fn, deps) {
        const previous = slots[cursor];
        slots[cursor++] = deps;
        if (!previous || deps.some((d, i) => d !== previous[i])) fn();
      },
    },
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "@tauri-apps/api/core": { async invoke() { return fullRunDetail; } },
    "../../packages/agent/execution-trace.ts": execution,
    "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
  };
  const module = {};
  runInNewContext(code, { module, require: name => stubs[name] ?? {} });
  const render = () => {
    cursor = 0;
    rendered.length = 0;
    module.exports.RunExecutionTrace({ run: tailRun, matterTaskId: "task-seg" });
    return [...rendered];
  };

  const collapsed = render();
  const toggle = collapsed.find(item => item.props?.className === "pp-trace-trigger");
  assert.ok(toggle);
  toggle.props.onClick();
  render();
  await new Promise(resolve => setImmediate(resolve));
  const expanded = render();
  const stepIds = expanded
    .filter(item => item.props?.step?.id)
    .map(item => item.props.step.id);
  assert.ok(stepIds.includes("tool-img-after-steer"), "Tail segment must include post-steer tool");
  assert.equal(stepIds.includes("tool-img-before-steer"), false, "Tail segment must NOT leak pre-steer tool after expand");
  assert.equal(
    expanded.some(item => item.props?.step?.detail === "前段思考"),
    false,
    "Tail segment must NOT leak pre-steer thinking after expand",
  );
  assert.match(source, /isPreviewPrompt && loadingDeferred/);
  assert.match(source, /复制摘要/);
});

test("RunExecutionTrace suppresses inaccessible raw-log button on non-tail prior segments and runs without onLoadLogs", async () => {
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const fullRunDetail = {
    cliLogCount: 14,
    tools: [
      {
        id: "img-before-steer",
        name: "mcp__keyline__keyline_generate_image",
        input: JSON.stringify({ prompt: "插话前草图", model: "seedream-5.5" }),
        output: JSON.stringify({ model: "seedream-5.5", artifact: { id: "art-1", name: "draft.png", mimeType: "image/png", size: 100 } }),
        status: "completed",
        startedAt: 2_000,
        finishedAt: 3_000,
      },
      {
        id: "img-after-steer",
        name: "mcp__keyline__keyline_generate_image",
        input: JSON.stringify({ prompt: "插话后终稿", model: "seedream-5.5" }),
        output: JSON.stringify({ model: "seedream-5.5", artifact: { id: "art-2", name: "final.png", mimeType: "image/png", size: 100 } }),
        status: "completed",
        startedAt: 7_000,
        finishedAt: 8_000,
      },
    ],
    thinking: [],
  };

  function mount(props) {
    let cursor;
    const slots = [];
    const rendered = [];
    const element = (type, elProps) => { rendered.push({ type, props: elProps }); };
    const stubs = {
      react: {
        memo: fn => fn, useContext: () => null, useCallback: fn => fn, useMemo: fn => fn(),
        useRef(value) { return slots[cursor++] ??= { current: value }; },
        useState(value) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
          return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
        },
        useEffect(fn, deps) {
          const previous = slots[cursor];
          slots[cursor++] = deps;
          if (!previous || deps.some((d, i) => d !== previous[i])) fn();
        },
      },
      "react/jsx-runtime": { jsx: element, jsxs: element },
      "@tauri-apps/api/core": { async invoke() { return fullRunDetail; } },
      "../../packages/agent/execution-trace.ts": execution,
      "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
    };
    const module = {};
    runInNewContext(code, { module, require: name => stubs[name] ?? {} });
    return () => {
      cursor = 0;
      rendered.length = 0;
      module.exports.RunExecutionTrace(props);
      return [...rendered];
    };
  }

  // 1) Non-tail prior segment (isTail: false) without onLoadLogs: expanding loads fullRunDetail (cliLogCount: 14),
  //    keeps only pre-steer step, and MUST NOT render .pp-trace-diag raw-log button.
  const priorRun = {
    id: "run-prior-nologs",
    channelId: "chat",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 10_000,
    traceCount: 1,
    cliLogCount: 0,
    tools: [],
    mediaTools: [fullRunDetail.tools[0]],
    segmentWindow: { untilAt: 5_000, isTail: false },
    artifacts: [],
  };
  const renderPrior = mount({ run: priorRun, matterTaskId: "task-prior" });
  const priorToggle = renderPrior().find(item => item.props?.className === "pp-trace-trigger");
  assert.ok(priorToggle);
  priorToggle.props.onClick();
  renderPrior();
  await new Promise(resolve => setImmediate(resolve));
  const priorExpanded = renderPrior();
  const priorStepIds = priorExpanded.filter(item => item.props?.step?.id).map(item => item.props.step.id);
  assert.deepEqual(priorStepIds, ["tool-img-before-steer"]);
  assert.equal(
    priorExpanded.some(item => item.props?.className === "pp-trace-diag"),
    false,
    "Non-tail prior segment must not render stuck raw-log button",
  );

  // 2) Full run with cliLogCount > 0: hides raw-log button when neither onLoadLogs nor cliLogs is provided,
  //    and shows it when onLoadLogs IS provided.
  const baseRun = {
    id: "run-full-logs",
    channelId: "chat",
    status: "completed",
    createdAt: 1_000,
    updatedAt: 5_000,
    cliLogCount: 14,
    tools: [fullRunDetail.tools[0]],
    artifacts: [],
  };
  const renderNoLoader = mount({ run: baseRun });
  renderNoLoader().find(item => item.props?.className === "pp-trace-trigger").props.onClick();
  assert.equal(
    renderNoLoader().some(item => item.props?.className === "pp-trace-diag"),
    false,
    "Full run without onLoadLogs or cliLogs must not render inaccessible raw-log button",
  );

  const renderWithLoader = mount({ run: baseRun, onLoadLogs: () => {} });
  renderWithLoader().find(item => item.props?.className === "pp-trace-trigger").props.onClick();
  assert.equal(
    renderWithLoader().some(item => item.props?.className === "pp-trace-diag"),
    true,
    "Full run with onLoadLogs must still render raw-log button",
  );
});

test("running paged traces with zero visible steps do not offer empty drawers, and MobileExecutionTrace refreshes when running count grows", async () => {
  const { code: desktopCode } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const emptyRunningRun = {
    id: "run-bare-mr",
    channelId: "chat",
    status: "running",
    createdAt: 1_000,
    updatedAt: 2_000,
    traceCount: 0,
    tools: [],
    artifacts: [],
  };
  let dCursor;
  const dSlots = [];
  const dRendered = [];
  const dElement = (type, props) => { dRendered.push({ type, props }); };
  const dStubs = {
    react: {
      memo: fn => fn, useContext: () => null, useCallback: fn => fn, useMemo: fn => fn(),
      useRef(value) { return dSlots[dCursor++] ??= { current: value }; },
      useState(value) {
        const i = dCursor++;
        if (!(i in dSlots)) dSlots[i] = typeof value === "function" ? value() : value;
        return [dSlots[i], next => { dSlots[i] = typeof next === "function" ? next(dSlots[i]) : next; }];
      },
      useEffect(fn, deps) {
        const previous = dSlots[dCursor];
        dSlots[dCursor++] = deps;
        if (!previous || deps.some((d, i) => d !== previous[i])) fn();
      },
    },
    "react/jsx-runtime": { jsx: dElement, jsxs: dElement },
    "@tauri-apps/api/core": { async invoke() { return { tools: [] }; } },
    "../../packages/agent/execution-trace.ts": execution,
    "../shared/i18n": { useI18n: () => ({ tr: text => text }) },
  };
  const dMod = {};
  runInNewContext(desktopCode, {
    module: dMod,
    require: name => dStubs[name] ?? {},
    window: { setInterval: () => 1, clearInterval: () => {} },
    document: { hidden: false },
  });
  dCursor = 0;
  dMod.exports.RunExecutionTrace({ run: emptyRunningRun, matterTaskId: "task-bare" });
  const triggerEl = dRendered.find(item => item.props?.className === "pp-trace-trigger");
  assert.equal(
    Boolean(triggerEl && triggerEl.props?.onClick),
    false,
    "Desktop running run with traceCount=0 must not render an expandable empty trigger button",
  );
  assert.equal(
    dRendered.some(item => item.props?.className === "pp-trace-rail"),
    false,
    "Desktop running run with traceCount=0 must not render an empty trace rail",
  );

  // MobileExecutionTrace: count=0 returns null; already-open running run refreshes when count increases
  const mobileSource = readFileSync(new URL("../web/mobile/MobileExecutionTrace.tsx", import.meta.url), "utf8");
  const { code: mobileCode } = transformSync(mobileSource, { loader: "tsx", jsx: "automatic", format: "cjs" });
  let rpcCalls = 0;
  const rpcPayloads = [
    { tools: [{ id: "t1", name: "read_file", label: "读取 a.ts", status: "completed", startedAt: 1_000, finishedAt: 1_500 }] },
    {
      tools: [
        { id: "t1", name: "read_file", label: "读取 a.ts", status: "completed", startedAt: 1_000, finishedAt: 1_500 },
        { id: "t2", name: "shell", label: "运行测试", status: "running", startedAt: 2_000 },
      ],
    },
  ];
  let mCursor;
  const mSlots = [];
  const mRendered = [];
  const mElement = (type, props) => { mRendered.push({ type, props }); return { type, props }; };
  const mStubs = {
    react: {
      useId: () => "m-trace-1",
      useCallback: fn => fn,
      useMemo: fn => fn(),
      useRef(value) { return mSlots[mCursor++] ??= { current: value }; },
      useState(value) {
        const i = mCursor++;
        if (!(i in mSlots)) mSlots[i] = typeof value === "function" ? value() : value;
        return [mSlots[i], next => { mSlots[i] = typeof next === "function" ? next(mSlots[i]) : next; }];
      },
      useEffect(fn, deps) {
        const previous = mSlots[mCursor];
        mSlots[mCursor++] = deps;
        if (!previous || deps.some((d, i) => d !== previous[i])) fn();
      },
    },
    "react/jsx-runtime": { jsx: mElement, jsxs: mElement, Fragment: "Fragment" },
    "../../../packages/agent/execution-trace.ts": execution,
    "../../shared/code-highlight.tsx": { renderHighlightedCode: text => text },
    "../../shared/i18n.ts": { useI18n: () => ({ tr: (zh, _en, vars) => vars ? zh.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : zh }) },
    "./MobilePrimitives.tsx": { MobileBottomSheet: ({ open, children }) => (open ? children : null) },
    "../cloud-bridge.ts": {
      cloudBridge: {
        async invokeCloudWorkspaceRpc() {
          const payload = rpcPayloads[Math.min(rpcCalls, rpcPayloads.length - 1)];
          rpcCalls += 1;
          return payload;
        },
      },
    },
  };
  const mMod = {};
  runInNewContext(mobileCode, { module: mMod, require: name => mStubs[name] ?? {} });
  const renderMobile = (count) => {
    mCursor = 0;
    mRendered.length = 0;
    const ret = mMod.exports.MobileExecutionTrace({
      runId: "run-mobile-live",
      scope: { taskId: "task-mobile-live" },
      status: "running",
      count,
      createdAt: 1_000,
    });
    return { ret, rendered: [...mRendered] };
  };

  // 1) count=0 (bare model_request) renders null, no bogus "查看执行过程 (1)"
  assert.equal(renderMobile(0).ret, null);

  // 2) count=1 -> expand -> fetches 1 step
  const withOne = renderMobile(1);
  const toggleBtn = withOne.rendered.find(item => item.props?.className === "m-trace-toggle");
  assert.ok(toggleBtn);
  toggleBtn.props.onClick();
  renderMobile(1);
  await new Promise(resolve => setImmediate(resolve));
  const openOne = renderMobile(1);
  assert.equal(rpcCalls, 1);
  assert.deepEqual(
    openOne.rendered.filter(item => item.props?.step?.id).map(item => item.props.step.id),
    ["tool-t1"],
  );

  // 3) Same running run grows count 1 -> 2 while open -> auto-refreshes run_trace and renders tool-t2
  renderMobile(2);
  await new Promise(resolve => setImmediate(resolve));
  const openTwo = renderMobile(2);
  assert.equal(rpcCalls, 2, "MobileExecutionTrace must refresh open running trace when count increases");
  assert.deepEqual(
    openTwo.rendered.filter(item => item.props?.step?.id).map(item => item.props.step.id),
    ["tool-t1", "tool-t2"],
  );

  // 4) Collapsed mobile inline media beats pass inline=true (non-expandable 1-line strip)
  mCursor = 0;
  mSlots.length = 0;
  mRendered.length = 0;
  mMod.exports.MobileExecutionTrace({
    runId: "run-mobile-media-inline",
    scope: { taskId: "task-mobile-media" },
    status: "completed",
    runtimeKind: "cli_process",
    runtimeProviderId: "rt:agy",
    tools: [
      {
        id: "m-vid-1",
        name: "mcp__keyline__keyline_generate_video",
        input: JSON.stringify({ prompt: "海岸日落", model: "seedance-2.6", aspectRatio: "16:9", resolution: "720p", durationSec: 5 }),
        error: "视频模型未启用",
        status: "failed",
        startedAt: 1_000,
        finishedAt: 3_000,
      },
      {
        id: "m-agy-img",
        name: "image-generator",
        input: JSON.stringify({ TypeName: "image-generator", Role: "Icon Draft", Prompt: "Minimal geometric icon" }),
        status: "completed",
        startedAt: 3_500,
        finishedAt: 5_000,
      },
    ],
  });
  const mobileInlineRows = mRendered.filter(item => item.props?.inline === true && item.props?.step?.kind === "media_gen");
  assert.equal(mobileInlineRows.length, 2, "Mobile collapsed media beats must pass inline=true");
  assert.equal(mobileInlineRows[1].props.step.mediaMeta.badgeProvider, "Antigravity");
  assert.equal(mobileInlineRows[1].props.step.mediaMeta.modelBadge, "Antigravity · Nano Banana");

  // 5) MediaModelIcon resolves actual model brand icons cleanly across Keyline and external native engines
  const iconSource = readFileSync(new URL("../shared/MediaModelIcon.tsx", import.meta.url), "utf8");
  const { code: iconCode } = transformSync(iconSource, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const iconMod = {};
  runInNewContext(iconCode, {
    module: iconMod,
    require: name => (name === "react" ? { useRef: v => ({ current: v }) } : name === "react/jsx-runtime" ? { jsx: mElement, jsxs: mElement } : {}),
  });
  const resolveKind = iconMod.exports.resolveMediaModelIconKind;
  assert.equal(resolveKind({ provider: "keyline", modelId: "seedream-5.5", modelLabel: "Seedream 5.5", badgeProvider: "Keyline" }), "seed");
  assert.equal(resolveKind({ provider: "keyline", modelId: "seedance-2.6", modelLabel: "Seedance 2.6", badgeProvider: "Keyline" }), "seed");
  assert.equal(resolveKind({ provider: "keyline", modelId: "seed-audio-1.5", modelLabel: "Seed-Audio 1.5", badgeProvider: "Keyline" }), "seed");
  assert.equal(resolveKind({ provider: "keyline", modelId: "doubao-tts-3.0", modelLabel: "豆包 TTS 3.0", badgeProvider: "Keyline" }), "doubao");
  assert.equal(resolveKind({ provider: "keyline", modelId: "kling-4.5", modelLabel: "Kling 4.5", badgeProvider: "Keyline" }), "kling");
  assert.equal(resolveKind({ provider: "keyline", modelId: "mureka-song", modelLabel: "Mureka", badgeProvider: "Keyline" }), "mureka");
  assert.equal(resolveKind({ provider: "native", modelLabel: "Nano Banana", badgeProvider: "Antigravity" }), "gemini");
  assert.equal(resolveKind({ provider: "native", modelLabel: "GPT Image", badgeProvider: "Codex" }), "openai");
  assert.equal(resolveKind({ provider: "native", badgeProvider: "Claude Code" }), "claude");
  assert.equal(resolveKind({ provider: "keyline", badgeProvider: "Keyline" }), "keyline");
  assert.equal(resolveKind({ provider: "native" }), "generic");
});

test("RunExecutionTrace surfaces traceDigest on collapsed runs and ThreadExecutionProgress renders live steps and commands", () => {
  const { code: traceCode } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const collected = [];
  const collectEl = (type, props) => {
    const node = { type, props };
    collected.push(node);
    return node;
  };
  let cursor = 0;
  const slots = [];
  const stubs = {
    react: {
      memo: (fn) => fn,
      useContext: () => undefined,
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useRef(v) { return slots[cursor++] ??= { current: v }; },
      useState(v) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof v === "function" ? v() : v;
        return [slots[i], (n) => { slots[i] = typeof n === "function" ? n(slots[i]) : n; }];
      },
      useEffect() {},
    },
    "react/jsx-runtime": { jsx: collectEl, jsxs: collectEl, Fragment: "fragment" },
    "@tauri-apps/api/core": { async invoke() { return null; } },
    "../../packages/agent/execution-trace.ts": execution,
    "../shared/i18n": {
      useI18n: () => ({
        tr: (zh, _en, vars) => (vars ? zh.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : zh),
      }),
    },
  };
  const mod = {};
  runInNewContext(traceCode, { module: mod, require: (name) => stubs[name] ?? {} });

  // 1) Collapsed completed paged run displays traceDigest instead of generic "查看执行过程"
  cursor = 0;
  slots.length = 0;
  collected.length = 0;
  mod.exports.RunExecutionTrace({
    run: {
      id: "r-digest-done",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 5_000,
      traceCount: 3,
      tools: [],
      artifacts: [],
      traceDigest: {
        commandCount: 2,
        fileChangeCount: 1,
        fileReadCount: 0,
        webSearchCount: 0,
        otherToolCount: 0,
        highlights: ["归档并校验 Build 10"],
      },
    },
    matterTaskId: "m-1",
    onOpenLink: () => {},
  });
  const summarySpan = collected.find((n) => n.props?.className === "pp-trace-summary");
  assert.equal(summarySpan?.props?.children, "归档并校验 Build 10 · 2 条命令 / 改 1 文件");

  // 2) Running deferred trace displays traceDigest.activeLabel immediately
  cursor = 0;
  slots.length = 0;
  collected.length = 0;
  mod.exports.RunExecutionTrace({
    run: {
      id: "r-digest-live",
      status: "running",
      createdAt: 1_000,
      updatedAt: 2_000,
      traceCount: 1,
      tools: [],
      artifacts: [],
      traceDigest: {
        commandCount: 1,
        fileChangeCount: 0,
        fileReadCount: 0,
        webSearchCount: 0,
        otherToolCount: 0,
        highlights: ["上传 TestFlight 归档"],
        activeLabel: "上传 TestFlight 归档",
      },
    },
    matterTaskId: "m-1",
    onOpenLink: () => {},
  });
  const liveSummary = collected.find((n) => n.props?.className === "pp-trace-summary");
  assert.match(String(liveSummary?.props?.children ?? ""), /上传 TestFlight 归档/);

  // 3) ThreadExecutionProgress renders remaining steps, auto-folds >6 earlier steps, and displays live commands
  const progressSrc = readFileSync(new URL("./ThreadExecutionProgress.tsx", import.meta.url), "utf8");
  const { code: progressCode } = transformSync(progressSrc, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const pCollected = [];
  const pEl = (type, props) => {
    const node = { type, props };
    pCollected.push(node);
    if (typeof type === "function") type(props);
    return node;
  };
  let pCursor = 0;
  const pSlots = [];
  const pStubs = {
    react: {
      memo: (fn) => fn,
      useMemo: (fn) => fn(),
      useState(v) {
        const i = pCursor++;
        if (!(i in pSlots)) pSlots[i] = typeof v === "function" ? v() : v;
        return [pSlots[i], (n) => { pSlots[i] = typeof n === "function" ? n(pSlots[i]) : n; }];
      },
      useEffect() {},
    },
    "react/jsx-runtime": { jsx: pEl, jsxs: pEl, Fragment: "fragment" },
    "../../packages/agent/execution-trace.ts": execution,
    "./RuntimeEngineIcon": { RuntimeEngineIcon: () => null },
    "../shared/i18n": {
      getIntlLocale: () => "zh-CN",
      useI18n: () => ({
        tr: (zh, _en, vars) => (vars ? zh.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : zh),
      }),
    },
  };
  const pMod = {};
  runInNewContext(progressCode, { module: pMod, require: (name) => pStubs[name] ?? {} });
  pMod.exports.ThreadExecutionProgress({
    live: true,
    plan: {
      revision: 4,
      updatedAt: 10_000,
      steps: [
        { id: "s1", title: "步骤 1", status: "completed", startedAt: 1_000, finishedAt: 2_000 },
        { id: "s2", title: "步骤 2", status: "completed", startedAt: 2_000, finishedAt: 3_000 },
        { id: "s3", title: "步骤 3", status: "completed", startedAt: 3_000, finishedAt: 4_000 },
        { id: "s4", title: "步骤 4", status: "completed", startedAt: 4_000, finishedAt: 5_000 },
        { id: "s5", title: "上传 TestFlight 归档", status: "in_progress", startedAt: 5_000 },
        { id: "s6", title: "等待构建处理", status: "pending" },
        { id: "s7", title: "回传安装链接", status: "pending" },
      ],
    },
    activeSubagents: [
      {
        jobId: "sub_live_9",
        engine: "codex",
        providerId: "rt:codex",
        providerName: "Codex",
        providerPreset: "codex",
        title: "跨引擎深度复核",
        readOnly: true,
        status: "running",
        agentId: "a1",
        channelId: "c1",
        runId: "r1",
        startedAt: Date.now() - 25_000,
        timeoutSec: 600,
        stepCount: 8,
        activeLabel: "核查 subagent-runner.ts",
        detachedFromSync: true,
        wakeOnComplete: true,
      },
    ],
    activeCommands: [
      {
        jobId: "acmd_1",
        label: "上传 Build 10 IPA",
        command: "set -euo pipefail\nxcrun altool --upload-app -f Build10.ipa",
        cwd: "/tmp",
        agentId: "a1",
        channelId: "c1",
        startedAt: Date.now() - 12_000,
        timeoutSec: 600,
        logPath: "/tmp/acmd_1.log",
        outputBytes: 120,
        wakeOnComplete: true,
      },
    ],
  });

  const headTitle = pCollected.find((n) => n.props?.className === "pp-exec-plan-title");
  assert.equal(headTitle?.props?.children, "执行进度 · 4/7 已完成");
  const remSpan = pCollected.find((n) => n.props?.className === "pp-exec-plan-rem");
  assert.equal(remSpan, undefined, "live header omits redundant remaining-step text");
  const moreBtn = pCollected.find((n) => n.props?.className === "pp-exec-plan-more");
  assert.equal(moreBtn?.props?.children, "展开已完成的前 3 步 ›");
  const cmdLabels = pCollected.filter((n) => n.props?.className === "pp-exec-live-label").map((n) => n.props?.children);
  assert.ok(cmdLabels.includes("上传 Build 10 IPA"));
  assert.ok(cmdLabels.includes("跨引擎深度复核"));
  const subItem = pCollected.find((n) => n.props?.className === "pp-exec-live-item" && n.props?.["data-kind"] === "subagent");
  assert.ok(subItem, "ThreadExecutionProgress must render activeSubagents line");
  const liveMetas = pCollected.filter((n) => n.props?.className === "pp-exec-live-meta").map((n) => String(n.props?.children ?? ""));
  assert.ok(liveMetas.every((text) => !/\d+\s*步/.test(text)), `subagent live line should not show internal step count: ${liveMetas.join(", ")}`);
  const cmdToggle = pCollected.find((n) => n.props?.className === "pp-exec-live-toggle");
  assert.equal(cmdToggle?.props?.children, "完整命令");
});

test("RunExecutionTrace renders dispatched async subagents in Matters as static receipts without duplicate live steps or timers", () => {
  const asyncTool = {
    id: "tc-sub-async-1",
    name: "mcp__keyline__run_engine_subagent",
    input: JSON.stringify({ engine: "codex", title: "复核双模子代理", async: true, readOnly: true }),
    output: JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      providerPreset: "codex",
      title: "复核双模子代理",
      readOnly: true,
      status: "running",
      startedAt: Date.now() - 400_000,
      durationMs: 0,
      activeLabel: "rg -n engine.ts",
      steps: [
        { id: "s1", kind: "tool", name: "shell", label: "rg -n engine.ts", status: "running", startedAt: Date.now() - 30_000 },
      ],
      jobId: "sub_receipt_1",
      asyncMode: "async",
    }),
    status: "completed",
    startedAt: Date.now() - 400_000,
    finishedAt: Date.now() - 399_000,
  };

  // classifyToolExecution must NOT revert a completed dispatch call back to running.
  const classified = execution.classifyToolExecution(asyncTool, 1);
  assert.equal(classified.status, "completed");
  assert.equal(classified.subtitle, undefined);

  // Source guards for SubagentStepItem dispatch receipt in Matters.
  assert.match(source, /const dispatchedToTimeline = Boolean\(inMatterTimeline && isAsyncMode\);/);
  assert.match(source, /data-dispatched="true"/);
  assert.match(source, /inMatterTimeline=\{Boolean\(matterTaskId\)\}/);
});

test("ThreadExecutionProgress renders Live Plan Card with title, count pill, nested live target, proposal link, and completed collapse without horizontal progress bar", () => {
  const progressSrc = readFileSync(new URL("./ThreadExecutionProgress.tsx", import.meta.url), "utf8");
  const { code: progressCode } = transformSync(progressSrc, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const renderProgress = (props) => {
    const collected = [];
    const el = (type, p) => {
      const node = { type, props: p };
      collected.push(node);
      if (typeof type === "function") type(p);
      return node;
    };
    let cursor = 0;
    const slots = [];
    const stubs = {
      react: {
        memo: (fn) => fn,
        useMemo: (fn) => fn(),
        useState(v) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof v === "function" ? v() : v;
          return [slots[i], (n) => { slots[i] = typeof n === "function" ? n(slots[i]) : n; }];
        },
        useEffect() {},
      },
      "react/jsx-runtime": { jsx: el, jsxs: el, Fragment: "fragment" },
      "../../packages/agent/execution-trace.ts": execution,
      "./RuntimeEngineIcon": { RuntimeEngineIcon: () => null },
      "../shared/i18n": {
        getIntlLocale: () => "zh-CN",
        useI18n: () => ({
          tr: (zh, _en, vars) => (vars ? zh.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : zh),
        }),
      },
    };
    const mod = {};
    runInNewContext(progressCode, { module: mod, require: (name) => stubs[name] ?? {} });
    mod.exports.ThreadExecutionProgress(props);
    return { collected, exports: mod.exports };
  };

  const livePlan = {
    revision: 3,
    title: "FDE 服务端正式发布",
    updatedAt: 20_000,
    steps: [
      { id: "s1", title: "发布 glow 生产环境", status: "completed", note: "4/4 Pod 就绪", startedAt: 1_000, finishedAt: 4_000 },
      { id: "s2", title: "发布 agents 生产环境", status: "in_progress", startedAt: 4_000 },
      { id: "s3", title: "发布 center 生产环境", status: "pending" },
    ],
  };

  const liveRes = renderProgress({
    live: true,
    plan: livePlan,
    activeCommands: [{
      jobId: "cmd-agents",
      label: "部署 agents",
      command: "uxa deploy agents --prod",
      cwd: "/tmp",
      agentId: "a1",
      channelId: "ch-1",
      startedAt: Date.now() - 8_000,
      timeoutSec: 600,
      logPath: "/tmp/cmd.log",
      outputBytes: 64,
      wakeOnComplete: true,
    }],
  });

  const liveRail = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-rail");
  assert.equal(liveRail?.props?.["data-collapsed"], undefined);
  assert.equal(liveRail?.props?.["data-tone"], "live");
  const liveHead = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-head");
  assert.equal(liveHead?.type, "button", "entire plan card header row must be clickable to toggle expand/collapse");
  assert.equal(liveHead?.props?.["aria-expanded"], true);
  const liveStatusIdx = liveRes.collected.findIndex((n) => n.props?.className === "pp-exec-plan-status-icon");
  const liveKindIdx = liveRes.collected.findIndex((n) => n.props?.className === "pp-exec-plan-kind-icon");
  assert.ok(liveStatusIdx >= 0 && liveKindIdx >= 0, "plan card header renders status icon and checklist kind icon");
  assert.ok(liveStatusIdx < liveKindIdx, "status icon must lead before checklist icon in plan card header");
  assert.equal(
    liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-step-time"),
    undefined,
    "plan steps must not render HH:MM wall-clock timestamps that conflict with timeline clock stamps",
  );
  const titleNode = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-title");
  assert.equal(titleNode?.props?.children, "FDE 服务端正式发布");
  const countNode = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-count");
  assert.equal(Array.from(countNode?.props?.children ?? []).join(""), "1/3");
  const barTrack = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-bar-track");
  assert.equal(barTrack, undefined, "Live Plan Card omits redundant horizontal progress bar");
  const barFill = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-bar-fill");
  assert.equal(barFill, undefined, "Live Plan Card omits redundant horizontal progress bar fill");
  const remNode = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-rem");
  assert.equal(remNode, undefined, "live titled header omits redundant remaining-step copy");
  const docLink = liveRes.collected.find((n) => n.props?.className === "pp-exec-plan-doc-link");
  assert.equal(docLink, undefined, "step progress rail must not render proposal doc cross-link");
  assert.equal(liveRes.exports.excludeLinkedPlanDocument, undefined, "inline docs must never be hidden by step progress rail");
  const nestedLive = liveRes.collected.find((n) => n.props?.className === "pp-exec-step-live-nest");
  assert.ok(nestedLive, "active background command should nest inside the active step");

  // Completed plan collapses cleanly into a single-row summary strip by default
  const doneRes = renderProgress({
    live: false,
    plan: {
      ...livePlan,
      steps: livePlan.steps.map((s) => ({ ...s, status: "completed", finishedAt: 9_000 })),
    },
  });
  const doneRail = doneRes.collected.find((n) => n.props?.className === "pp-exec-plan-rail");
  assert.equal(doneRail?.props?.["data-collapsed"], true);
  assert.equal(doneRail?.props?.["data-tone"], "done");
  const doneCollapse = doneRes.collected.find((n) => n.props?.className === "pp-exec-plan-collapse");
  assert.equal(doneCollapse?.props?.["data-open"], undefined, "completed plan collapse wrapper defaults closed");
  assert.equal(doneCollapse?.props?.["aria-hidden"], true, "completed plan collapse wrapper is aria-hidden when closed");

  // Blocked / incomplete plan stays expanded with warn tone
  const blockedRes = renderProgress({
    live: false,
    incomplete: true,
    plan: {
      ...livePlan,
      steps: [
        { id: "s1", title: "发布 glow", status: "completed" },
        { id: "s2", title: "发布 agents", status: "blocked", note: "健康检查超时" },
      ],
    },
  });
  const blockedRail = blockedRes.collected.find((n) => n.props?.className === "pp-exec-plan-rail");
  assert.equal(blockedRail?.props?.["data-collapsed"], undefined);
  assert.equal(blockedRail?.props?.["data-tone"], "warn");
  assert.ok(blockedRes.collected.find((n) => n.props?.className === "pp-exec-plan-list"));

  // All-completed plan while parent chain is still live stays expanded for user visibility,
  // but uses done tone (green checkmark) without live dot or duplicate liveActionLabel
  const allDoneWhileLiveRes = renderProgress({
    live: true,
    liveActionLabel: "思考中…",
    plan: {
      ...livePlan,
      title: "Wave 2A 已完成改动交付",
      steps: livePlan.steps.map((s) => ({ ...s, status: "completed", startedAt: 1_000, finishedAt: 9_000 })),
    },
  });
  const allDoneRail = allDoneWhileLiveRes.collected.find((n) => n.props?.className === "pp-exec-plan-rail");
  assert.equal(allDoneRail?.props?.["data-tone"], "done");
  assert.equal(allDoneRail?.props?.["data-collapsed"], undefined, "in-progress chain keeps plan expanded for user visibility");
  assert.equal(allDoneRail?.props?.["data-live"], undefined);
  const allDoneIcon = allDoneWhileLiveRes.collected.find((n) => n.props?.className === "pp-exec-plan-status-icon");
  assert.equal(allDoneIcon?.props?.children, "✓", "all-completed plan must render checkmark instead of live dot");
  const allDoneLiveAction = allDoneWhileLiveRes.collected.find((n) => n.props?.className === "pp-exec-plan-live-action");
  assert.equal(allDoneLiveAction, undefined, "all-completed plan must not append liveActionLabel");
  assert.ok(allDoneWhileLiveRes.collected.find((n) => n.props?.className === "pp-exec-plan-list"));

  // All-completed plan with active live commands still surfaces live targets cleanly underneath
  const allDoneWithCmdRes = renderProgress({
    live: true,
    liveActionLabel: "思考中…",
    plan: {
      ...livePlan,
      title: "Wave 2A 已完成改动交付",
      steps: livePlan.steps.map((s) => ({ ...s, status: "completed", startedAt: 1_000, finishedAt: 9_000 })),
    },
    activeCommands: [{
      jobId: "cmd-verify",
      label: "真机装包核验",
      command: "adb install -r app.apk",
      cwd: "/tmp",
      agentId: "a1",
      channelId: "ch-1",
      startedAt: Date.now() - 5_000,
      timeoutSec: 300,
      logPath: "/tmp/verify.log",
      outputBytes: 32,
      wakeOnComplete: true,
    }],
  });
  const allDoneWithCmdRail = allDoneWithCmdRes.collected.find((n) => n.props?.className === "pp-exec-plan-rail");
  assert.equal(allDoneWithCmdRail?.props?.["data-tone"], "done");
  assert.equal(allDoneWithCmdRail?.props?.["data-collapsed"], undefined);
  assert.equal(allDoneWithCmdRail?.props?.["data-live"], true);
  assert.ok(allDoneWithCmdRes.collected.find((n) => n.props?.className === "pp-exec-live-targets"));

  // AutonomousWorkGroupRow keeps the user-facing ExecutionPlan outside the collapsible timeline
  // (always rendered above the deliverable body on the tail row, never hidden when collapsed)
  const autoRowSrc = readFileSync(new URL("./AutonomousWorkGroupRow.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(
    autoRowSrc,
    /!collapsed && isHeadRow .*group\.executionPlan/,
    "executionPlan must not be hidden inside the expanded timeline head",
  );
  assert.match(
    autoRowSrc,
    /plan=\{group\.executionPlan\}/,
    "tail row must always pass group.executionPlan above the deliverable body",
  );
  assert.match(
    autoRowSrc,
    /liveActionLabel=\{isInProgress && collapsed \? activeLiveStepText : undefined\}/,
    "liveActionLabel must only render while collapsed so expanded timeline does not duplicate thinking state",
  );
  assert.match(
    autoRowSrc,
    /separated=\{!collapsed\}/,
    "plan rail beneath an expanded timeline must render subtle top separation",
  );
});

test("ThreadExecutionProgress nests plan.explanation under the active step body and omits it when all steps are done or duplicated", () => {
  const progressSrc = readFileSync(new URL("./ThreadExecutionProgress.tsx", import.meta.url), "utf8");
  const { code: progressCode } = transformSync(progressSrc, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const renderProgress = (props) => {
    const collected = [];
    const el = (type, p) => {
      const node = { type, props: p };
      collected.push(node);
      if (typeof type === "function") type(p);
      return node;
    };
    let cursor = 0;
    const slots = [];
    const stubs = {
      react: {
        memo: (fn) => fn,
        useMemo: (fn) => fn(),
        useState(v) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof v === "function" ? v() : v;
          return [slots[i], (n) => { slots[i] = typeof n === "function" ? n(slots[i]) : n; }];
        },
        useEffect() {},
      },
      "react/jsx-runtime": { jsx: el, jsxs: el, Fragment: "fragment" },
      "../../packages/agent/execution-trace.ts": execution,
      "./RuntimeEngineIcon": { RuntimeEngineIcon: () => null },
      "../shared/i18n": {
        getIntlLocale: () => "zh-CN",
        useI18n: () => ({
          tr: (zh, _en, vars) => (vars ? zh.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : zh),
        }),
      },
    };
    const mod = {};
    runInNewContext(progressCode, { module: mod, require: (name) => stubs[name] ?? {} });
    mod.exports.ThreadExecutionProgress(props);
    return collected;
  };

  // 1) Active in_progress step hosts explanation inside its step-body, not above the list
  const liveCollected = renderProgress({
    live: true,
    plan: {
      revision: 4,
      title: "侧栏按钮收敛改造",
      explanation: "多状态预览图核验通过，开始干净上下文独立复核",
      updatedAt: 20_000,
      steps: [
        { id: "s1", title: "完成布局改造", status: "completed", startedAt: 1_000, finishedAt: 4_000 },
        { id: "s2", title: "在干净上下文独立复核改动", status: "in_progress", startedAt: 4_000 },
        { id: "s3", title: "核对 dev 合入条件", status: "pending" },
      ],
    },
  });
  const planBody = liveCollected.find((n) => n.props?.className === "pp-exec-plan-body");
  const bodyChildren = Array.isArray(planBody?.props?.children) ? planBody.props.children : [planBody?.props?.children];
  assert.equal(
    bodyChildren.some((c) => c?.props?.className === "pp-exec-plan-explanation"),
    false,
    "explanation must not render as a top-level sibling above the step list",
  );
  const stepBodies = liveCollected.filter((n) => n.props?.className === "pp-exec-plan-step-body");
  assert.equal(stepBodies.length, 3);
  const hasExpl = (stepBody) => {
    const ch = Array.isArray(stepBody?.props?.children) ? stepBody.props.children : [stepBody?.props?.children];
    return ch.find((c) => c?.props?.className === "pp-exec-plan-explanation");
  };
  assert.equal(hasExpl(stepBodies[0]), undefined);
  assert.equal(hasExpl(stepBodies[1])?.props?.children, "多状态预览图核验通过，开始干净上下文独立复核");
  assert.equal(hasExpl(stepBodies[2]), undefined);

  // 2) Deduplicates when active step.note equals plan.explanation
  const dedupCollected = renderProgress({
    live: true,
    plan: {
      revision: 5,
      title: "去重校验",
      explanation: "健康检查超时",
      updatedAt: 21_000,
      steps: [
        { id: "s1", title: "发布 agents", status: "blocked", note: "健康检查超时" },
      ],
    },
  });
  assert.equal(
    dedupCollected.find((n) => n.props?.className === "pp-exec-plan-explanation"),
    undefined,
    "explanation matching active step.note must not render twice",
  );

  // 3) Blocked step hosts distinct explanation inside its step-body
  const blockedCollected = renderProgress({
    live: false,
    incomplete: true,
    plan: {
      revision: 6,
      title: "阻塞说明校验",
      explanation: "等待用户确认配置后再继续",
      updatedAt: 22_000,
      steps: [
        { id: "s1", title: "发布 glow", status: "completed" },
        { id: "s2", title: "发布 agents", status: "blocked", note: "缺少密钥" },
      ],
    },
  });
  const blockedStepBodies = blockedCollected.filter((n) => n.props?.className === "pp-exec-plan-step-body");
  assert.equal(hasExpl(blockedStepBodies[0]), undefined);
  assert.equal(hasExpl(blockedStepBodies[1])?.props?.children, "等待用户确认配置后再继续");

  // 4) All-completed plan omits explanation completely
  const doneCollected = renderProgress({
    live: false,
    plan: {
      revision: 7,
      title: "全部完成",
      explanation: "全部步骤已验证通过",
      updatedAt: 23_000,
      steps: [
        { id: "s1", title: "步骤 1", status: "completed" },
        { id: "s2", title: "步骤 2", status: "completed" },
      ],
    },
  });
  assert.equal(
    doneCollected.find((n) => n.props?.className === "pp-exec-plan-explanation"),
    undefined,
    "all-completed plan without an active step must not render explanation",
  );

  // 5) Finished run (live=false, incomplete=false) with stale in_progress step coerces to done and hides stale explanation
  const staleDoneCollected = renderProgress({
    live: false,
    incomplete: false,
    plan: {
      revision: 8,
      title: "已结束但残留 in_progress",
      explanation: "旧的进行中说明不应出现在已勾选步骤下",
      updatedAt: 24_000,
      steps: [
        { id: "s1", title: "步骤 1", status: "completed" },
        { id: "s2", title: "步骤 2", status: "in_progress" },
      ],
    },
  });
  assert.equal(
    staleDoneCollected.find((n) => n.props?.className === "pp-exec-plan-explanation"),
    undefined,
    "stale in_progress step rendered as done must not display old explanation",
  );
});
