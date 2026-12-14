import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("RunExecutionTrace stays collapsed by default for running sessions and resets when switching runs", () => {
  const source = readFileSync(new URL("./RunExecutionTrace.tsx", import.meta.url), "utf8");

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
