// A long night of back-to-back sets (a festival: one room filmed 17 hours): Mux ends a broadcast after 12 hours,
// wherever that falls. The camera job ends it at a set change first (api/camera-schedule.js splitBoundary), so no
// artist's set is cut in two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitBoundary } from '../api/camera-schedule.js';

const H = 3600e3, M = 60e3;
const T0 = Date.UTC(2026, 11, 31, 14, 0);   // 2 p.m., the first set
// Ten sets of 1 h 45 min, back to back
const sets = Array.from({ length: 10 }, (_, i) => ({ start: T0 + i * 105 * M, end: T0 + (i + 1) * 105 * M }));

test('a broadcast running under 6 hours is left alone, even at a set change', () => {
  assert.equal(splitBoundary(sets, sets[2].start - 30e3, T0), null);
});

test('after 6 hours, cut at the next set change, exactly when that set starts', () => {
  const change = sets[4].start;   // 7 h in
  assert.equal(splitBoundary(sets, change - 40e3, T0), change);
  // In the middle of a set: nothing to cut at yet
  assert.equal(splitBoundary(sets, change + 30 * M, T0), null);
});

test('a set change just missed (the run stopped) is still cut, a few minutes late at most', () => {
  const change = sets[4].start;
  assert.equal(splitBoundary(sets, change + 2 * M, T0), change);
  assert.equal(splitBoundary(sets, change + 5 * M, T0), null);
});

test('once cut, the new broadcast waits its own 6 hours before the next cut', () => {
  const cutAt = sets[4].start;
  assert.equal(splitBoundary(sets, sets[5].start - 30e3, cutAt), null);
  assert.equal(splitBoundary(sets, sets[8].start - 30e3, cutAt), sets[8].start);   // 7 h after the cut
});

test('an all-day calendar entry is never a set change', () => {
  const allDay = [{ start: T0 + 7 * H, end: T0 + 31 * H, allDay: true }];
  assert.equal(splitBoundary(allDay, T0 + 7 * H - 30e3, T0), null);
});
