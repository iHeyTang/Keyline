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
