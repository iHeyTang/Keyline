import test from "node:test";
import assert from "node:assert/strict";
import {
  computeStartsAtFromDraft,
  describeScheduleRule,
  formatNextRunLabel,
} from "./schedule-helpers.ts";

test("computeStartsAtFromDraft advances weekdays over weekend cleanly", () => {
  // Friday 2026-12-11 10:00 local -> weekdays 09:00 should jump to Monday 2026-12-14 09:00
  const fri = new Date(2026, 11, 11, 10, 0, 0, 0);
  const next = new Date(
    computeStartsAtFromDraft(
      { cadence: "weekdays", timeOfDay: "09:00", dateStr: "2026-12-11", weekday: 1 },
      fri,
    ),
  );
  assert.equal(next.getDay(), 1);
  assert.equal(next.getDate(), 14);
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 0);
});

test("computeStartsAtFromDraft picks exact weekly weekday and hourly minute", () => {
  const thu = new Date(2026, 11, 10, 14, 20, 0, 0);
  const friFive = new Date(
    computeStartsAtFromDraft(
      { cadence: "weekly", timeOfDay: "17:30", dateStr: "2026-12-10", weekday: 5 },
      thu,
    ),
  );
  assert.equal(friFive.getDay(), 5);
  assert.equal(friFive.getDate(), 11);
  assert.equal(friFive.getHours(), 17);
  assert.equal(friFive.getMinutes(), 30);

  const hourly = new Date(
    computeStartsAtFromDraft(
      { cadence: "hourly", timeOfDay: "09:15", dateStr: "2026-12-10", weekday: 4 },
      thu,
    ),
  );
  assert.equal(hourly.getHours(), 15);
  assert.equal(hourly.getMinutes(), 15);
});

test("describeScheduleRule and formatNextRunLabel format Chinese summaries cleanly", () => {
  const base = new Date(2026, 11, 11, 9, 0, 0, 0); // Friday
  assert.equal(describeScheduleRule({ cadence: "weekdays", startsAt: base.getTime() }), "工作日 09:00");
  assert.equal(describeScheduleRule({ cadence: "weekly", startsAt: base.getTime() }), "每周五 09:00");
  assert.equal(describeScheduleRule({ cadence: "hourly", startsAt: base.getTime() }), "每小时 :00");
  assert.equal(formatNextRunLabel(base.getTime(), new Date(2026, 11, 10, 14, 0, 0, 0)), "明天 09:00");
});
