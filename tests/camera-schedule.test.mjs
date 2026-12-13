// The every-minute camera job with many clients (api/_each-client.js): 500 clients fit in the minute, a slow
// client never holds up the others, a failing one never stops the rest, and two runs never work on one client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eachClient, withLock } from '../api/_each-client.js';

const wait = ms => new Promise(r => setTimeout(r, ms));

// A stand-in for the database: SET NX with expiry, GET, DEL
function fakeRedis() {
  const m = new Map();
  return {
    async set(k, v, o = {}) { if (o.NX && m.has(k)) return null; m.set(k, v); return 'OK'; },
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async del(k) { return m.delete(k) ? 1 : 0; },
  };
}

test('500 clients, each taking 20 ms (a few reads), finish well inside the minute', async () => {
  const seen = new Set(), t = Date.now();
  const run = await eachClient(Array.from({ length: 500 }, (_, i) => 'client-' + i), async s => { await wait(20); seen.add(s); });
  assert.equal(run.done, 500);
  assert.equal(seen.size, 500);
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);   // one after another this was 10 s
});

test('a slow client (calendar link taking long) holds only its own place', async () => {
  const order = [];
  const run = await eachClient(['slow', ...Array.from({ length: 40 }, (_, i) => 'c' + i)], async s => { await wait(s === 'slow' ? 600 : 10); order.push(s); }, { limit: 4 });
  assert.equal(run.done, 41);
  assert.equal(order.at(-1), 'slow');   // everyone else was done before it
});

test('a client that fails is reported and the others still run', async () => {
  const errs = console.error; console.error = () => {};
  try {
    const run = await eachClient(['a', 'broken', 'b', 'c'], async s => { if (s === 'broken') throw new Error('video host down'); });
    assert.equal(run.done, 3);
    assert.deepEqual(run.failed, ['broken']);
  } finally { console.error = errs; }
});

test('past the deadline no new client starts; they are left for next minute', async () => {
  const run = await eachClient(Array.from({ length: 10 }, (_, i) => 'c' + i), () => wait(30), { limit: 1, deadlineMs: 50 });
  assert.ok(run.done >= 1 && run.done < 10);
  assert.equal(run.done + run.late.length, 10);
});

test('two runs never work on the same client at once, and the lock ends with the run', async () => {
  const redis = fakeRedis();
  let inside = 0, most = 0;
  const work = () => withLock(redis, 'cam_sched_lock:x', 115, async () => { inside++; most = Math.max(most, inside); await wait(30); inside--; });
  const [a, b] = await Promise.all([work(), work()]);
  assert.deepEqual([a, b].sort(), [false, true]);   // one ran, one found it busy
  assert.equal(most, 1);
  assert.equal(await redis.get('cam_sched_lock:x'), null);
  assert.equal(await work(), true);                  // free again next minute
});

test('a run that fails still lets go of the client', async () => {
  const redis = fakeRedis();
  await assert.rejects(withLock(redis, 'cam_sched_lock:y', 115, async () => { throw new Error('boom'); }));
  assert.equal(await redis.get('cam_sched_lock:y'), null);
});
