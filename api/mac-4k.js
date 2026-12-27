import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { getWebSessionAuth } from './_venues.js';
import { videoQuality, maxResolution } from './_video-quality.js';
import { playbackPolicy } from './_signing.js';
import { notePending } from './_camera-recording.js';
import { jobsOf, jobOf, updateJob, release, upKey, sessionOf } from './_keep4k.js';

// Keep in 4K, from the a™ app on the venue's Mac (electron-app/this-mac.js, api/_keep4k.js):
//   GET                          the sessions waiting for the 4K of a camera on this account: [{ id, slot, from, to }]
//   POST { action: 'upload', id } a link to upload that session's 4K to, with the session's own tags
//   POST { action: 'none', id }   this Mac has no 4K of it (the camera didn't send 4K, nothing kept): the 1080p
//                                 session carries on straight away instead of waiting
// Signed in as the account (the app's token, X-LA-Venue for a local / assets admin acting on a client).
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);

async function withRedis(fn) {
  const redis = redisClient();
  await redis.connect();
  try { return await fn(redis); } finally { await redis.quit().catch(() => {}); }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  const slug = session.venueSlug;
  // The account's own people only (an artist with access never films for the venue)
  if (!slug || session.member || !session.muxAuth) return res.status(403).json({ error: 'Only the account can do this' });

  if (req.method === 'GET') {
    const jobs = await withRedis(r => jobsOf(r, slug));
    return res.status(200).json({ jobs: jobs.map(j => ({ id: j.id, slot: j.slot, from: j.from, to: j.to })) });
  }
  if (req.method !== 'POST') return res.status(405).end();
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const id = clean(body.id, 80);
  if (!/^[A-Za-z0-9]{10,80}$/.test(id)) return res.status(400).json({ error: 'Unknown session' });

  return await withRedis(async redis => {
    const job = await jobOf(redis, slug, id);
    if (!job) return res.status(404).json({ error: 'That session isn\'t waiting for its 4K' });

    if (body.action === 'none') {
      await release(redis, slug, id);
      const s = sessionOf(job.pt);
      if (s) await notePending(redis, slug, s.artist, s.date);
      console.log(`[keep4k] ${slug}: the Mac has no 4K of ${id} (${clean(body.why, 120) || 'no reason given'}), its 1080p carries on`);
      return res.status(200).json({ ok: true });
    }
    if (body.action !== 'upload') return res.status(400).json({ error: 'Unknown action' });
    // Kept in 4K only while the account is (Accounts): otherwise the 1080p session is already as good as it gets
    if ((await maxResolution(slug)) !== '2160p') {
      await release(redis, slug, id);
      const s = sessionOf(job.pt);
      if (s) await notePending(redis, slug, s.artist, s.date);
      return res.status(409).json({ error: 'This account isn\'t kept in 4K', none: true });
    }
    // When the 4K really starts (the camera came in after the set began): its "at" moves with it, so its picture
    // and the decks' sound still line up (vertical clips)
    let pt = job.pt;
    const start = Number(body.start);
    if (Number.isFinite(start) && start > job.from && start < job.to) {
      try { const o = JSON.parse(pt); o.at = Math.round((Number(o.at) || job.from) + (start - job.from)); pt = JSON.stringify(o); } catch {}
    }
    // Each part's real start and length (a reconnect's gap left out of the 4K), for the auto edit (api/multicam.js)
    const segs = (Array.isArray(body.segs) ? body.segs : []).slice(0, 100)
      .map(x => ({ start: Math.round(Number(x?.start)), dur: Math.round(Number(x?.dur) * 1000) / 1000 }))
      .filter(x => x.start >= job.from - 60e3 && x.start <= job.to && x.dur > 0 && x.dur <= 86400);
    let title = 'Session';
    try { const o = JSON.parse(job.pt); title = String(o.artist || title).toUpperCase() + (o.camera ? ' // ' + String(o.camera).toUpperCase() : ''); } catch {}
    const r = await fetch('https://api.mux.com/video/v1/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: session.muxAuth },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        new_asset_settings: {
          playback_policy: playbackPolicy(),
          video_quality: await videoQuality(slug),
          passthrough: pt,                     // the 1080p session's own tags: the same session, camera and time
          meta: { title: title.slice(0, 200) },
          static_renditions: [{ resolution: 'highest' }],
          max_resolution_tier: '2160p',
        },
        // A long 4K set on venue internet can take hours to go up
        timeout: 86400,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d?.data?.url) return res.status(502).json({ error: 'Video storage didn\'t give an upload link' });
    // The upload, once ready, replaces this session's 1080p (api/mux-webhook.js)
    await redis.set(upKey(d.data.id), JSON.stringify({ slug, replaces: id, ...(segs.length ? { segs } : {}) }), { EX: 3 * 86400 });
    await updateJob(redis, slug, { ...job, uploading: Date.now(), tries: (job.tries || 0) + 1 });
    return res.status(200).json({ url: d.data.url });
  });
}
