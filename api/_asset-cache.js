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

export async function cachedAssets(auth, fetchAll, redis = null) {
  const k = keyOf(auth);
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
