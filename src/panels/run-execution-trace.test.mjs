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
