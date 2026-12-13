// Many screens open at once (api/_live.js, api/_calendar.js): Camera Control asks every 5 s from every screen.
// One account's live streams are fetched from the video host once and shared; after a change they're fetched fresh;
// one calendar is downloaded once however many screens ask for it.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { listLiveStreams, liveStreamsChanged } from '../api/_live.js';
import { fetchEvents } from '../api/_calendar.js';

function fakeRedis() {
  const m = new Map();
  const r = {
    m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async mGet(ks) { return ks.map(k => (m.has(k) ? m.get(k) : null)); },
    async set(k, v, o = {}) { if (o.NX && m.has(k)) return null; m.set(k, v); return 'OK'; },
    async del(k) { return m.delete(k) ? 1 : 0; },
    multi() {
      const ops = [];
      const q = { set: (...a) => (ops.push(() => r.set(...a)), q), del: k => (ops.push(() => r.del(k)), q), exec: () => Promise.all(ops.map(f => f())) };
      return q;
    },
  };
  return r;
}

const wait = ms => new Promise(r => setTimeout(r, ms));
let calls, realFetch, streams;
beforeEach(() => {
  calls = { live: 0, cal: 0 };
  streams = [{ id: 's1', status: 'idle', playback_ids: [{ id: 'p1' }] }, { id: 's2', status: 'disabled', playback_ids: [] }];
  realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    url = String(url);
    if (url.includes('/live-streams')) { calls.live++; await wait(30); const data = streams.map(s => ({ ...s })); return new Response(JSON.stringify({ data }), { status: 200 }); }
    if (url.includes('calendar.example')) {
      calls.cal++; await wait(30);
      const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:EXAMPLE DJ\r\nDTSTART:20991231T220000Z\r\nDTEND:20991231T230000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
      return new Response(ics, { status: 200 });
    }
    throw new Error('unexpected fetch ' + url);
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

test('50 screens on one account: one call to the video host, the same answer for all', async () => {
  const redis = fakeRedis();
  const lists = await Promise.all(Array.from({ length: 50 }, () => listLiveStreams('Basic example-a', { includeDisabled: true, redis })));
  assert.equal(calls.live, 1);
  assert.ok(lists.every(l => l.length === 2 && l[0].playbackId === 'p1'));
  // A few seconds later, still the shared copy
  await listLiveStreams('Basic example-a', { includeDisabled: true, redis });
  assert.equal(calls.live, 1);
  // Closed streams left out when not asked for
  assert.deepEqual((await listLiveStreams('Basic example-a', { redis })).map(s => s.id), ['s1']);
  // Another account has its own list
  await listLiveStreams('Basic example-b', { redis });
  assert.equal(calls.live, 2);
});

test('a camera opened: the next screen sees it straight away, not the shared copy', async () => {
  const redis = fakeRedis();
  await listLiveStreams('Basic example-a', { includeDisabled: true, redis });
  streams[0].status = 'active';
  await liveStreamsChanged(redis, 'Basic example-a');
  const after = await listLiveStreams('Basic example-a', { includeDisabled: true, redis });
  assert.equal(after[0].status, 'active');
  assert.equal(calls.live, 2);
});

test('a change during a fetch: the old list is not kept for the others', async () => {
  const redis = fakeRedis();
  const p = listLiveStreams('Basic example-a', { includeDisabled: true, redis });
  await wait(5);
  await liveStreamsChanged(redis, 'Basic example-a');   // while the first fetch is still answering
  await p;
  assert.ok(![...redis.m.keys()].some(k => k.startsWith('live_list:') && !k.endsWith(':hold')));
});

test('50 screens on one calendar: downloaded once', async () => {
  const redis = fakeRedis();
  const now = Date.now();
  const all = await Promise.all(Array.from({ length: 50 }, () => fetchEvents('https://calendar.example/one.ics', now, now + 100 * 365 * 86400e3, redis, { reuseMs: 60e3 })));
  assert.equal(calls.cal, 1);
  assert.ok(all.every(ev => ev.length === 1));
  await fetchEvents('https://calendar.example/one.ics', now, now + 100 * 365 * 86400e3, redis, { reuseMs: 60e3 });
  assert.equal(calls.cal, 1);   // inside the minute: the copy
});
