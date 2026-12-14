// The video list (api/_asset-cache.js): read from Mux once and used again by every screen until the storage
// changes (a Mux video event or a delete moves its version on); several screens at once fetch it once.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { cachedAssets as cached, assetsChanged } from '../api/_asset-cache.js';

const store = new Map();
const fake = {
  async get(k) { return store.has(k) ? String(store.get(k)) : null; },
  async incr(k) { store.set(k, (Number(store.get(k)) || 0) + 1); return store.get(k); },
  async expire() { return 1; },
};
const cachedAssets = (auth, f) => cached(auth, f, fake);
const wait = ms => new Promise(r => setTimeout(r, ms));
let calls;
const fetchAll = async () => { calls++; await wait(20); return [{ id: 'a' + calls }]; };
beforeEach(() => { calls = 0; });

test('50 screens at once: one read from Mux, the same list for all', async () => {
  const lists = await Promise.all(Array.from({ length: 50 }, () => cachedAssets('Basic example-1', fetchAll)));
  assert.equal(calls, 1);
  assert.ok(lists.every(l => l[0].id === 'a1'));
  await cachedAssets('Basic example-1', fetchAll);
  assert.equal(calls, 1);
});

test('a video changed: the next screen gets the list fresh', async () => {
  await cachedAssets('Basic example-2', fetchAll);
  await assetsChanged(fake, 'Basic example-2');
  const l = await cachedAssets('Basic example-2', fetchAll);
  assert.equal(calls, 2);
  assert.equal(l[0].id, 'a2');
});

test('each storage has its own list, and a caller changing its copy changes no one else\'s', async () => {
  const a = await cachedAssets('Basic example-3', fetchAll);
  a.push({ id: 'extra' });
  const b = await cachedAssets('Basic example-3', fetchAll);
  assert.equal(b.length, 1);
  await cachedAssets('Basic example-4', fetchAll);
  assert.equal(calls, 2);
});
