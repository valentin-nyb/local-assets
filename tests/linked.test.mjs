// Links between accounts at platform size (api/_linked.js): each account's own links and the places it's linked
// into are read from its own short lists, never the whole platform's; a link added, moved or ended shows straight
// away; one ended by an older copy of the site isn't shown. Also: an account deleted ends its links both ways
// (api/_links.js), the Creative & Production Starter caps (api/_billing.js), and the thumbnail list copy.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { linkSet, linkDel, linksOf, linksTo, _resetLinkIndex } from '../api/_linked.js';
import { forgetAccountLinks } from '../api/_links.js';
import { ownerLimit } from '../api/_billing.js';
import { cachedThumbs, thumbsChanged } from '../api/_asset-cache.js';

function fakeRedis() {
  const m = new Map(), calls = { hGetAll: [] };
  const h = k => (m.has(k) ? m.get(k) : (m.set(k, new Map()), m.get(k)));
  const st = k => (m.has(k) ? m.get(k) : (m.set(k, new Set()), m.get(k)));
  return {
    m, calls,
    async get(k) { const v = m.get(k); return v == null ? null : String(v); },
    async set(k, v) { m.set(k, v); return 'OK'; },
    async del(ks) { for (const k of [].concat(ks)) m.delete(k); },
    async incr(k) { const v = Number(m.get(k) || 0) + 1; m.set(k, v); return v; },
    async expire() {},
    async hGet(k, f) { return m.get(k)?.get?.(f) ?? null; },
    async hSet(k, f, v) { h(k).set(f, v); },
    async hDel(k, fs) { for (const f of [].concat(fs)) m.get(k)?.delete?.(f); },
    async hGetAll(k) { calls.hGetAll.push(k); return Object.fromEntries(m.get(k) || []); },
    async hmGet(k, fs) { return fs.map(f => m.get(k)?.get?.(f) ?? null); },
    async sAdd(k, v) { st(k).add(v); },
    async sRem(k, v) { m.get(k)?.delete?.(v); },
    async sMembers(k) { return [...(m.get(k) || [])]; },
  };
}

beforeEach(() => _resetLinkIndex());

test('built once from the links already there, then each account reads only its own', async () => {
  const r = fakeRedis();
  // 50 clients, 100 artists each, all linked to their own accounts: 5,000 links
  for (let c = 0; c < 50; c++) for (let a = 0; a < 100; a++) await r.hSet('la_linked', `client-${c}|artist-${a}`, `artist-acct-${c}-${a}`);
  await r.hSet('la_linked', 'client-0|label-x', 'label-acct');
  await r.hSet('la_linked', 'client-7|label-x', 'label-acct');
  assert.equal(Object.keys(await linksOf(r, 'client-3')).length, 100);
  r.calls.hGetAll.length = 0;
  _resetLinkIndex();   // another server: the lists are there, not built again
  assert.deepEqual((await linksTo(r, ['label-acct'])).map(p => p[0]).sort(), ['client-0|label-x', 'client-7|label-x']);
  assert.equal((await linksOf(r, 'client-9'))['artist-5'], 'artist-acct-9-5');
  assert.ok(!r.calls.hGetAll.includes('la_linked'), 'the whole list was not read again');
});

test('a link added, moved to someone else, and ended', async () => {
  const r = fakeRedis();
  await linkSet(r, 'venue-a', 'artist-x', 'person:x@example.com');
  assert.deepEqual(await linksTo(r, ['person:x@example.com']), [['venue-a|artist-x', 'person:x@example.com']]);
  await linkSet(r, 'venue-a', 'artist-x', 'artist-acct');   // they made their own account
  assert.deepEqual(await linksTo(r, ['person:x@example.com']), []);
  assert.deepEqual(await linksTo(r, ['artist-acct']), [['venue-a|artist-x', 'artist-acct']]);
  assert.deepEqual(await linksOf(r, 'venue-a'), { 'artist-x': 'artist-acct' });
  await linkDel(r, 'venue-a|artist-x');
  assert.deepEqual(await linksOf(r, 'venue-a'), {});
  assert.deepEqual(await linksTo(r, ['artist-acct']), []);
  assert.equal(await r.hGet('la_linked', 'venue-a|artist-x'), null);
});

test('a link ended by an older copy of the site (the whole list only) is not shown', async () => {
  const r = fakeRedis();
  await linkSet(r, 'venue-a', 'artist-x', 'artist-acct');
  await r.hDel('la_linked', 'venue-a|artist-x');
  assert.deepEqual(await linksOf(r, 'venue-a'), {});
  assert.deepEqual(await linksTo(r, ['artist-acct']), []);
});

test('an account deleted: its own links and every link into it end', async () => {
  const r = fakeRedis();
  await linkSet(r, 'gone', 'artist-y', 'artist-acct');
  await linkSet(r, 'venue-b', 'label-gone', 'gone');
  await linkSet(r, 'venue-c', 'artist-z', 'gone');
  await linkSet(r, 'venue-b', 'artist-keep', 'artist-acct');
  await forgetAccountLinks(r, 'gone');
  assert.deepEqual(await linksOf(r, 'gone'), {});
  assert.deepEqual(await linksTo(r, ['gone']), []);
  assert.deepEqual(await linksOf(r, 'venue-b'), { 'artist-keep': 'artist-acct' });
  assert.deepEqual(Object.keys(Object.fromEntries(r.m.get('la_linked'))), ['venue-b|artist-keep']);
});

test('Creative & Production Starter has the Pro places, not the Trial Month ones', () => {
  for (const type of ['venue', 'label']) {
    assert.equal(ownerLimit(type, 'starter-creative', 'artist'), 30);
    assert.equal(ownerLimit(type, 'starter-creative', 'label'), 10);
  }
  assert.equal(ownerLimit('venue', 'liveset-creative', 'artist'), Infinity);
  assert.equal(ownerLimit('venue', 'dj-trial', 'label'), 0);
});

test('thumbnails: read once, read again after one is made or deleted', async () => {
  const r = fakeRedis();
  let reads = 0, list = [{ id: 'blob:a' }];
  const read = async () => { reads++; return list.slice(); };
  await Promise.all(Array.from({ length: 20 }, () => cachedThumbs('example-venue', read, r)));
  assert.equal(reads, 1);
  list = [{ id: 'blob:a' }, { id: 'blob:b' }];
  await thumbsChanged(r, 'example-venue');
  assert.equal((await cachedThumbs('example-venue', read, r)).length, 2);
  assert.equal(reads, 2);
});
