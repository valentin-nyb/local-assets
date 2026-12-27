// Keep sets (api/_retention.js): what goes and when. Made-up videos only: nothing here reaches an account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepPlan, cleanRetention } from '../api/_retention.js';

const DAY = 86400e3;
const s = { mode: 'on', angleDays: 30, setMonths: 12 };
const sec = iso => Date.parse(iso) / 1000;
const v = (id, tags, created = '2026-01-10T22:00:00Z', status = 'ready') => ({ id, status, duration: 3600, created_at: String(sec(created)), passthrough: typeof tags === 'string' ? tags : JSON.stringify(tags) });

test('a camera angle goes 30 days after its set, once the session has an edit', () => {
  const plan = keepPlan([
    v('angle1', { artist: 'ARTIST ONE', date: '2026-01-10', camera: 'CAM 02' }),
    v('edit1', { artist: 'ARTIST ONE', date: '2026-01-10', camera: 'EDIT' }),
  ], s);
  const angle = plan.find(x => x.id === 'angle1'), edit = plan.find(x => x.id === 'edit1');
  assert.equal(angle.angle, true);
  assert.equal(angle.due, Date.parse('2026-01-10T22:00:00Z') + 30 * DAY);
  assert.equal(edit.angle, false);
  assert.equal(new Date(edit.due).toISOString().slice(0, 10), '2027-01-10');
});

test('without an edit, a camera\'s recording is the set: kept the full months', () => {
  const [only] = keepPlan([v('cam1', { artist: 'ARTIST TWO', date: '2026-01-10', camera: 'MASTER' })], s);
  assert.equal(only.angle, false);
  assert.equal(new Date(only.due).toISOString().slice(0, 10), '2027-01-10');
});

test('an edit still being made doesn\'t make the angles go', () => {
  const plan = keepPlan([
    v('angle1', { artist: 'ARTIST ONE', date: '2026-01-10', camera: 'CAM 02' }),
    v('edit1', { artist: 'ARTIST ONE', date: '2026-01-10', camera: 'EDIT' }, undefined, 'preparing'),
  ], s);
  assert.equal(plan.find(x => x.id === 'angle1').angle, false);
});

test('the clock starts when the video came in, if that\'s later than the set', () => {
  const [old] = keepPlan([v('old1', { artist: 'ARTIST THREE', date: '2020-05-01', camera: 'MASTER' }, '2026-12-20T10:00:00Z')], s);
  assert.equal(new Date(old.due).toISOString().slice(0, 10), '2027-12-20');
});

test('anything that isn\'t clearly a session\'s part is never planned', () => {
  const plan = keepPlan([
    v('legacy', 'ARTIST FOUR'),                                                             // tagged only with a name
    v('nodate', { artist: 'ARTIST FOUR', camera: 'MASTER' }),                                // no date
    v('uncut', { artist: 'MAIN FLOOR FULL RECORDING', date: '2026-01-10', camera: 'MASTER' }), // a camera's uncut recording
    v('busy', { artist: 'ARTIST FOUR', date: '2026-01-10' }, undefined, 'preparing'),        // not ready
    { id: 'bare', status: 'ready', duration: 60, created_at: '0' },                          // no tags at all
  ], s);
  assert.deepEqual(plan, []);
});

test('settings are kept within sensible bounds, and off unless set', () => {
  assert.deepEqual(cleanRetention(null), { mode: 'off', angleDays: 30, setMonths: 12 });
  assert.deepEqual(cleanRetention({ mode: 'delete-everything', angleDays: 0, setMonths: 9999 }), { mode: 'off', angleDays: 30, setMonths: 12 });
  assert.deepEqual(cleanRetention({ mode: 'report', angleDays: '14', setMonths: '6' }), { mode: 'report', angleDays: 14, setMonths: 6 });
});
