import crypto from 'crypto';
import { redisClient } from './_redis.js';

// Each account's whole video list (api/list-assets.js) was read from Mux, page by page, on every page that shows
// it, from every screen. It's now kept in the running function and used again until something in that video
// storage changes: every Mux event about a video (api/mux-webhook.js) and every delete (api/delete-asset.js)
// moves the storage's version on in Redis, and a copy made at an older version isn't used. One small read per
// request instead of the whole list; never older than a minute in any case. The same request from several
// screens at once is fetched once.
const keyOf = auth => 'assets_v:' + crypto.createHash('sha1').update(String(auth)).digest('hex').slice(0, 16);
const MAX_AGE = 60e3;
const kept = new Map();      // key → { v, at, list }
const fetching = new Map();  // key|version → promise

export async function assetsChanged(redis, auth) {
  if (!auth) return;
  const k = keyOf(auth);
  await redis.incr(k);
  await redis.expire(k, 7 * 86400);
}

export function cachedAssets(auth, fetchAll, redis = null) { return cachedAt(keyOf(auth), fetchAll, redis); }

// An account's uploaded and made thumbnails (api/_thumbnails.js) the same way: read from file storage page by page,
// for the account and for every artist or label whose sets it shows. Moved on by every thumbnail made, uploaded or
// deleted (api/upload-thumbnail.js, api/mux-webhook.js, api/delete-asset.js); never older than a minute.
const thumbsKey = slug => 'thumbs_v:' + String(slug || '').toLowerCase();
export function cachedThumbs(slug, fetchAll, redis = null) { return cachedAt(thumbsKey(slug), fetchAll, redis); }
export async function thumbsChanged(redis, slug) {
  if (!slug) return;
  await redis.incr(thumbsKey(slug));
  await redis.expire(thumbsKey(slug), 7 * 86400);
}

// The same with its own connection (a thumbnail just written or deleted); never stops what it follows
export async function thumbsChangedNow(slug) {
  const r = redisClient();
  try { await r.connect(); await thumbsChanged(r, slug); }
  catch (e) { console.warn('[thumbs] list version', e.message); }
  finally { await r.quit().catch(() => {}); }
}

async function cachedAt(k, fetchAll, redis) {
  let v;
  const r = redis || redisClient();
  try { if (!redis) await r.connect(); v = String(await r.get(k)); }
  catch { v = undefined; }
  finally { if (!redis) await r.quit().catch(() => {}); }
  if (v === undefined) return fetchAll();   // the version can't be read: straight from Mux
  const have = kept.get(k);
  if (have && have.v === v && Date.now() - have.at < MAX_AGE) return have.list.slice();
  const fk = k + '|' + v;
  if (!fetching.has(fk)) {
    fetching.set(fk, fetchAll().then(list => { kept.set(k, { v, at: Date.now(), list }); return list; }).finally(() => fetching.delete(fk)));
  }
  return (await fetching.get(fk)).slice();
}
