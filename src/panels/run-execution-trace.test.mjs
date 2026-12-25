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
  const mediaProps = beatEl.props;

  const renderItem = () => {
    activeSlots = itemSlots;
    activeCleanups = itemCleanups;
    getCur = () => itemCursor;
    setCur = v => { itemCursor = v; };
    itemCursor = 0;
    rendered.length = 0;
    MediaStepItemFn(mediaProps);
    return [...rendered];
  };

  // 1) Expand -> starts deferred RPC
  const initial = renderItem();
  const rowBtn1 = initial.find(e => e.props?.["aria-expanded"] === false && typeof e.props?.onClick === "function");
  assert.ok(rowBtn1, "Expected collapsible media row button");
  rowBtn1.props.onClick();
  const expanded1 = renderItem();
  assert.equal(invokeCount, 1);
  assert.equal(expanded1.find(e => e.props?.loadingDeferred !== undefined)?.props.loadingDeferred, true);

  // 2) Collapse BEFORE RPC resolves -> cleans up first effect
  expanded1.find(e => typeof e.props?.onClick === "function" && e.props?.["aria-expanded"] === true).props.onClick();
  renderItem();

  // 3) Re-expand BEFORE RPC resolves -> reuses in-flight promise instead of deadlocking
  const collapsedAgain = renderItem();
  collapsedAgain.find(e => typeof e.props?.onClick === "function" && e.props?.["aria-expanded"] === false).props.onClick();
  renderItem();
  assert.equal(invokeCount, 1, "Re-expanding before resolution should reuse the in-flight RPC");

  // 4) Resolve RPC -> details hydrate cleanly with full prompt, no stuck loading state
  resolveRpc({
    input: JSON.stringify({ text: "完整未截断的播客朗读全文", model: "seed-audio-1.5-tts" }),
    output: JSON.stringify({ model: "seed-audio-1.5-tts", durationSec: 12 }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const hydrated = renderItem();
  const detailsEl = hydrated.find(e => e.props?.loadingDeferred !== undefined);
  assert.ok(detailsEl);
  assert.equal(detailsEl.props.loadingDeferred, false);
  assert.equal(detailsEl.props.isPreviewPrompt, false);
  assert.equal(detailsEl.props.meta.promptText, "完整未截断的播客朗读全文");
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
