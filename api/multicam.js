import './_report.js';   // errors go to Rollbar
import { videoQuality, maxResolution } from './_video-quality.js';
import crypto from 'crypto';
import { redisClient } from './_redis.js';
import { getWebSessionAuth } from './_venues.js';
import { listAllAssets } from './_verticals.js';
import { seenKey } from './camera-relay.js';
import { playbackPolicy } from './_signing.js';
import { canMulticam } from './_billing.js';

// Multi-camera edit: every long form of a session (same artist and date, filmed by several cameras at the
// same time) cut together into one full set, on the HQ audio from the DJ's console.
// The platform finds the recordings and queues the job; the venue's Mac (a™ for Mac, or relay/la-camera-relay.mjs)
// downloads them, lines each camera up with the HQ audio, cuts on the music's phrases, renders and
// uploads the edit back as the session's long form (camera "EDIT").
//   GET  ?artist=&date=                  what the session has and the edit's progress
//   POST { action:'start', artist, date } queue the edit

export const jobsKey = slug => `mc_jobs:${slug}`;     // hash: jobId → job
export const queueKey = slug => `mc_queue:${slug}`;   // list of jobIds waiting for the venue's Mac
const sessionKey = (slug, artist, date) => `mc_session:${slug}:${artist}|${date}`;
const SUB = ['AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB', 'EDIT'];

const ptOf = a => { try { const o = JSON.parse(String(a.passthrough || '')); return o && typeof o === 'object' ? o : null; } catch { return null; } };
const hasTrack = (a, type) => (a.tracks || []).some(t => t.type === type);
// When each part of a live recording was filmed: Mux joins the parts of a stream that reconnected into one
// file, so the edit needs every part's real start time to show all cameras at the same moment
const clockOf = a => {
  const segs = (a.recording_times || []).map(t => ({ start: Date.parse(t.started_at), dur: Number(t.duration) || 0, slate: t.type === 'slate' })).filter(t => t.start > 0 && t.dur > 0);
  // Filmed or recorded on an iPad or phone and uploaded after: the moment it started, sent with the upload
  const at = Number(ptOf(a)?.at);
  const start = segs.find(t => !t.slate)?.start || (at > 1.6e12 ? at : null) || (ptOf(a)?.start ? Date.parse(ptOf(a).start) : null);
  return { recStart: start || null, segs };
};

// When a recording ran, by the clock: [start, end] in ms (null when its start time isn't known)
const spanOf = x => {
  if (x.segs && x.segs.length) { const ok = x.segs.filter(t => !t.slate); if (ok.length) return [ok[0].start, Math.max(...ok.map(t => t.start + t.dur * 1000))]; }
  return x.recStart ? [x.recStart, x.recStart + (Number(x.duration) || 0) * 1000] : null;
};
const overlapMs = (a, b) => (a && b ? Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0])) : 0);

// The session's camera recordings and its HQ audio. Several takes can share an artist and a day (tests, a set
// recorded twice): the HQ audio is the one most cameras were filming during, and only the camera recordings
// filmed during it are its angles (taking the newest audio and every recording of the day left one angle that
// overlapped it, and dropped the rest). Without HQ audio: the largest group of recordings filmed at the same time.
export function sessionSources(assets, artist, date) {
  const ready = assets.filter(a => a.status === 'ready' && (a.playback_ids || [])[0]?.id && Number(a.duration) > 10);
  let cams = ready.filter(a => { const o = ptOf(a); return o && String(o.artist || '').toUpperCase().trim() === artist && o.date === date && !SUB.includes(String(o.camera || 'MASTER').toUpperCase()) && hasTrack(a, 'video'); })
    .map(a => ({ id: a.id, pid: a.playback_ids[0].id, camera: String(ptOf(a).camera || 'MASTER').toUpperCase(), duration: Number(a.duration),
      hasAudio: hasTrack(a, 'audio'), created: Number(a.created_at) || 0, ...clockOf(a) }));
  const audios = ready.filter(a => { const o = ptOf(a); return o ? String(o.artist || '').toUpperCase().trim() === artist && o.date === date && String(o.camera || '').toUpperCase() === 'AUDIO'
    : String(a.passthrough || '').trim().toUpperCase() === `${artist} // AUDIO`; })
    .map(a => ({ a, id: a.id, pid: a.playback_ids[0].id, duration: Number(a.duration), ...clockOf(a) }));
  const MIN = 10e3;   // filmed together for at least 10 s
  const during = ref => cams.filter(c => { const sc = spanOf(c); return !sc || !ref || overlapMs(sc, ref) >= MIN; });
  let audio = null;
  if (audios.length) {
    // The audio with the most cameras filmed during it; then the most time together; then the newest
    const scored = audios.map(x => { const r = spanOf(x); return { x, n: r ? cams.filter(c => overlapMs(spanOf(c), r) >= MIN).length : 0, t: r ? cams.reduce((t, c) => t + overlapMs(spanOf(c), r), 0) : 0 }; })
      .sort((p, q) => (ptOf(p.x.a)?.part ? 1 : 0) - (ptOf(q.x.a)?.part ? 1 : 0) || q.n - p.n || q.t - p.t || (ptOf(q.x.a) ? 1 : 0) - (ptOf(p.x.a) ? 1 : 0) || Number(q.x.a.created_at) - Number(p.x.a.created_at));
    audio = scored[0].x;
    if (scored[0].n) cams = during(spanOf(audio));
  } else if (cams.length > 1) {
    // No HQ audio: the camera recording that the most others were filming alongside, and those
    const best = cams.map(c => ({ c, n: cams.filter(o => o !== c && overlapMs(spanOf(o), spanOf(c)) >= MIN).length }))
      .sort((p, q) => q.n - p.n || q.c.created - p.c.created)[0];
    if (best.n) cams = during(spanOf(best.c));
  }
  // One recording per camera: a camera filmed twice in this window keeps its longest
  const per = new Map();
  for (const c of cams) { const k = c.camera; if (!per.has(k) || per.get(k).duration < c.duration) per.set(k, c); }
  cams = [...per.values()].sort((x, y) => (x.camera === 'MASTER' ? -1 : 0) - (y.camera === 'MASTER' ? -1 : 0) || x.camera.localeCompare(y.camera));
  const edits = ready.filter(a => { const o = ptOf(a); return o && String(o.artist || '').toUpperCase().trim() === artist && o.date === date && String(o.camera || '').toUpperCase() === 'EDIT'; })
    .sort((a, b) => Number(b.created_at) - Number(a.created_at));
  const edit = edits[0];
  // An edit a™ has uploaded that is still being processed (a long 4K edit takes a while): it's done, not failed
  const pending = assets.some(a => { const o = ptOf(a); return a.status === 'preparing' && o && String(o.artist || '').toUpperCase().trim() === artist && o.date === date
    && String(o.camera || '').toUpperCase() === 'EDIT' && (!edit || Number(a.created_at) > Number(edit.created_at)); });
  if (cams.length) { const m = cams.find(c => c.camera === 'MASTER') || cams[0]; cams.forEach(c => { c.main = c === m; }); }
  cams.forEach(c => { delete c.created; });
  return { cams, audio: audio ? { id: audio.id, pid: audio.pid, duration: audio.duration, recStart: audio.recStart, segs: audio.segs } : null, edit: edit ? { id: edit.id, pid: edit.playback_ids[0].id, accepted: ptOf(edit).accepted === true } : null, editPending: pending };
}

// Sessions filmed by two or more cameras, any quality (long forms of the same artist and date, and so the same
// session name): each recording is another angle of the same set. Newest first.
// A recording's quality as people say it (the session shows its lowest angle's)
const QUAL = ['SD', '720p', '1080p', '1440p', '4K'];
const qualityOf = a => { const t = String(a.resolution_tier || ''), m = String(a.max_stored_resolution || '');
  return t === '2160p' || m === 'UHD' ? '4K' : t === '1440p' ? '1440p' : t === '1080p' || m === 'FHD' ? '1080p' : t === '720p' || m === 'HD' ? '720p' : 'SD'; };
export function readySessions(assets, limit = 6) {
  const groups = new Map();
  for (const a of assets) {
    // Any quality: two or more angles of a set over a minute each (the bar says the quality)
    if (a.status !== 'ready' || !(a.playback_ids || [])[0]?.id || !(Number(a.duration) > 60) || !hasTrack(a, 'video')) continue;
    const o = ptOf(a); if (!o || !o.artist || !/^\d{4}-\d{2}-\d{2}$/.test(String(o.date || ''))) continue;
    const camera = String(o.camera || 'MASTER').toUpperCase();
    if (SUB.includes(camera)) continue;
    const artist = String(o.artist).toUpperCase().trim(), k = `${artist}|${o.date}`;
    const g = groups.get(k) || { artist, date: o.date, cameras: [], edit: false, at: 0, quality: '4K' };
    if (!g.cameras.includes(camera)) g.cameras.push(camera);
    if (QUAL.indexOf(qualityOf(a)) < QUAL.indexOf(g.quality)) g.quality = qualityOf(a);
    g.at = Math.max(g.at, Number(a.created_at) || 0);
    groups.set(k, g);
  }
  const editAssets = assets.filter(a => a.status === 'ready' && String(ptOf(a)?.camera || '').toUpperCase() === 'EDIT');
  const keyOf = a => `${String(ptOf(a).artist || '').toUpperCase().trim()}|${ptOf(a).date}`;
  const edits = new Set(editAssets.map(keyOf));
  // Accepted by the client (Accept the edit): from then on it's the session's long form, and leaves Camera Control
  const accepted = new Set(editAssets.filter(a => ptOf(a).accepted === true).map(keyOf));
  const decks = new Set(assets.filter(a => a.status === 'ready' && String(ptOf(a)?.camera || '').toUpperCase() === 'AUDIO')
    .map(a => `${String(ptOf(a).artist || '').toUpperCase().trim()}|${ptOf(a).date}`));
  return [...groups.entries()].filter(([, g]) => g.cameras.length >= 2)
    .map(([k, g]) => ({ ...g, edit: edits.has(k), accepted: accepted.has(k), decks: decks.has(k) }))
    .sort((x, y) => y.date.localeCompare(x.date) || y.at - x.at).slice(0, limit)
    .map(({ at, ...g }) => g);
}

// An edit the Mac stopped working on (a™ closed, the Mac asleep or offline). Some steps report nothing for a
// long time (downloading an 81-minute 4K camera), so while a™ is online the edit keeps running (up to 6 hours);
// once a™ is gone, 10 minutes without a report counts as failed and it can be started again. Only worked out
// when read, never saved: a™'s own report (done or failed) always has the last word.
const STALE_MS = 10 * 60e3, MAX_SILENT_MS = 6 * 3600e3;
export function settleStale(job, seen) {
  const silent = Date.now() - ((job && job.updatedAt) || 0), online = !!seen && Date.now() - seen.at < 120e3;
  // a™ 1.1.12+ says which edit it's on; older versions only that they're online
  const working = online && (typeof seen.editing === 'string' ? seen.editing === job?.id : true);
  if (job && job.status === 'running' && silent > STALE_MS && (!working || silent > MAX_SILENT_MS))
    Object.assign(job, { status: 'failed', stage: 'Failed', message: 'The Mac stopped working on the edit (a™ was closed, or the Mac went to sleep or offline). Start it again.' });
  return job;
}

// Camera priority (Camera Control): each recording's place in the account's camera order, 0 shown most.
// The main camera's recording is named MASTER; the others carry their camera's name.
async function rankSources(r, slug, cams) {
  let order = [];
  try { order = JSON.parse(await r.get(`cameras:${slug}`) || '[]').filter(c => c.kind !== 'audio'); } catch {}
  const name = c => String(c.name || '').toUpperCase().trim();
  const mainAt = Math.max(0, order.findIndex(c => c.main));
  // A camera kept in 4K on the venue's Mac: each part's real time (a reconnect's gap isn't in its picture), saved
  // when its 4K came in (api/mux-webhook.js), so the edit puts every part at its real moment
  const clocks = await Promise.all(cams.map(c => r.get(`k4_clock:${c.id}`).catch(() => null)));
  return cams.map((c, k) => {
    const i = c.camera === 'MASTER' ? mainAt : order.findIndex(o => name(o) === c.camera);
    let segs = null; try { segs = JSON.parse(clocks[k] || 'null'); } catch {}
    const clock = Array.isArray(segs) && segs.length ? { segs, recStart: segs[0].start } : {};
    return { ...c, ...clock, rank: i < 0 ? order.length : i };
  });
}

// Queues the edit for the venue's Mac. Without HQ audio from the console, the main camera's sound is the edit's
// sound; it's never saved as the session's HQ AUDIO (that only ever comes from the decks).
export const NOT_ON_PLAN = 'Upgrade plan for auto-live edit.';
export async function startMulticam(r, slug, auth, artist, date, src, { title = '', auto = false } = {}) {
  if (!await canMulticam(r, slug)) return { status: 403, error: NOT_ON_PLAN, notOnPlan: true };
  if (src.cams.length < 2) return { status: 400, error: 'A multi-camera edit needs at least two camera recordings of this session' };
  if (!src.audio && !src.cams.some(c => c.hasAudio)) return { status: 400, error: 'Upload the HQ audio from the DJ\'s console for this session first' };
  const prevId = await r.get(sessionKey(slug, artist, date));
  const seen = JSON.parse(await r.get(seenKey(slug)) || 'null');
  const prev = settleStale(prevId ? JSON.parse(await r.hGet(jobsKey(slug), prevId) || 'null') : null, seen);
  if (prev && !['done', 'failed'].includes(prev.status)) return { status: 409, error: 'The edit is already ' + prev.status };
  const upload = async (camera, extra) => {
    const up = await fetch('https://api.mux.com/video/v1/uploads', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ timeout: 604800, new_asset_settings: { playback_policy: playbackPolicy(), video_quality: await videoQuality(slug), passthrough: JSON.stringify({ artist, date, camera }), ...extra } }),
    }).then(x => x.json());
    if (!up?.data?.url) throw new Error('The upload could not be created: ' + (up?.error?.messages?.[0] || 'unknown'));
    return { id: up.data.id, url: up.data.url };
  };
  const job = { id: crypto.randomBytes(8).toString('hex'), slug, artist, date, title: String(title).slice(0, 80), auto, status: 'queued', stage: 'Waiting for the venue\'s Mac',
    pct: 0, createdAt: Date.now(), updatedAt: Date.now(), sources: await rankSources(r, slug, src.cams), audio: src.audio,
    upload: await upload('EDIT', { max_resolution_tier: await maxResolution(slug), name: `${artist} — ${date} · Multi-camera edit`, static_renditions: [{ resolution: 'highest' }] }),
    audioUpload: null };
  await r.hSet(jobsKey(slug), job.id, JSON.stringify(job));
  await r.set(sessionKey(slug, artist, date), job.id);
  await r.rPush(queueKey(slug), job.id);
  console.log('[multicam] queued', slug, artist, date, src.cams.length, 'cameras', src.audio ? 'HQ audio' : 'camera audio', auto ? '(automatic)' : '', job.id);
  return { job };
}

async function withRedis(fn) {
  const r = redisClient();
  await r.connect();
  try { return await fn(r); } finally { await r.quit().catch(() => {}); }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const session = getWebSessionAuth(req);
  if (!session?.muxAuth) return res.status(401).json({ error: 'Not signed in' });
  const slug = session.venueSlug;
  const body = req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : {};
  // Camera Control's Priority buttons: only whether the account has auto edits, without listing every recording
  if (req.method === 'GET' && req.query.allowed) {
    try { return res.status(200).json({ allowed: await withRedis(r => canMulticam(r, slug)) }); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }
  // Camera Control: the sessions ready for an auto edit (two or more camera recordings of the same session)
  if (req.method === 'GET' && !req.query.artist) {
    try {
      const assets = await listAllAssets(session.muxAuth);
      const groups = readySessions(assets);
      const out = await withRedis(async r => {
        const allowed = await canMulticam(r, slug);
        const meta = groups.length ? await r.hGetAll(`session_meta:${slug}`).catch(() => ({})) : {};
        const seen = JSON.parse(await r.get(seenKey(slug)) || 'null');
        return { allowed, sessions: await Promise.all(groups.map(async g => {
          const jobId = await r.get(sessionKey(slug, g.artist, g.date));
          const job = jobId ? settleStale(JSON.parse(await r.hGet(jobsKey(slug), jobId) || 'null'), seen) : null;
          let m = {}; try { m = JSON.parse(meta[`${g.artist}|${g.date}`] || '{}'); } catch {}
          return { ...g, title: m.title || '', job: job ? { status: job.status, pct: job.pct, stage: job.stage } : null };
        })) };
      });
      return res.status(200).json(out);
    } catch (e) {
      console.error('[multicam] list', slug, e.message);
      return res.status(500).json({ error: 'Could not check the sessions' });
    }
  }
  const artist = String((req.method === 'POST' ? body.artist : req.query.artist) || '').toUpperCase().trim().slice(0, 120);
  const date = String((req.method === 'POST' ? body.date : req.query.date) || '');
  if (!artist || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Choose a session' });

  try {
    const assets = await listAllAssets(session.muxAuth);
    const src = sessionSources(assets, artist, date);
    const out = await withRedis(async r => {
      const seen = JSON.parse(await r.get(seenKey(slug)) || 'null');
      const allowed = await canMulticam(r, slug);
      const relay = { online: !!seen && Date.now() - seen.at < 120e3, canRender: !!seen?.render, version: seen?.version || null };
      const jobId = await r.get(sessionKey(slug, artist, date));
      let job = jobId ? settleStale(JSON.parse(await r.hGet(jobsKey(slug), jobId) || 'null'), seen) : null;

      // The client accepts the finished edit: it becomes the session's long form (Upload Asset) and leaves the list
      if (req.method === 'POST' && body.action === 'accept') {
        if (session.member) return { error: 'Only the account can do this', status: 403 };
        if (!src.edit) return { error: 'There\u2019s no finished edit to accept yet', status: 404 };
        const a = assets.find(x => x.id === src.edit.id), o = ptOf(a) || {};
        const r2 = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(a.id)}`, { method: 'PATCH', headers: { Authorization: session.muxAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ passthrough: JSON.stringify({ ...o, accepted: true }) }), signal: AbortSignal.timeout(15000) });
        if (!r2.ok) return { error: 'Cloud Storage error (' + r2.status + ')', status: 502 };
        src.edit.accepted = true;
        console.log('[multicam] edit accepted', slug, artist, date, a.id);
      }
      if (req.method === 'POST' && body.action === 'start') {
        const started = await startMulticam(r, slug, session.muxAuth, artist, date, src, { title: body.title });
        if (started.error) return started;
        job = started.job;
      }
      return { relay, job, allowed };
    });
    if (out.error) return res.status(out.status).json({ error: out.error });
    const job = out.job ? { id: out.job.id, status: out.job.status, stage: out.job.stage, pct: out.job.pct, message: out.job.message || '', updatedAt: out.job.updatedAt, warnings: out.job.warnings || [] } : null;
    return res.status(200).json({ cameras: src.cams.map(c => ({ camera: c.camera, duration: c.duration, hasAudio: c.hasAudio, main: c.main })), audio: !!src.audio, edit: src.edit, editPending: !!src.editPending, relay: out.relay, job, allowed: out.allowed });
  } catch (e) {
    console.error('[multicam]', slug, e.message);
    return res.status(500).json({ error: 'Could not check this session' });
  }
}
