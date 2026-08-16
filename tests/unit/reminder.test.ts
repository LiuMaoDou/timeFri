import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_REMINDER_MINUTES,
  getNextReminderDelay,
  getReminderInterval,
  isReminderMarked,
  parseReminderMarker,
  parseReminderMinutes,
} from "../../lib/reminder.ts";

test("defaults to a 25 minute reminder", () => {
  assert.equal(DEFAULT_REMINDER_MINUTES, 25);
});

test("accepts whole reminder minutes within the supported range", () => {
  assert.equal(parseReminderMinutes("25"), 25);
  assert.equal(parseReminderMinutes(1), 1);
  assert.equal(parseReminderMinutes("1440"), 1440);
});

test("rejects empty, fractional, and out-of-range reminder values", () => {
  assert.equal(parseReminderMinutes(""), null);
  assert.equal(parseReminderMinutes("1.5"), null);
  assert.equal(parseReminderMinutes("0"), null);
  assert.equal(parseReminderMinutes("1441"), null);
});

test("calculates repeated reminder intervals and the next delay", () => {
  assert.equal(getReminderInterval(1_000, 25, 1_000), 0);
  assert.equal(getReminderInterval(1_000, 25, 1_501_000), 1);
  assert.equal(getReminderInterval(1_000, 25, 3_001_000), 2);
  assert.equal(getNextReminderDelay(1_000, 25, 0, 1_000), 1_500_000);
  assert.equal(getNextReminderDelay(1_000, 25, 1, 1_501_000), 1_500_000);
});

test("recognizes only the matching session and reminder duration marker", () => {
  const marker = parseReminderMarker(
    JSON.stringify({ sessionId: "session-1", minutes: 25, interval: 2 }),
  );

  assert.deepEqual(marker, { sessionId: "session-1", minutes: 25, interval: 2 });
  assert.equal(isReminderMarked(marker, "session-1", 25, 1), true);
  assert.equal(isReminderMarked(marker, "session-1", 25, 2), true);
  assert.equal(isReminderMarked(marker, "session-1", 25, 3), false);
  assert.equal(isReminderMarked(marker, "session-2", 25, 2), false);
  assert.equal(isReminderMarked(marker, "session-1", 45, 2), false);
  assert.equal(parseReminderMarker("invalid"), null);
});
