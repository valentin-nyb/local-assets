// The header's camera box asks api/system-health?cams=1 every 5 s from every open page: everything about the
// cameras besides the live list comes from one database read, with the same answer as reading each key apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { camState } from '../api/system-health.js';

function fakeRedis(data) {
  const calls = [];
  return { calls, async mGet(keys) { calls.push(['mGet', keys.length]); return keys.map(k => (k in data ? data[k] : null)); } };
}

test('three cameras, decks and DJ Link: one read, the same states', async () => {
  const now = Date.now();
  const cams = [{ id: 'c1', streamId: 's1' }, { id: 'c2', streamId: 's2' }, { id: 'c3', streamId: 's3' }, { id: 'pad' }];
  const r = fakeRedis({
    'cam_sess_v1:s1': '1', 'cam_sess_open:s1': String(now - 60e3),   // run in sessions, one on now: recorded
    'cam_sess_v1:s2': '1',                                         // run in sessions, none now: not recorded
    // s3 never run in sessions: recorded as before
    'deck_here:example:pad': JSON.stringify({ device: 'iPad', state: 'filming', at: now - 5e3 }),
    'deck_here:example:c2': JSON.stringify({ device: 'Phone', at: now - 60e3 }),   // too old
    'djlink_seen:example': JSON.stringify({ at: now - 10e3, players: [1, 2] }),
  });
  const st = await camState(r, 'example', cams, true);
  assert.deepEqual(r.calls, [['mGet', 3 + 3 + 4 + 1]]);
  assert.deepEqual(st.rec, { s1: true, s2: false, s3: true });
  assert.deepEqual(Object.keys(st.here), ['pad']);
  assert.equal(st.here.pad.device, 'iPad');
  assert.equal(st.djPlayers, 2);
});

test('no cameras and no DJ Link: nothing read', async () => {
  const r = fakeRedis({});
  const st = await camState(r, 'example', [], false);
  assert.equal(r.calls.length, 0);
  assert.deepEqual(st, { rec: {}, here: {}, djPlayers: null });
});
