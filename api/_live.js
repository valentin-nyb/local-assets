// Mux live streams for a venue (one per camera). Stream keys are never returned.
// includeDisabled: also streams switched off between sessions (the camera page's own cameras: closed until a set
// or Record now, they still exist and must not read as missing), shown with status 'idle'
import crypto from 'crypto';

// Shared between everyone looking at one account (redis given): Camera Control asks every 5 s from every open
// screen, and the System Status panel every 30 s. The list is fetched from Mux at most once every few seconds per
// account and the same answer handed to each screen. After a change to a stream (liveStreamsChanged) it's fetched
// fresh for a few seconds, so whoever made the change sees it straight away.
const SHARE_MS = 4000, HOLD_MS = 6000;
const shareKey = muxAuth => 'live_list:' + crypto.createHash('sha1').update(String(muxAuth)).digest('hex').slice(0, 16);
const fetching = new Map();   // this running copy: one Mux call for an account at a time
export async function liveStreamsChanged(redis, muxAuth) {
  const k = shareKey(muxAuth);
  await redis.multi().set(k + ':hold', '1', { PX: HOLD_MS }).del(k).exec().catch(() => {});
}

export async function listLiveStreams(muxAuth, { includeDisabled = false, redis = null } = {}) {
  const pick = all => includeDisabled ? all : all.filter(s => !s.disabled);
  if (!redis) return pick(await fetchLiveStreams(muxAuth));
  const k = shareKey(muxAuth);
  const [copy, hold] = await redis.mGet([k, k + ':hold']).catch(() => [null, '1']);
  if (!hold && copy) { try { return pick(JSON.parse(copy)); } catch {} }
  if (hold) return pick(await fetchLiveStreams(muxAuth));   // just changed: straight from Mux, not shared
  let p = fetching.get(k);
  if (!p) {
    p = fetchLiveStreams(muxAuth).then(async all => {
      // Not kept if the account's streams were changed while it was being fetched (it may be the old list)
      if (!(await redis.get(k + ':hold').catch(() => '1'))) await redis.set(k, JSON.stringify(all), { PX: SHARE_MS }).catch(() => {});
      return all;
    }).finally(() => fetching.delete(k));
    fetching.set(k, p);
  }
  return pick(await p);
}

// Every live stream of the account, closed ones included (shown as 'idle', disabled: true)
async function fetchLiveStreams(muxAuth) {
  // Mux now and then takes over 10 s to answer: asked once more before the page is told it failed
  const ask = ms => fetch('https://api.mux.com/video/v1/live-streams?limit=100', { headers: { Authorization: muxAuth }, signal: AbortSignal.timeout(ms) });
  let res = await ask(10000).catch(e => {
    if (!/abort|timeout|fetch failed/i.test(e.name + ' ' + e.message)) throw e;
    console.warn('[live] Cloud Storage slow listing live streams, asking again');
    return ask(15000);
  });
  // Its gateway now and then answers 502/503/504 (or 429, too many asks) for a moment: asked twice more, a moment
  // apart, before the page is told it failed (one such moment once reached the team as an error)
  for (const wait of [700, 2000]) {
    if (res.ok || !(res.status === 429 || res.status >= 500)) break;
    console.warn('[live] Cloud Storage answered ' + res.status + ' listing live streams, asking again');
    await new Promise(r => setTimeout(r, wait));
    res = await ask(10000).catch(() => res);
  }
  if (!res.ok) throw new Error('Cloud Storage live streams ' + res.status);
  const { data = [] } = await res.json();

  const streams = data
    .map(s => ({
      id:          s.id,
      name:        s.passthrough || '',
      status:      s.status === 'disabled' ? 'idle' : s.status,   // 'active' while the camera is sending video
      disabled:    s.status === 'disabled',
      playbackId:  (s.playback_ids || [])[0]?.id || null,   // public or signed (pages sign through /api/media)
      activeAssetId: s.active_asset_id || null,
      recording:   !!s.new_asset_settings,          // saved as an asset when the broadcast ends
      createdAt:   Number(s.created_at) || null,
    }));

  // When a stream is live, its recording asset was created when the broadcast started.
  await Promise.all(streams.filter(s => s.status === 'active' && s.activeAssetId).map(async s => {
    try {
      const r = await fetch(`https://api.mux.com/video/v1/assets/${s.activeAssetId}`, {
        headers: { Authorization: muxAuth },
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) s.liveSince = Number((await r.json()).data?.created_at) || null;
    } catch (_) {}
  }));

  return streams.map(({ activeAssetId, ...s }) => s);
}
