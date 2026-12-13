// The checks that email the team (api/watchdog.js, api/_alerts.js) and the failed-payment email (api/_emails.js),
// against a stand-in database: each problem is found, nothing is found when all is well, and an alert goes once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checks } from '../api/watchdog.js';
import { alertTeam } from '../api/_alerts.js';
import { paymentFailedEmail } from '../api/_emails.js';

function fakeRedis(data = {}) {
  const m = new Map(Object.entries(data).filter(([, v]) => v !== undefined));
  return {
    async get(k) { const v = m.get(k); return v == null ? null : String(v); },
    async set(k, v, o = {}) { if (o.NX && m.has(k)) return null; m.set(k, v); return 'OK'; },
    async lLen(k) { return (m.get(k) || []).length; },
    async hGetAll(k) { return m.get(k) || {}; },
    async sMembers(k) { return m.get(k) || []; },
    async lPush(k, v) { m.set(k, [v, ...(m.get(k) || [])]); }, async lTrim() {},
  };
}
const now = Date.now();
const fine = (extra = {}) => ({
  cam_sched_run: JSON.stringify({ at: now - 30e3, ms: 2000, clients: 500, done: 500, busy: 0, late: 0, failed: 0 }),
  mux_pool: Array(10).fill('{}'), la_venues: {}, backup_last: now - 3600e3, ...extra,
});
const keys = async d => (await checks(fakeRedis(d), now)).map(a => a.key);

test('nothing to say when everything is on time', async () => {
  assert.deepEqual(await keys(fine()), []);
});

test('the camera job stopped, or fell behind', async () => {
  assert.deepEqual(await keys(fine({ cam_sched_run: JSON.stringify({ at: now - 20 * 60e3, ms: 1000, clients: 5, done: 5, late: 0 }) })), ['camjob:stopped']);
  assert.deepEqual(await keys(fine({ cam_sched_run: undefined })), ['camjob:stopped']);
  assert.deepEqual(await keys(fine({ cam_sched_run: JSON.stringify({ at: now - 30e3, ms: 80e3, clients: 500, done: 420, late: 80 }) })), ['camjob:behind']);
});

test('ready video storage: running low, and empty with sign-ups waiting', async () => {
  assert.deepEqual(await keys(fine({ mux_pool: ['{}', '{}'] })), ['pool:low']);
  const waiting = { 'example-venue': JSON.stringify({ name: 'EXAMPLE VENUE', status: 'pending' }) };
  const found = await checks(fakeRedis(fine({ mux_pool: [], la_venues: waiting })), now);
  assert.deepEqual(found.map(a => a.key), ['pool:empty']);
  assert.match(found[0].lines[0], /EXAMPLE VENUE/);
  // A deleted account waiting isn't counted
  assert.deepEqual(await keys(fine({ mux_pool: [], la_venues: waiting, la_deleted: ['example-venue'] })), ['pool:low']);
});

test('no backup for over a day', async () => {
  assert.deepEqual(await keys(fine({ backup_last: now - 40 * 3600e3 })), ['backup:missing']);
});

test('an alert is sent once, not every time the problem is seen', async () => {
  const r = fakeRedis();
  const errs = console.error; console.error = () => {};
  try {
    assert.equal(await alertTeam(r, { key: 'pool:low', subject: 'x', lines: ['y'] }), true);
    assert.equal(await alertTeam(r, { key: 'pool:low', subject: 'x', lines: ['y'] }), false);
  } finally { console.error = errs; }
});

test('the failed-payment email: tried again later, or paused', () => {
  const later = paymentFailedEmail({ name: 'EXAMPLE VENUE', amount: '£49.00', url: 'https://invoice.example/pay', retryAt: now + 3 * 86400e3, paused: false });
  assert.match(later.subject, /didn't go through/);
  assert.match(later.text, /Nothing has stopped/);
  assert.match(later.text, /https:\/\/invoice\.example\/pay/);
  const paused = paymentFailedEmail({ name: 'EXAMPLE VENUE', amount: '£49.00', url: '', retryAt: null, paused: true });
  assert.match(paused.subject, /paused/);
  assert.doesNotMatch(paused.text, /Pay the invoice:/);
});
