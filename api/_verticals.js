import { videoQuality } from './_video-quality.js';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import { bput as put, bdel as delBlob, blist as listBlobs, readUrl } from './_brandstore.js';
import { getVenuesConfig, getMuxAuthForVenue, appSecret } from './_venues.js';
import { planMaxClips } from './_billing.js';
import { muxUrl, playbackPolicy } from './_signing.js';

// Vertical clips: cut once from a session's full recording, cropped to 9:16 at 1080×1920, and kept as
// the originals ("ARTIST // SOCIAL // NN"). A watermark is put on copies of these, never on the
// originals, so the originals are never cut again.

export const muxReq = (auth, p, init = {}) => fetch('https://api.mux.com' + p, {
  ...init,
  headers: { Authorization: auth, 'Content-Type': 'application/json', ...(init.headers || {}) },
  signal: AbortSignal.timeout(15000),
}).then(async r => {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(body?.error?.messages?.[0] || `Video storage ${r.status}`); e.status = r.status; throw e; }
  return body.data;
});

export const SUB = /^(.+?) \/\/ (SOCIAL|SOCIALRAW) \/\/ (\d+)$/i;
// Any vertical-clip tag: "ARTIST // SOCIAL // NN", the older "ARTIST // SOCIAL", or JSON { artist, camera: 'SOCIAL' }
export function socialInfo(a) {
  const pt = String(a?.passthrough || '').trim();
  const m = SUB.exec(pt);
  if (m) return { artist: m[1].toUpperCase().trim(), n: Number(m[3]), hidden: m[2].toUpperCase() === 'SOCIALRAW' };
  const u = /^(.+?) \/\/ (SOCIAL|SOCIALRAW)$/i.exec(pt);
  if (u) return { artist: u[1].toUpperCase().trim(), n: null, hidden: u[2].toUpperCase() === 'SOCIALRAW' };
  try {
    const o = JSON.parse(pt);
    const cam = String(o?.camera || '').toUpperCase();
    if (o?.artist && (cam === 'SOCIAL' || cam === 'SOCIALRAW')) return { artist: String(o.artist).toUpperCase().trim(), n: Number(o.clip || o.n) || null, hidden: cam === 'SOCIALRAW' };
  } catch {}
  return null;
}
// Clip numbers: 1 to 60 are cut from the long form (the plan's clips per session); 61 to 99 are clips the
// client uploads (api/get-upload-url.js), which are never cut, re-cut or replaced
export const UPLOAD_CLIPS = { from: 61, to: 99 };
export const isUploadedClip = a => a?.meta?.creator_id === 'la-upload';
export const tagFor = (artist, n, hidden) => `${artist} // ${hidden ? 'SOCIALRAW' : 'SOCIAL'} // ${String(n).padStart(2, '0')}`;
export const originalsKey = slug => `v_orig:${slug}`;       // set: vertical originals
const jobsKey = slug => `v_jobs:${slug}`;                    // hash: new original → JSON { artist, n, blob, master }
const doneKey = masterId => `v_done:${masterId}`;           // hash: n → original's id (cut once)
const failKey = masterId => `v_fail:${masterId}`;
const failedKey = slug => `v_failed:${slug}`;               // hash: masterId:n → JSON { artist, n, at, error } (cleared when it's cut)
const readyKey = slug => `v_ready:${slug}`;                 // sorted set: originals that finished, by time
const host = u => { try { return new URL(u).hostname; } catch { return String(u || '').slice(0, 30); } };   // an address for the logs, without its signed part

// Vertical clips health for System Health: cutting now, failed (last 24 h) and finished (last 24 h)
export async function verticalsHealth(redis, slug) {
  const since = Date.now() - 86400e3;
  const [jobs, failed, done] = await Promise.all([
    redis.hLen(jobsKey(slug)),
    redis.hGetAll(failedKey(slug)),
    redis.zCount(readyKey(slug), since, '+inf'),
  ]);
  const recent = Object.values(failed).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(f => f && f.at > since);
  await redis.zRemRangeByScore(readyKey(slug), '-inf', since - 7 * 86400e3).catch(() => {});
  return { processing: jobs, failed: recent.length, failedArtists: [...new Set(recent.map(f => f.artist))], done };
}           // hash: n → failed attempts (no endless retries)

// The times the clips are cut at (same as the upload pipeline always used)
export function clipTimes(duration, want = 5) {
  const count = Math.min(Math.floor(duration / 30), Math.max(1, want));
  if (count < 1) return [];
  const seg = Math.min(45, duration / count);
  const gap = (duration - seg * count) / (count + 1);
  return Array.from({ length: count }, (_, i) => { const start = gap * (i + 1) + seg * i; return { n: i + 1, start, end: Math.min(start + seg, duration) }; });
}

export async function listAllAssets(auth) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await muxReq(auth, `/video/v1/assets?limit=100&page=${page}`);
    out.push(...(batch || []));
    if (!batch || batch.length < 100) break;
  }
  return out;
}

// The full recordings of an artist, oldest first
export function artistMasters(assets, artist) {
  const masterOf = a => {
    const pt = String(a.passthrough || '').trim();
    if (pt.toUpperCase() === artist) return true;
    try { const o = JSON.parse(pt); return o && String(o.artist || '').toUpperCase().trim() === artist && !['AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB'].includes(String(o.camera || '').toUpperCase()); } catch { return false; }
  };
  return assets.filter(a => masterOf(a) && Number(a.duration) > 10).sort((a, b) => Number(a.created_at) - Number(b.created_at));
}
// The recording a clip belongs to: the one it was cut from (meta.external_id), else that of the clip it was
// copied from (a watermarked copy). A clip that names its recording never moves to another session: if that
// recording was deleted, the clip belongs to none. Only old clips that name nothing go to the newest recording before them.
export function clipOwner(a, byId, masters, depth = 0) {
  const ext = a?.meta?.external_id;
  if (ext && masters.some(m => m.id === ext)) return ext;
  const src = a?.source_asset_id && byId.get(a.source_asset_id);
  if (src && depth < 5) {
    if (masters.some(m => m.id === src.id)) return src.id;
    if (socialInfo(src)) return clipOwner(src, byId, masters, depth + 1);
  }
  if (ext || a?.source_asset_id) return null;
  let owner = null;
  for (const m of masters) if (Number(m.created_at) <= Number(a.created_at)) owner = m.id;
  return owner;
}

// The session's full recording and its clips by number
export function sessionClips(assets, artist, date) {
  const masterOf = a => {
    const pt = String(a.passthrough || '').trim();
    if (pt.toUpperCase() === artist) return true;
    try { const o = JSON.parse(pt); return o && String(o.artist || '').toUpperCase().trim() === artist && !['AUDIO', 'SOCIAL', 'THUMB'].includes(String(o.camera || '').toUpperCase()); } catch { return false; }
  };
  const day = a => new Date(Number(a.created_at) * 1000).toISOString().slice(0, 10);
  const masters = assets.filter(a => a.status === 'ready' && masterOf(a) && Number(a.duration) > 10)
    .sort((a, b) => Number(b.created_at) - Number(a.created_at));
  // The session's own date (set at upload) first, then the upload day
  const dateOf = a => { try { const o = JSON.parse(a.passthrough); if (o?.date) return String(o.date); } catch {} return null; };
  const master = masters.find(a => dateOf(a) === date) || masters.find(a => !dateOf(a) && day(a) === date) || masters.find(a => day(a) === date) || null;
  const shown = new Map(), hidden = new Map();
  if (!master) return { master, shown, hidden };
  const byId = new Map(assets.map(a => [a.id, a]));
  const all = artistMasters(assets, artist);
  for (const a of assets) {
    const m = SUB.exec(String(a.passthrough || '').trim());
    if (!m || m[1].toUpperCase() !== artist) continue;
    if (clipOwner(a, byId, all) !== master.id) continue;
    const n = Number(m[3]);
    if (m[2].toUpperCase() === 'SOCIAL') shown.set(n, a);
    else hidden.set(n, [...(hidden.get(n) || []), a]);
  }
  return { master, shown, hidden };
}

export const videoSize = a => { const t = (a?.tracks || []).find(x => x.type === 'video'); return t ? [Number(t.max_width) || 0, Number(t.max_height) || 0] : [0, 0]; };

// ── Signed requests between our own functions ──
const secret = appSecret;
export function signJob(job) {
  const data = Buffer.from(JSON.stringify({ ...job, exp: Date.now() + 10 * 60e3 })).toString('base64url');
  return data + '.' + crypto.createHmac('sha256', secret()).update(data).digest('base64url');
}
export function verifyJob(token) {
  const [data, sig] = String(token || '').split('.');
  if (!data || !sig) return null;
  const want = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try { const job = JSON.parse(Buffer.from(data, 'base64url').toString()); return job.exp > Date.now() ? job : null; } catch { return null; }
}

export function venueAuth(slug) {
  const cfg = getVenuesConfig()[slug];
  return cfg ? getMuxAuthForVenue({ slug, ...cfg }) : null;
}

// The venue whose Cloud Storage holds this asset (for webhook events, which don't say)
// null when no venue holds it; { gone: true } when every venue answered "not found" (already deleted)
// hint: the accounts the event's signature belongs to (api/mux-webhook.js), asked first, so it's normally one
// question, not one per client. Otherwise every account is asked, 16 at a time (one at a time, 500 clients took
// longer than the webhook may run); the first in account order that holds it is the one, as before.
export async function venueForAsset(assetId, hint = []) {
  const all = Object.keys(getVenuesConfig());
  const first = [...new Set(hint)].filter(s => all.includes(s)), rest = all.filter(s => !first.includes(s));
  let gone = true;
  const ask = async slug => {
    const auth = venueAuth(slug);
    if (!auth) return null;
    const a = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(assetId)}`).catch(e => { if (e.status !== 404) gone = false; return null; });
    return a ? { slug, auth, asset: a } : null;
  };
  for (const slug of first) { const f = await ask(slug); if (f) return f; }
  for (let i = 0; i < rest.length; i += 16) {
    const f = (await Promise.all(rest.slice(i, i + 16).map(ask))).find(Boolean);
    if (f) return f;
  }
  return gone ? { gone: true } : null;
}

// Decks audio: has the recording's sound copied out as an audio-only recording (api/watermark-clips.js)
export async function startAudioOnly(slug, asset, origin = 'https://local-assets.com') {
  const pid = asset.playback_ids?.[0]?.id;
  if (!pid) return;
  // The copy keeps when the decks' first second was recorded, to line it up with the cameras
  let passthrough = asset.passthrough;
  try { const o = JSON.parse(passthrough); const at = Date.parse(asset.recording_times?.[0]?.started_at || ''); if (o && !o.at && at) passthrough = JSON.stringify({ ...o, at }); } catch {}
  await fetch(`${origin}/api/watermark-clips`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ action: 'audioOnly', job: signJob({ kind: 'audio-only', slug, assetId: asset.id, pid, passthrough }) }) });
}

// Starts one cutting job per clip that hasn't been cut yet; each runs in its own function
export async function startVerticals(redis, slug, master, artist, origin, retry = false, count = null) {
  if (!count) count = await planMaxClips(redis, slug);
  // Automatic starts (Mux webhook or the upload's intake) happen once per recording
  if (!retry && !(await redis.set(`v_auto:${master.id}`, '1', { NX: true, EX: 90 * 86400 }))) return 0;
  if (retry) {   // pressed by hand: try failed clips again
    await redis.del(failKey(master.id));
    const f = await redis.hKeys(failedKey(slug));
    for (const k of f) if (k.startsWith(master.id + ':')) await redis.hDel(failedKey(slug), k);
  }
  const pid = (master.playback_ids || [])[0]?.id;
  if (!pid) throw new Error('The full recording has no playback ID yet');
  if (retry) {
    // Clips already cut that no longer exist (deleted or failed) are cut again
    const done = await redis.hGetAll(doneKey(master.id));
    const masterHasSound = (master.tracks || []).some(t => t.type === 'audio');
    for (const [n, id] of Object.entries(done)) {
      const a = await muxReq(venueAuth(slug), `/video/v1/assets/${encodeURIComponent(id)}`).catch(() => null);
      const silent = a?.status === 'ready' && masterHasSound && !(a.tracks || []).some(t => t.type === 'audio');
      if (!a || a.status === 'errored' || silent) {
        await redis.hDel(doneKey(master.id), n);
        // A clip cut without sound is replaced by the new cut once that's ready
        if (silent) await redis.sRem(originalsKey(slug), id);
      }
    }
  }
  const done = await redis.hGetAll(doneKey(master.id));
  const fails = await redis.hGetAll(failKey(master.id));
  // A clip that failed twice isn't retried automatically
  const todo = clipTimes(Number(master.duration), count).filter(t => !done[t.n] && Number(fails[t.n] || 0) < 2);
  await Promise.all(todo.map(t => fetch(`${origin}/api/vertical-clips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cut', job: signJob({ slug, masterId: master.id, pid, artist, n: t.n, start: t.start, end: t.end }) }),
    signal: AbortSignal.timeout(20000),
  }).catch(e => console.error('[verticals] start', t.n, e.message))));
  return todo.length;
}

// Clips cut at moments picked by hand (seconds into the recording). A clip a moment replaces stops being an
// original, so finishVerticals deletes it once the new cut is ready.
// Each moment becomes a clip: first in the places that have no clip (one was deleted), then in place of the
// session's clips in order. taken: the clip numbers the session shows now; cap: the plan's clips per session.
export async function startMoments(redis, slug, master, artist, origin, moments, taken = [], cap = moments.length) {
  const pid = (master.playback_ids || [])[0]?.id;
  if (!pid) throw new Error('The full recording has no playback ID yet');
  const dur = Number(master.duration) || 0;
  const seg = Math.min(45, dur);
  const done = await redis.hGetAll(doneKey(master.id));
  const have = new Set(taken.map(Number).filter(n => n < UPLOAD_CLIPS.from));   // uploaded clips stay as they are
  const limit = Math.max(cap, moments.length);
  const slots = [];
  for (let n = 1; n <= limit; n++) if (!have.has(n)) slots.push(n);
  [...have].sort((a, b) => a - b).forEach(n => slots.push(n));
  const jobs = moments.map((t, i) => {
    const start = Math.max(0, Math.min(Number(t) || 0, dur - seg));
    return { n: slots[i] || i + 1, start, end: Math.min(start + seg, dur) };
  });
  for (const j of jobs) {
    const old = done[j.n];
    if (old) await redis.sRem(originalsKey(slug), old);
    await redis.hDel(doneKey(master.id), String(j.n));
    await redis.hDel(failKey(master.id), String(j.n));
    await redis.hDel(failedKey(slug), `${master.id}:${j.n}`);
  }
  await Promise.all(jobs.map(t => fetch(`${origin}/api/vertical-clips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cut', job: signJob({ slug, masterId: master.id, pid, artist, n: t.n, start: t.start, end: t.end }) }),
    signal: AbortSignal.timeout(20000),
  }).catch(e => console.error('[verticals] moment', t.n, e.message))));
  return jobs.length;
}

// The best video rendition and the separate sound rendition of an HLS stream (absolute URLs)
async function streamParts(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('playlist ' + r.status);
  const text = await r.text();
  console.log('[verticals] playlist', text.split(/\r?\n/).filter(l => /^#EXT-X-(MEDIA|STREAM-INF)/.test(l)).slice(0, 6).join(' | ').slice(0, 900));
  const abs = u => new URL(u, url).href;
  const lines = text.split(/\r?\n/);
  const audioLine = lines.find(l => /^#EXT-X-MEDIA:.*TYPE=AUDIO/.test(l) && /URI="/.test(l));
  const audio = audioLine ? abs(/URI="([^"]+)"/.exec(audioLine)[1]) : null;
  let best = null, bw = -1, size = null;
  lines.forEach((l, i) => {
    if (!l.startsWith('#EXT-X-STREAM-INF')) return;
    const b = Number((/BANDWIDTH=(\d+)/.exec(l) || [])[1] || 0);
    const u = lines.slice(i + 1).find(x => x && !x.startsWith('#'));
    const res = /RESOLUTION=(\d+)x(\d+)/.exec(l);
    if (u && b > bw) { bw = b; best = abs(u); size = res ? [Number(res[1]), Number(res[2])] : null; }
  });
  return { video: best, audio, size };   // size: the picture's real width and height in that rendition
}

// The session's HQ AUDIO ("ARTIST // AUDIO", or { artist, camera: 'AUDIO' }): the one dated like the recording,
// else the one uploaded after this recording and before the artist's next one
export async function sessionAudio(auth, job) {
  const assets = await listAllAssets(auth);
  const master = assets.find(a => a.id === job.masterId);
  if (!master) return null;
  const info = a => {
    const pt = String(a.passthrough || '').trim();
    if (pt.toUpperCase() === `${job.artist} // AUDIO`) return {};
    try { const o = JSON.parse(pt); if (String(o?.artist || '').toUpperCase().trim() === job.artist && String(o.camera || '').toUpperCase() === 'AUDIO') return o; } catch {}
    return null;
  };
  const day = a => new Date(Number(a.created_at) * 1000).toISOString().slice(0, 10);
  let mdate = day(master); try { const o = JSON.parse(master.passthrough); if (o?.date) mdate = o.date; } catch {}
  const later = assets.filter(a => a.id !== master.id && Number(a.created_at) > Number(master.created_at) && Number(a.duration) > 10
    && !String(a.passthrough || '').includes(' // ') && (() => { try { const o = JSON.parse(a.passthrough); return String(o?.artist || '').toUpperCase().trim() === job.artist && !['AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB'].includes(String(o.camera || '').toUpperCase()); } catch { return String(a.passthrough || '').trim().toUpperCase() === job.artist; } })())
    .sort((a, b) => Number(a.created_at) - Number(b.created_at))[0];
  // The decks of both artists (no part) before one B2B artist's own decks
  const audios = assets.filter(a => a.status === 'ready' && (a.playback_ids || [])[0]?.id && info(a))
    .sort((a, b) => (info(a).part ? 1 : 0) - (info(b).part ? 1 : 0) || Number(b.created_at) - Number(a.created_at));
  const pick = audios.find(a => info(a).date === mdate)
    || audios.find(a => Number(a.created_at) >= Number(master.created_at) && (!later || Number(a.created_at) < Number(later.created_at)));
  if (!pick) return null;
  // The decks and the camera are recorded separately and start at different moments: the sound for a moment
  // of the picture is that much further on (or back) in the decks' recording. Both note when their first
  // second was filmed ("at"); without it, sets cut by the calendar both start at the set's time, and older
  // single recordings fall back to when Mux made them.
  let mo = {}; try { mo = JSON.parse(master.passthrough) || {}; } catch {}
  const ao = info(pick) || {};
  const vAt = Number(mo.at) || Date.parse(master.recording_times?.[0]?.started_at || '') || (mo.start ? Date.parse(mo.start) : 0);
  const aAt = Number(ao.at) || (ao.start ? Date.parse(ao.start) : 0);
  // Without them: stopping the session ends both recordings at the same moment (they start whenever each
  // stream connected), so they're lined up by their ends: the decks' sound is ahead by the difference in length
  const dA = Number(pick.duration) || 0, dV = Number(master.duration) || 0;
  const byEnd = dA && dV && Math.abs(dA - dV) < 1800 ? dA - dV : 0;
  const offset = vAt && aAt ? (vAt - aAt) / 1000 : byEnd;
  return { id: pick.id, pid: pick.playback_ids[0].id, dur: dA, offset, timed: !!(vAt && aAt), byEnd: !(vAt && aAt) && !!byEnd };
}

// Whether a file has sound you can hear: a sound stream that isn't silence. A camera streaming with its
// microphone off still sends a sound track, all silence (−91 dB), and clips cut from it came out mute.
function hasAudio(file) {
  return new Promise(resolve => {
    const ff = spawn(ffmpegPath, ['-hide_banner', '-i', file, '-map', '0:a:0?', '-af', 'volumedetect', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr.on('data', d => { err += d; });
    ff.on('error', () => resolve(false));
    ff.on('close', () => {
      if (!/Stream #\S+.*Audio:/.test(err)) return resolve(false);
      const max = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(err);
      resolve(!max || (max[1] !== '-inf' && Number(max[1]) > -60));
    });
  });
}

export function run(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr.on('data', d => { err = (err + d).slice(-2000); });
    ff.on('error', reject);
    ff.on('close', code => { if (err.trim()) console.log('[verticals] ffmpeg said:', err.trim().slice(-600)); code === 0 ? resolve() : reject(new Error('ffmpeg: ' + err.trim().split('\n').pop())); });
  });
}

// The picture inside black bars, as a crop filter, for a portrait frame holding a landscape picture only
// (a dark club scene in an ordinary landscape recording is never cropped); null otherwise or if unreadable
export function barsCrop(url) {
  return new Promise(resolve => {
    const ff = spawn(ffmpegPath, ['-hide_banner', '-t', '4', '-i', url, '-map', '0:v:0', '-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const stop = setTimeout(() => ff.kill('SIGKILL'), 30e3);
    ff.stderr.on('data', d => { err = (err + d).slice(-20000); });
    ff.on('error', () => { clearTimeout(stop); resolve(null); });
    ff.on('close', () => {
      clearTimeout(stop);
      const size = /Video: .*?, (\d{2,5})x(\d{2,5})/.exec(err), crops = [...err.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
      if (!size || !crops.length) return resolve(null);
      const [w, h] = [+size[1], +size[2]], c = crops[crops.length - 1].slice(1).map(Number);
      resolve(h > w && c[0] >= c[1] && c[1] < h * 0.85 ? `crop=${c[0]}:${c[1]}:${c[2]}:${c[3]}` : null);
    });
  });
}

// The account's colour look (Brand Kit → Colour looks, chosen with Use as LUT) is applied to every vertical clip,
// so all clips have the same grade. Downloaded for the cut; none chosen → the clip keeps its own colours.
async function colourLook(redis, slug) {
  try {
    // The look chosen with "Use as LUT" in Brand Kit; none chosen → no grade
    const chosen = await redis.get(`brand_lut:${slug}`);
    if (!chosen) return null;
    const { blobs } = await listBlobs({ prefix: `brand/${slug}/`, limit: 1000 });
    const cube = blobs.find(b => b.url === chosen && /\.cube$/i.test(b.pathname));
    if (!cube) return null;
    const r = await fetch(await readUrl(cube.url), { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const file = path.join(os.tmpdir(), `look-${String(slug).replace(/[^A-Za-z0-9-]/g, '')}-${Date.now()}.cube`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    return file;
  } catch (e) { console.error('[verticals] colour look', e.message); return null; }
}

// The clips' sound at the level Reels, TikTok and Shorts play everything at (-14 LUFS, peaks under -1.5 dB): a louder
// mix is only turned down by the app (and squashed), a quieter one sounds weak next to the posts around it
const SOCIAL_AF = 'aresample=async=1000:first_pts=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000';
// Cuts one vertical original: 9:16 centre crop of the full recording, 1080×1920, 30fps (with the venue's colour look)
export async function cutVertical(redis, auth, job) {
  const lock = `v_lock:${job.masterId}:${job.n}`;
  if (!(await redis.set(lock, '1', { NX: true, EX: 900 }))) return { skipped: 'already cutting' };
  if (await redis.hGet(doneKey(job.masterId), String(job.n))) return { skipped: 'already cut' };
  const out = path.join(os.tmpdir(), `v-${job.masterId}-${job.n}-${Date.now()}.mp4`);
  try {
    // Read only the part to cut: Mux instant clipping serves just that stretch of the recording, so the cutter
    // never has to jump into the middle of the stream (which fails on recordings stored as fMP4).
    // If that comes out empty, fall back to the downloadable MP4 when it exists.
    const len = Math.max(1, job.end - job.start);
    const look = await colourLook(redis, job.slug);
    if (look) setTimeout(() => fs.rm(look, { force: true }, () => {}), 600e3);
    const tail = ['-vf', 'crop=trunc(ih*9/16/2)*2:ih,scale=1080:1920:flags=lanczos,setsar=1,fps=30' + (look ? ',lut3d=file=' + look : ''),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-af', SOCIAL_AF, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', out];
    const encode = ['-map', '0:v:0', '-map', '0:a:0?', ...tail];
    const sizeOf = () => (fs.existsSync(out) ? fs.statSync(out).size : 0);
    // Mux keeps the sound as its own track in the stream, so the best picture and the sound are read as two inputs
    const clipUrl = await muxUrl(redis, auth, `https://stream.mux.com/${job.pid}.m3u8?rendition_order=desc&asset_start_time=${Math.floor(job.start)}&asset_end_time=${Math.ceil(job.end)}`);
    const { video, audio } = await streamParts(clipUrl).catch(e => { console.error('[verticals] playlist', e.message); return {}; });
    // Picture and sound are read side by side over the network: deep queues so neither waits on the other
    const q = ['-thread_queue_size', '4096'];
    // A landscape picture sent inside a tall frame (a camera in a portrait mode: black bars above and below)
    // loses its bars first, or the 9:16 crop kept them and the clip came out as a letterboxed strip
    const bars = await barsCrop(video || clipUrl);
    if (bars) { tail[1] = bars + ',' + tail[1]; console.log('[verticals] black bars cropped', job.n, bars); }
    const inputs = video && audio ? [...q, '-i', video, ...q, '-i', audio] : [...q, '-i', clipUrl];
    const maps = video && audio ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', '-map', '0:a:0?'];
    await run(['-hide_banner', '-loglevel', 'warning', '-y', ...inputs, '-t', String(len), ...maps, ...tail])
      .catch(e => console.error('[verticals] instant clip', e.message));
    // The sound is always the decks' when the session has them: its HQ AUDIO, the same stretch of the set. A
    // camera's own microphone hears the room (crowd, talk, the speakers' boom), never the mix itself.
    // Kept only when there's no decks recording, or adding it failed.
    // Empty, or silent with no HQ AUDIO: cut again from the downloadable MP4, which carries picture and sound together.
    let silent = sizeOf() >= 200 * 1024 && !(await hasAudio(out));
    if (silent) console.warn('[verticals] no sound in the stream cut', job.n, 'video', host(video || clipUrl), 'audio', audio ? host(audio) : 'none');   // handled below: a warning, and only the host (the address is signed)
    if (sizeOf() >= 200 * 1024) {
      const hq = await sessionAudio(auth, job).catch(e => { console.error('[verticals] hq audio lookup', e.message); return null; });
      if (hq) {
        const keep = out + '.silent.mp4';
        fs.renameSync(out, keep);
        // The same moment in the decks' recording: Mux clips to whole seconds and to its segments, so the exact
        // start is a seek inside a stretch read from a little earlier
        const aStart = Math.max(0, job.start + (hq.offset || 0)), from = Math.max(0, Math.floor(aStart) - 6);
        // The decks may have started later or stopped sooner than the camera: past the end of their recording
        // there's no sound to add (asking Mux for that stretch is refused with 400), so the clip keeps its own
        const aEnd = hq.dur ? Math.min(Math.ceil(aStart + len + 2), Math.floor(hq.dur)) : Math.ceil(aStart + len + 2);
        if (aEnd - aStart < Math.min(len, 5)) {
          console.log('[verticals] hq audio', job.n, 'skipped: the decks weren\'t recording at this moment (from', aStart.toFixed(0) + 's of', Math.round(hq.dur) + 's)');   // the silent cut is put back just below
        } else {
          // From the decks' stream; when that gives no sound (its pieces come back cut short), from the decks'
          // downloadable audio file instead
          const sources = [
            ['-ss', (aStart - from).toFixed(3), '-i', await muxUrl(redis, auth, `https://stream.mux.com/${hq.pid}.m3u8?asset_start_time=${from}&asset_end_time=${aEnd}`)],
            ['-ss', aStart.toFixed(3), '-i', await muxUrl(redis, auth, `https://stream.mux.com/${hq.pid}/audio.m4a`)],
          ];
          for (let i = 0; i < sources.length; i++) {
            await run(['-hide_banner', '-loglevel', 'warning', '-y', '-i', keep, ...sources[i],
              '-t', String(len), '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-af', SOCIAL_AF, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', out])
              .catch(e => console.warn('[verticals] hq audio', i ? 'file' : 'stream', e.message));
            if (sizeOf() >= 200 * 1024 && await hasAudio(out)) { if (i) console.log('[verticals] hq audio', job.n, 'taken from the decks\' audio file'); break; }
          }
        }
        const ok = sizeOf() >= 200 * 1024 && await hasAudio(out);
        console.log('[verticals] hq audio', job.n, hq.id, ok ? 'added' : 'failed', 'offset', (hq.offset || 0).toFixed(2) + 's', hq.timed ? '' : hq.byEnd ? '(lined up by their ends)' : '(no start times)');
        if (ok) { silent = false; fs.rm(keep, { force: true }, () => {}); } else fs.renameSync(keep, out);
      }
    }
    if (sizeOf() < 200 * 1024 || silent) {
      const keep = out + '.silent.mp4';
      if (silent) fs.renameSync(out, keep);
      await run(['-hide_banner', '-loglevel', 'warning', '-y',
        '-ss', String(job.start), '-t', String(len), '-i', await muxUrl(redis, auth, `https://stream.mux.com/${job.pid}/highest.mp4`), ...encode])
        .catch(e => console.warn('[verticals] mp4 fallback', e.message));   // optional: most recordings have no MP4 copy (404)
      const ok = sizeOf() >= 200 * 1024 && await hasAudio(out);
      console.log('[verticals] mp4 fallback', job.n, ok ? 'with sound' : 'failed');
      if (silent && !ok) fs.renameSync(keep, out);   // keep the stream cut rather than nothing
      else fs.rm(keep, { force: true }, () => {});
    }
    // A cut that came out empty (stream not readable) is an error, not a clip
    const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
    console.log('[verticals] cut', job.slug, job.artist, job.n, Math.round(size / 1024) + ' KB');
    if (size < 200 * 1024) throw new Error(`The cut came out empty (${size} bytes): the 4K long form couldn't be read`);
    const blob = await put(`watermarks/${job.slug}/vertical-${crypto.randomBytes(6).toString('hex')}.mp4`, fs.readFileSync(out),
      { access: 'public', contentType: 'video/mp4', addRandomSuffix: false, multipart: size > 50 * 1024 * 1024 });
    // Hidden until it's ready; then it takes the clip's place (finishVerticals)
    const asset = await muxReq(auth, '/video/v1/assets', {
      method: 'POST',
      body: JSON.stringify({
        input: [{ url: blob.url }],
        playback_policy: playbackPolicy(), video_quality: await videoQuality(job.slug),
        passthrough: tagFor(job.artist, job.n, true),
        meta: { external_id: job.masterId },
        static_renditions: [{ resolution: 'highest' }],
      }),
    });
    await redis.hSet(doneKey(job.masterId), String(job.n), asset.id);
    await redis.hDel(failedKey(job.slug), `${job.masterId}:${job.n}`);
    await redis.sAdd(originalsKey(job.slug), asset.id);
    await redis.hSet(jobsKey(job.slug), asset.id, JSON.stringify({ artist: job.artist, n: job.n, blob: blob.url, master: job.masterId, at: Date.now() }));
    return { id: asset.id };
  } catch (e) {
    await redis.hIncrBy(failKey(job.masterId), String(job.n), 1).catch(() => {});
    await redis.hSet(failedKey(job.slug), `${job.masterId}:${job.n}`, JSON.stringify({ artist: job.artist, n: job.n, at: Date.now(), error: e.message.slice(0, 200) })).catch(() => {});
    throw e;
  } finally {
    fs.rm(out, { force: true }, () => {});
    await redis.del(lock).catch(() => {});
  }
}

// New originals that finished processing take their clip's place; what they replace is deleted
// (horizontal clips from before, and watermarked copies). Returns how many are still processing.
export async function finishVerticals(redis, slug, auth, assets) {
  const jobs = await redis.hGetAll(jobsKey(slug));
  if (!Object.keys(jobs).length) return { pending: 0, done: 0 };
  const byId = new Map(assets.map(a => [a.id, a]));
  const originals = new Set(await redis.sMembers(originalsKey(slug)));
  let pending = 0, done = 0;
  for (const [id, raw] of Object.entries(jobs)) {
    let job; try { job = JSON.parse(raw); } catch { await redis.hDel(jobsKey(slug), id); continue; }
    const a = byId.get(id);
    // Not listed yet, or still processing
    if ((!a && Date.now() - (job.at || 0) < 3600e3) || (a && a.status !== 'ready' && a.status !== 'errored')) { pending++; continue; }
    if (a?.status === 'ready') {
      const master = byId.get(job.master);
      // The last original of this recording to finish also clears out clips in the older tag formats
      const lastOfMaster = !Object.entries(jobs).some(([oid, r]) => oid !== id && String(r).includes(`"master":"${job.master}"`));
      for (const other of assets) {
        const info = socialInfo(other);
        if (!info || other.id === id || info.artist !== job.artist) continue;
        if (info.n !== job.n && !(info.n === null && lastOfMaster)) continue;
        if (master && Number(other.created_at) < Number(master.created_at)) continue;
        if (originals.has(other.id)) continue;
        // Only versions of this recording's clip (never another session's clips or their watermarked copies)
        if (clipOwner(other, byId, artistMasters(assets, job.artist)) !== job.master) continue;
        await muxReq(auth, `/video/v1/assets/${encodeURIComponent(other.id)}`, { method: 'DELETE' }).catch(() => {});
      }
      await muxReq(auth, `/video/v1/assets/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ passthrough: tagFor(job.artist, job.n) }) });
      await redis.zAdd(readyKey(slug), { score: Date.now(), value: id }).catch(() => {});
      done++;
    } else {
      // Failed or gone: drop it (it only takes up room), allow one more try
      console.error('[verticals] processing failed', slug, job.artist, job.n, id, JSON.stringify(a?.errors || 'not found'));
      if (a) await muxReq(auth, `/video/v1/assets/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      await redis.hDel(doneKey(job.master), String(job.n));
      await redis.hIncrBy(failKey(job.master), String(job.n), 1);
      await redis.sRem(originalsKey(slug), id);
    }
    if (job.blob) await delBlob(job.blob).catch(() => {});
    await redis.hDel(jobsKey(slug), id);
  }
  return { pending, done };
}

// Uploads waiting for their recording to be ready; each starts its vertical clips once (from api/pipeline-trigger.js)
export const intakeKey = slug => `v_intake:${slug}`;
export async function processIntakes(redis, slug, auth, origin) {
  const pending = await redis.hGetAll(intakeKey(slug));
  let started = 0;
  for (const [uploadId, raw] of Object.entries(pending)) {
    let it = {}; try { it = JSON.parse(raw); } catch {}
    if (Date.now() - Number(it.at || 0) > 2 * 86400e3) { await redis.hDel(intakeKey(slug), uploadId); continue; }
    const up = await muxReq(auth, `/video/v1/uploads/${encodeURIComponent(uploadId)}`).catch(() => null);
    if (!up?.asset_id) { if (up?.status === 'errored' || up?.status === 'cancelled') await redis.hDel(intakeKey(slug), uploadId); continue; }
    const a = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(up.asset_id)}`).catch(() => null);
    if (!a || a.status === 'errored') { await redis.hDel(intakeKey(slug), uploadId); continue; }
    if (a.status !== 'ready' || !(a.playback_ids || [])[0]?.id || !(Number(a.duration) > 10)) continue;
    await redis.hDel(intakeKey(slug), uploadId);
    started += await startVerticals(redis, slug, a, String(it.artist || '').toUpperCase().trim(), origin);
  }
  return started;
}

// The loudest point of a stretch of sound (dB), from its playlist; null if it can't be read (a live playlist: from
// its live edge; api/_stream-health.js)
export function maxVolume(url, seconds = 20) {
  return new Promise(resolve => {
    const ff = spawn(ffmpegPath, ['-hide_banner', '-t', String(seconds), '-i', url, '-map', '0:a:0?', '-af', 'volumedetect', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const kill = setTimeout(() => ff.kill('SIGKILL'), 45000);
    ff.stderr.on('data', d => { err += d; });
    ff.on('error', () => { clearTimeout(kill); resolve(null); });
    ff.on('close', () => { clearTimeout(kill); const m = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(err); resolve(m ? (m[1] === '-inf' ? -Infinity : Number(m[1])) : null); });
  });
}

// A long form whose camera sent no sound (its microphone off: silence all through) plays with the session's
// decks recording instead, lined up with the picture. { silent, audio: { pid, offset } }: the player plays the
// decks' sound offset seconds ahead of the picture's time. Kept per playback ID for a week once decided.
export async function longFormSound(redis, auth, pid, slug = null) {
  const key = `lf_sound2:${pid}`;
  const cached = await redis.get(key).catch(() => null);
  if (cached) return JSON.parse(cached);
  const ref = await muxReq(auth, `/video/v1/playback-ids/${encodeURIComponent(pid)}`).catch(() => null);
  const assetId = ref?.object?.type === 'asset' ? ref.object.id : null;
  if (!assetId) return { silent: false, notHere: true };   // another account's video
  const asset = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(assetId)}`).catch(() => null);
  if (!asset || asset.status !== 'ready' || !(asset.tracks || []).some(t => t.type === 'video')) return { silent: false };
  // Three stretches of the set (a quarter, half and three quarters in): any sound you can hear and it plays as it is
  let silent = !(asset.tracks || []).some(t => t.type === 'audio');
  if (!silent) {
    const dur = Number(asset.duration) || 0, heard = [];
    for (const f of dur > 90 ? [0.25, 0.5, 0.75] : [0]) {
      const t = Math.floor(dur * f);
      const clip = await muxUrl(redis, auth, `https://stream.mux.com/${pid}.m3u8?asset_start_time=${t}&asset_end_time=${t + 20}`);
      const { audio } = await streamParts(clip).catch(() => ({}));
      heard.push(await maxVolume(audio || clip));
    }
    if (heard.some(v => v === null)) return { silent: false };   // couldn't tell: try again next time
    silent = heard.every(v => v <= -60);
  }
  let out = { silent };
  if (silent) {
    let artist = '';
    try { artist = String(JSON.parse(asset.passthrough)?.artist || ''); } catch { artist = String(asset.passthrough || '').split(' // ')[0]; }
    const hq = artist ? await sessionAudio(auth, { masterId: asset.id, artist: artist.toUpperCase().trim() }).catch(() => null) : null;
    out = { silent, audio: hq ? { pid: hq.pid, offset: Math.round((hq.offset || 0) * 1000) / 1000, timed: hq.timed } : null };
  }
  // A downloadable copy with the decks' sound in it is made on a Mac (a™): the player plays the decks alongside meanwhile
  if (out.silent && out.audio && slug) {
    let artist = ''; try { artist = String(JSON.parse(asset.passthrough)?.artist || '').toUpperCase().trim(); } catch {}
    if (artist) await queueMacRender(redis, { slug, artist, masterId: asset.id, kind: 'sound', wm: null, audio: out.audio }).catch(e => console.error('[mac-render] queue', e.message));
  }
  // A silent long form with no decks recording yet is looked at again in an hour (the decks may still be uploading)
  await redis.set(key, JSON.stringify(out), { EX: out.silent && !out.audio ? 3600 : 7 * 86400 }).catch(() => {});
  console.log('[long-form sound]', pid, out.silent ? (out.audio ? 'decks ' + out.audio.pid + ' offset ' + out.audio.offset + 's' : 'silent, no decks recording') : 'has sound');
  return out;
}

// ── Long forms rendered on a Mac (a™) ────────────────────────────────────────────────────────────────────
// A 2-hour 4K set can't be drawn again in a 5-minute function, so the a™ app on a Mac does it with the Mac's
// video hardware: the moving (GIF) watermark over the picture, and the decks' sound when the camera's is
// silence. The Mac takes the next job, renders, and uploads straight to Mux; the copy ("ARTIST // 4KWM", or
// "ARTIST // 4KSOUND" for sound only) is tied to the recording and shown, played and downloaded in its place.
// Redis hash mac_renders: job id → job. A job left without news for 15 minutes goes back in the queue.
export const MAC_RENDERS = 'mac_renders';
const STALE_MS = 15 * 60e3;

export async function queueMacRender(redis, job) {
  const id = `${job.masterId}:${job.kind}`;
  const old = JSON.parse(await redis.hGet(MAC_RENDERS, id) || 'null');
  if (old && old.state === 'rendering' && Date.now() - (old.beat || 0) < STALE_MS) return { id, already: true };
  await redis.hSet(MAC_RENDERS, id, JSON.stringify({ ...job, id, state: 'queued', queuedAt: Date.now(), tries: old?.tries || 0 }));
  console.log('[mac-render] queued', id, job.slug, job.artist, job.kind, job.audio ? 'with decks sound' : '');
  return { id, queued: true };
}

// The jobs of these accounts, for the dashboard (what's waiting or rendering, and how far)
export async function macRenders(redis, slugs) {
  const all = Object.values(await redis.hGetAll(MAC_RENDERS) || {}).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
  return all.filter(j => slugs.includes(j.slug)).map(j => ({ id: j.id, masterId: j.masterId, kind: j.kind, state: j.state, progress: j.progress || 0, by: j.by || '', error: j.error || '' }));
}

// A Mac asks for work: the oldest waiting job of the accounts it may open. It gets the sources to read and
// a Mux upload address for the result (the asset is made with its tag when the upload ends).
export async function claimMacRender(redis, slugs, device) {
  const all = Object.values(await redis.hGetAll(MAC_RENDERS) || {}).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
  // A watermark goes to the Mac that asked for it (any Mac takes it if that one hasn't in a day)
  const mine = j => !j.device || j.device === device || Date.now() - (j.queuedAt || 0) > 86400e3;
  const job = all.filter(j => slugs.includes(j.slug) && mine(j) && (j.state === 'queued' || (j.state === 'rendering' && Date.now() - (j.beat || 0) > STALE_MS)))
    .sort((a, b) => a.queuedAt - b.queuedAt)[0];
  if (!job) return null;
  const auth = venueAuth(job.slug);
  if (!auth) return null;
  const master = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(job.masterId)}`).catch(() => null);
  const pid = master?.playback_ids?.[0]?.id;
  if (!pid) { await redis.hDel(MAC_RENDERS, job.id); return null; }
  // The picture: the full-quality MP4 when Mux has one, else the stream's best rendition; its own sound with it
  const mp4 = (master.static_renditions?.files || []).find(f => f.status === 'ready' && /\.mp4$/.test(f.name || ''));
  // Signed for two days: a Mac reads them for as long as the render takes
  const sign = u => muxUrl(redis, auth, u, 2 * 86400);
  const parts = mp4 ? null : await streamParts(await sign(`https://stream.mux.com/${pid}.m3u8?rendition_order=desc`)).catch(() => null);
  const video = mp4 ? await sign(`https://stream.mux.com/${pid}/${mp4.name}`) : parts?.video;
  if (!video) return null;
  // The size of the picture the Mac really reads (the MP4, or the stream's best rendition, can be smaller than the
  // recording's largest size): the watermark is drawn at that size, so none of it falls outside the frame
  let [vw, vh] = videoSize(master);
  if (mp4 && Number(mp4.width) > 0 && Number(mp4.height) > 0) [vw, vh] = [Number(mp4.width), Number(mp4.height)];
  else if (parts?.size?.[0] > 0 && parts.size[1] > 0) [vw, vh] = parts.size;
  const tag = `${job.artist} // ${job.kind === 'wm' ? '4KWM' : '4KSOUND'}`;
  const upload = await muxReq(auth, '/video/v1/uploads', { method: 'POST', body: JSON.stringify({
    cors_origin: '*', timeout: 3 * 86400,
    new_asset_settings: { playback_policy: playbackPolicy(), video_quality: await videoQuality(job.slug), passthrough: tag, meta: { external_id: job.masterId }, static_renditions: [{ resolution: 'highest' }] },
  }) });
  const claimed = { ...job, state: 'rendering', by: String(device || 'a Mac').slice(0, 60), beat: Date.now(), progress: 0, tries: (job.tries || 0) + 1, uploadId: upload.id };
  await redis.hSet(MAC_RENDERS, job.id, JSON.stringify(claimed));
  console.log('[mac-render] taken', job.id, 'by', claimed.by);
  return {
    id: job.id, kind: job.kind, artist: job.artist, dur: Number(master.duration) || job.dur || 0, vw: vw || 3840, vh: vh || 2160,
    video, sound: parts?.audio || null,   // the stream's sound, when the picture is a rendition without it
    decks: job.audio ? { url: await sign(`https://stream.mux.com/${job.audio.pid}.m3u8`), offset: job.audio.offset || 0 } : null,
    // The moving logo is a Brand Kit file: a signed link for as long as the render may take
    wm: job.wm ? { ...job.wm, gif: job.wm.gif ? await readUrl(job.wm.gif, 2 * 86400) : null } : null, upload: upload.url,
  };
}

export async function reportMacRender(redis, slugs, id, r) {
  const job = JSON.parse(await redis.hGet(MAC_RENDERS, String(id)) || 'null');
  if (!job || !slugs.includes(job.slug)) return false;
  if (r.done) { await redis.hDel(MAC_RENDERS, job.id); console.log('[mac-render] done', job.id, 'by', job.by); return true; }
  if (r.failed) {
    // Tried three times: it stays failed (shown on the dashboard) until it's asked for again
    const again = (job.tries || 0) < 3;
    await redis.hSet(MAC_RENDERS, job.id, JSON.stringify({ ...job, state: again ? 'queued' : 'failed', error: String(r.failed).slice(0, 300), beat: Date.now() }));
    console.error('[mac-render] failed', job.id, String(r.failed).slice(0, 300), again ? '(again)' : '');
    return true;
  }
  await redis.hSet(MAC_RENDERS, job.id, JSON.stringify({ ...job, beat: Date.now(), progress: Math.max(0, Math.min(100, Math.round(Number(r.progress) || 0))), stage: r.stage || job.stage }));
  return true;
}
