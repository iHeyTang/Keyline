import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeScheduleOccurrences } from "./background-store.ts";
import { AgentStore } from "./store.ts";

test("computeScheduleOccurrences handles weekdays skipping Saturday and Sunday cleanly", () => {
  // 2026-12-11 is a Friday in Asia/Shanghai (+08:00)
  const fridayNineAm = Date.parse("2026-12-11T09:00:00+08:00");
  const fridayNineOhFive = Date.parse("2026-12-11T09:05:00+08:00");
  const mondayNineAm = Date.parse("2026-12-14T09:00:00+08:00");

  const result = computeScheduleOccurrences(
    { startsAt: fridayNineAm, cadence: "weekdays", timeZone: "Asia/Shanghai" },
    fridayNineOhFive,
  );
  assert.equal(result.dueAt, fridayNineAm);
  assert.equal(result.nextAt, mondayNineAm);

  // If startsAt itself lands on Saturday, nextAt advances to Monday 09:00
  const satNineAm = Date.parse("2026-12-12T09:00:00+08:00");
  const satResult = computeScheduleOccurrences(
    { startsAt: satNineAm, cadence: "weekdays", timeZone: "Asia/Shanghai" },
    fridayNineOhFive,
  );
  assert.equal(satResult.dueAt, undefined);
  assert.equal(satResult.nextAt, mondayNineAm);
});

test("computeScheduleOccurrences handles hourly cadence accurately", () => {
  const start = Date.parse("2026-12-10T10:30:00+08:00");
  const now = Date.parse("2026-12-10T12:45:00+08:00");
  const result = computeScheduleOccurrences(
    { startsAt: start, cadence: "hourly", timeZone: "Asia/Shanghai" },
    now,
  );
  assert.equal(result.dueAt, Date.parse("2026-12-10T12:30:00+08:00"));
  assert.equal(result.nextAt, Date.parse("2026-12-10T13:30:00+08:00"));
});

test("AgentStore supports runScheduleNow, updateSchedule, and scheduleHistory", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-schedule-test-"));
  try {
    const store = new AgentStore(dir);
    const future = Date.now() + 3_600_000;
    const sched = store.createSchedule({
      requestId: "req-1",
      title: "工作日早报",
      text: "汇总昨日代码提交与待办",
      startsAt: future,
      timeZone: "Asia/Shanghai",
      cadence: "weekdays",
    });
    assert.equal(sched.cadence, "weekdays");

    const updated = store.updateSchedule(sched.id, {
      title: "工作日早报 v2",
      text: "汇总昨日代码提交与飞书未读",
      startsAt: future + 1800_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
    });
    assert.equal(updated.title, "工作日早报 v2");
    assert.equal(updated.cadence, "daily");

    const spawned = store.runScheduleNow(sched.id);
    assert.equal(spawned.scheduleId, sched.id);
    assert.equal(spawned.title, "工作日早报 v2");
    assert.equal(spawned.taskKind, "matter");

    const history = store.scheduleHistory(sched.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].id, spawned.id);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
