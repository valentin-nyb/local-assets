// Keep in 4K (api/_keep4k.js): a session waits for its 4K, and stops waiting when it comes or won't.
// An in-memory stand-in for Redis: nothing here reaches a real account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addJob, jobsOf, jobOf, release, waiting, sessionOf, updateJob } from '../api/_keep4k.js';

function fakeRedis() {
  const kv = new Map(), h = new Map();
  const hash = k => h.get(k) || h.set(k, new Map()).get(k);
  return {
    async set(k, v) { kv.set(k, v); return 'OK'; },
    async del(k) { return kv.delete(k) ? 1 : 0; },
    async exists(k) { return kv.has(k) ? 1 : 0; },
    async hSet(k, f, v) { hash(k).set(f, v); return 1; },
    async hGet(k, f) { return hash(k).get(f) ?? null; },
    async hDel(k, f) { return hash(k).delete(f) ? 1 : 0; },
    async hExists(k, f) { return hash(k).has(f); },
    async hGetAll(k) { return Object.fromEntries(hash(k)); },
  };
}

const pt = JSON.stringify({ artist: 'ARTIST ONE', date: '2026-12-27', camera: 'MASTER', at: 1766800000000 });

test('a session of a camera kept in 4K waits for its 4K', async () => {
  const r = fakeRedis();
  await addJob(r, 'venue-a', { id: 'asset1080p0001', slot: 'cam_abc', from: 1766800000000, to: 1766803600000, pt });
  assert.equal(await waiting(r, 'asset1080p0001'), true);
  const jobs = await jobsOf(r, 'venue-a');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].slot, 'cam_abc');
  assert.ok(jobs[0].created > 0);
  assert.deepEqual(await jobsOf(r, 'venue-b'), []);   // another account sees none of it
});

test('a job without a time window or a camera is never made', async () => {
  const r = fakeRedis();
  await addJob(r, 'venue-a', { id: 'x0000000001', slot: 'cam_abc', from: 5, to: 5, pt });
  await addJob(r, 'venue-a', { id: 'x0000000002', slot: '', from: 1, to: 5, pt });
  assert.deepEqual(await jobsOf(r, 'venue-a'), []);
  assert.equal(await waiting(r, 'x0000000001'), false);
});

test('releasing a session ends its wait and hands back its job, once', async () => {
  const r = fakeRedis();
  await addJob(r, 'venue-a', { id: 'asset1080p0001', slot: 'cam_abc', from: 1, to: 2, pt });
  const job = await release(r, 'venue-a', 'asset1080p0001');
  assert.equal(job.pt, pt);
  assert.equal(await waiting(r, 'asset1080p0001'), false);
  assert.equal(await jobOf(r, 'venue-a', 'asset1080p0001'), null);
  assert.equal(await release(r, 'venue-a', 'asset1080p0001'), null);
});

test('updating a job that was released doesn\'t bring it back', async () => {
  const r = fakeRedis();
  await addJob(r, 'venue-a', { id: 'asset1080p0001', slot: 'cam_abc', from: 1, to: 2, pt });
  const job = await release(r, 'venue-a', 'asset1080p0001');
  await updateJob(r, 'venue-a', { ...job, tries: 1 });
  assert.deepEqual(await jobsOf(r, 'venue-a'), []);
});

test('the session of a job comes from its tags', () => {
  assert.deepEqual(sessionOf(pt), { artist: 'ARTIST ONE', date: '2026-12-27' });
  assert.equal(sessionOf('ARTIST ONE'), null);
  assert.equal(sessionOf(JSON.stringify({ artist: 'ARTIST ONE' })), null);
});
