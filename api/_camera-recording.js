import { videoQuality, maxResolution } from './_video-quality.js';
import { addJob } from './_keep4k.js';
import { redisClient } from './_redis.js';
import { getVenuesConfig, getMuxAuthForVenue } from './_venues.js';
import { venueEvents } from './_calendar.js';
import { startAudioOnly } from './_verticals.js';
import { sessionSeconds } from './_cam-sessions.js';
import { playbackPolicy } from './_signing.js';

// When a camera's broadcast ends, Mux has saved it as an asset. This turns that recording
// into dashboard sessions: one per artist who was "on stage" (set on the Camera page),
// each tagged like an upload and queued for vertical clips.

const MIN_SET_SEC = 60;   // artist changes closer together than this are merged
// Shortest recording that becomes a session: anything shorter is a reconnect fragment (mux-webhook.js
// deletes those under 15 s). A session made with Create a session can be short.
const MIN_RECORDING_SEC = 15;
// Recordings kept for a while as "<CAMERA> UNSAVED RECORDING" (no longer made: only sessions are kept)
export const UNSAVED_KEY = 'cam_unsaved';   // zset "slug|assetId" → when it's deleted if still unsaved

// Unsaved recordings past their 7 days: deleted, but only while still named "… UNSAVED RECORDING" (renamed to
// an artist, it's a session now and is kept). Only that one recording is ever touched.
export async function sweepUnsaved(redis) {
  const due = await redis.zRangeByScore(UNSAVED_KEY, 0, Date.now(), { LIMIT: { offset: 0, count: 20 } });
  for (const v of due) {
    const [slug, assetId] = v.split('|');
    await redis.zRem(UNSAVED_KEY, v);
    const cfg = getVenuesConfig()[slug];
    const auth = cfg && getMuxAuthForVenue({ slug, ...cfg });
    if (!auth || !assetId) continue;
    const a = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(assetId)}`).catch(() => null);
    let artist = ''; try { artist = String(JSON.parse(a?.passthrough || '{}').artist || ''); } catch {}
    if (!a || !/\sUNSAVED RECORDING$/.test(artist)) continue;
    await muxReq(auth, `/video/v1/assets/${encodeURIComponent(assetId)}`, { method: 'DELETE' }).catch(() => {});
    console.log(`[camera-rec] ${slug} ${artist}: 7 days unsaved, deleted`, assetId);
  }
}

const muxReq = (auth, path, init = {}) => fetch('https://api.mux.com' + path, {
  ...init,
  headers: { Authorization: auth, 'Content-Type': 'application/json', ...(init.headers || {}) },
  signal: AbortSignal.timeout(15000),
}).then(async r => {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error?.messages?.[0] || `Video storage ${r.status}`);
  return body.data;
});

const londonDate = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }); // YYYY-MM-DD
// start/end: the set's exact times from the venue calendar (UTC, to the minute)
const minute = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
// camera: MASTER for the venue's main (first) camera, else the camera's own name, so a set filmed by several
// cameras keeps them apart; multi: the set is filmed by several cameras and becomes one multi-camera edit
// at: when the recording's first second was filmed (ms), so the decks' sound and a camera's picture,
// recorded separately, can be lined up (vertical clips take the decks' sound)
const tag = (artist, date, set, camera = 'MASTER', multi = false, at = null) => JSON.stringify({
  ...(set ? { artist, date, camera, start: minute(set.from), end: minute(set.to), ...(multi ? { multi: true } : {}) } : { artist, date, camera }),
  ...(at ? { at: Math.round(at) } : {}) });
const up = v => String(v || '').trim().toUpperCase();
// The cameras and decks filming the same session as this one: the same room when a room is set (two rooms at
// once are two sessions), else the calendar's sets (calendar) or the artist set in On stage
export function sessionPeers(cams, cam, calendar = false) {
  return cams.filter(c => {
    if (c === cam) return true;
    if (up(cam.room) || up(c.room)) return up(cam.room) === up(c.room);
    return calendar ? c.followCalendar !== false && cam.followCalendar !== false : up(c.artist) === up(cam.artist);
  });
}
// A camera's own label on its recordings (not the main one, which is MASTER). Never one of the words the
// platform uses for other parts of a session, and never the same as another camera's, or the edit would
// keep only one of the two angles: then the camera's number is added (CAM 02, as on the Camera page)
const RESERVED = ['MASTER', 'AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB', 'EDIT'];
const baseLabel = c => up(c.name).replace(/\s*\/\/\s*/g, ' - ').replace(/[^A-Z0-9 \-]/g, '').trim().slice(0, 30);
export function cameraLabel(cams, cam) {
  const vids = cams.filter(c => c.kind !== 'audio'), b = baseLabel(cam);
  const no = 'CAM ' + String(Math.max(0, vids.indexOf(cam)) + 1).padStart(2, '0');
  if (!b || RESERVED.includes(b)) return no;
  return vids.some(c => c !== cam && baseLabel(c) === b) ? b + ' - ' + no : b;
}
// Camera minutes that became sessions, by month (YYYY-MM): hash "slug|video" / "slug|audio" → minutes
export const camMinutesKey = month => `cam_minutes:${month}`;
export const fullWaitKey = id => `cam_full_wait:${id}`;   // set: the cut sets an uncut recording waits for
export const fullOfKey = id => `cam_full_of:${id}`;       // a cut set → the uncut recording it came from
export const pendingKey = slug =>`mc_pending:${slug}`;   // hash "ARTIST|DATE" → { end }: sets waiting for every camera's recording
// A recording of a session came in (a camera, the decks, or an angle filmed on an iPad or phone): the session's
// auto edit starts once nothing more has arrived for a while (api/camera-schedule.js). end: the latest moment
// something arrived or the set ended, so a later angle pushes the start back. cams: how many of the account's
// cameras film this session (its room), so the edit waits for those and not another room's
export async function notePending(redis, slug, artist, date, end = Date.now(), cams = 0) {
  const k = `${String(artist || '').toUpperCase().trim()}|${date}`;
  if (!artist || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return;
  let prev = null; try { prev = JSON.parse(await redis.hGet(pendingKey(slug), k) || 'null'); } catch {}
  const n = Math.max(Number(cams) || 0, Number(prev?.cams) || 0);
  await redis.hSet(pendingKey(slug), k, JSON.stringify({ end: Math.max(end, prev?.end || 0), at: prev?.at || Date.now(), ...(n ? { cams: n } : {}) }));
}

// Splits the recording at each artist change. Times are seconds from the start of the recording.
export function buildSets(defaultArtist, markers, startMs, duration) {
  const inside = markers
    .map(m => ({ t: (m.at - startMs) / 1000, from: m.from, to: m.to }))
    .filter(m => m.t > 0 && m.t < duration)
    .sort((a, b) => a.t - b.t);
  // Before the first change, the artist is whoever was set when it happened
  let artist = inside.length ? inside[0].from : defaultArtist;
  let start = 0;
  const sets = [];
  for (const m of inside) {
    sets.push({ artist, start, end: m.t });
    artist = m.to; start = m.t;
  }
  sets.push({ artist, start, end: duration });

  // Fold very short sets into a neighbour, then join neighbours with the same artist
  const out = [];
  for (const s of sets) {
    const prev = out[out.length - 1];
    if (s.end - s.start < MIN_SET_SEC && prev) { prev.end = s.end; continue; }
    if (prev && prev.end - prev.start < MIN_SET_SEC) { s.start = prev.start; out.pop(); }
    out.push({ ...s });
  }
  const joined = [];
  for (const s of out) {
    const prev = joined[joined.length - 1];
    if (prev && (prev.artist || '').toUpperCase() === (s.artist || '').toUpperCase()) prev.end = s.end;
    else joined.push(s);
  }
  return joined;
}

export async function processCameraRecording(event) {
  const streamId = event?.live_stream_id;
  const assetId  = event?.id;
  if (!streamId || !assetId) return;

  const redis = redisClient();
  await redis.connect();
  try {
    const slug = await redis.hGet('camera_streams', streamId);
    if (!slug) { console.log(`[camera-rec] stream ${streamId} is not a registered camera`); return; }
    // Mux may send the event more than once
    if (!(await redis.set(`camrec:${assetId}`, '1', { NX: true, EX: 60 * 60 * 24 * 30 }))) return;
    // Nothing saved yet: a failure here (storage slow for a moment) is tried again when the webhook is sent
    // again, instead of leaving the recording unnamed and out of every session
    let started = false;
    try {

    const cfg  = getVenuesConfig()[slug];
    const auth = cfg && getMuxAuthForVenue({ slug, ...cfg });
    if (!auth) { console.error(`[camera-rec] no Cloud Storage credentials for ${slug}`); return; }

    // Load from Mux with the venue's own token: proves the recording is this venue's
    const asset = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(assetId)}`);
    if (asset.live_stream_id !== streamId) { console.error('[camera-rec] asset/stream mismatch', assetId); return; }
    const duration = Number(asset.duration) || 0;
    if (duration < MIN_RECORDING_SEC) { console.log(`[camera-rec] ${assetId} only ${Math.round(duration)}s, left as is`); return; }

    const cams = JSON.parse(await redis.get(`cameras:${slug}`) || '[]');
    const cam  = cams.find(c => c.streamId === streamId) || {};
    const camName = (cam.name || 'Camera').toUpperCase();
    // The decks' sound is saved as each session's HQ AUDIO; it isn't one of the cameras
    const isAudio = cam.kind === 'audio';
    // A B2B session's decks can be one artist's own (cam.forArtist): saved in the session too, marked with that
    // artist (part), while the decks of both (no part) stay the session's HQ AUDIO for the edit and the clips
    const part = isAudio && cam.forArtist ? String(cam.forArtist).toUpperCase().trim().slice(0, 60) : '';
    const tagOf = (...a) => { const t = tag(...a); if (!part) return t; const o = JSON.parse(t); o.part = part; return JSON.stringify(o); };
    const startMs = Number(asset.created_at) * 1000;
    // The moment the first frame came in (Mux's recording times), more exact than when the asset was made
    const filmedMs = Date.parse(asset.recording_times?.[0]?.started_at || '') || startMs;
    // Cameras stay live between sessions: what was streamed outside every session isn't kept
    const inSess = await sessionSeconds(redis, streamId, startMs, startMs + duration * 1000);
    if (inSess !== null && inSess < MIN_RECORDING_SEC) {
      // Only sessions are kept (a calendar set, or Create a session): what's streamed outside one is deleted.
      // (Recordings kept earlier as UNSAVED RECORDING still show in Camera Control until saved, deleted or 7 days.)
      await muxReq(auth, `/video/v1/assets/${encodeURIComponent(assetId)}`, { method: 'DELETE' }).catch(() => {});
      console.log(`[camera-rec] ${slug} ${camName}: ${Math.round(duration)}s streamed outside a session, not kept`);
      return;
    }
    const markers = (await redis.lRange(`cam_markers:${streamId}`, 0, -1)).map(m => { try { return JSON.parse(m); } catch { return null; } }).filter(Boolean);

    // The venue calendar decides who played when: each set is cut at its exact start and end.
    // Without calendar sets, the On stage changes made on the Camera page split the recording.
    const endMs = startMs + duration * 1000;
    // A camera that doesn't follow the calendar, or a recording made with Create a session (during a calendar set,
    // on cameras of its own): named after its own artist, never cut into the calendar's sets
    let span = null; try { span = JSON.parse(await redis.get(`cam_manual_span:${streamId}`) || 'null'); } catch {}
    const manual = !!span && Math.min(endMs, span.to || Infinity) - Math.max(startMs, span.from) >= MIN_RECORDING_SEC * 1000;
    const events = cam.followCalendar === false || manual ? []
      : await venueEvents(redis, slug, startMs, endMs).catch(e => {
          // The calendar can't be read (even its last copy): nothing is named yet, so the webhook comes again
          // later rather than the set going under the wrong artist
          console.error('[camera-rec] calendar:', e.message);
          const err = new Error('calendar unreadable: ' + e.message); err.calendar = true; throw err;
        });
    const calSets = events.filter(ev => !ev.allDay).map(ev => ({   // an all-day event isn't a set
      artist: ev.artist,
      start: Math.max(0, (ev.start - startMs) / 1000),
      end: Math.min(duration, (ev.end - startMs) / 1000),
      from: Math.max(ev.start, startMs), to: Math.min(ev.end, endMs), began: ev.start,
    })).filter(x => x.end - x.start >= MIN_RECORDING_SEC);
    // The date set in "On stage" (no calendar), else the day it was recorded; a calendar set: the day it began,
    // also for a part of it recorded after midnight in another recording (the camera dropped out, or a long night
    // cut in two), so both parts stay one session
    const date = calSets.length ? londonDate(startMs) : cam.stageDate || londonDate(startMs);
    const setDate = s => (s.began ? londonDate(s.began) : s.from ? londonDate(s.from) : date);

    // No artist set: the session goes under the account's name (an artist account's own name), never the camera's
    const fallbackArtist = String(cfg?.name || 'Untitled set').replace(/\s+TEAM$/i, '');
    const sets = calSets.length ? calSets : buildSets(cam.artist || '', markers, startMs, duration)
      .map(s => ({ ...s, artist: (s.artist || fallbackArtist).toUpperCase().trim() }));

    // Only the cameras and decks of this session (this room) count: each room has its own main camera, and a
    // room filmed by one camera gets its clips straight away even when another room has several
    const peers = sessionPeers(cams, cam, calSets.length > 0);
    const recording = peers.filter(c => c.streamId && c.kind !== 'audio');
    // The main camera (chosen in Camera Control, else the session's first) records the 4K long form ("MASTER")
    const mainCam = recording.find(c => c.main) || recording[0];
    const camLabel = isAudio ? 'AUDIO' : mainCam?.streamId === streamId ? 'MASTER' : cameraLabel(cams, cam);
    const multi = !isAudio && recording.length >= 2;
    // Keep in 4K (a camera on the venue's Mac, kept in 4K there while it streams 1080p): each session waits for
    // the 4K the Mac uploads after the set, and is made from it (api/_keep4k.js). Only for accounts kept in 4K.
    // Only when a Mac really kept this camera in 4K (its report in the last hour says so, api/mac-state.js): an older
    // a™, or a camera that doesn't send 4K, never makes a session wait for a 4K that won't come
    const macKept4k = async () => Object.values(await redis.hGetAll(`macs:${slug}`).catch(() => ({})) || {}).some(raw => {
      try { const m = JSON.parse(raw); return Date.now() - Number(m.at) < 3600e3 && m.links?.[cam.id]?.k4 === 'on'; } catch { return false; }
    });
    const keep4k = !isAudio && cam.keep4k === true && (await maxResolution(slug)) === '2160p' && await macKept4k();
    const want4k = (id, from, to, pt) => keep4k ? addJob(redis, slug, { id, slot: cam.id, from: Math.round(from), to: Math.round(to), pt }) : null;

    let sessions;
    if (!calSets.length && sets.length === 1) {
      const pt = tagOf(sets[0].artist, date, null, camLabel, false, filmedMs);
      const named = await muxReq(auth, `/video/v1/assets/${assetId}`, { method: 'PATCH', body: JSON.stringify({ passthrough: pt }) });
      started = true;   // named: from here a failure isn't tried again
      sessions = [{ assetId, artist: sets[0].artist }];
      await want4k(assetId, filmedMs, filmedMs + duration * 1000, pt);
      if (cam.autoClips === false) await redis.set(`noclips:${assetId}`, '1', { EX: 30 * 86400 });
      // One camera: its vertical clips and thumbnails now (a live recording never goes through the upload
      // pipeline). Several cameras: they come from the auto edit (api/camera-schedule.js).
      // (Kept in 4K: they come from the 4K when it's in)
      if (!isAudio && !multi && cam.autoClips !== false && !keep4k) {
        const { cameraPipeline } = await import('./mux-webhook.js');
        await cameraPipeline({ slug, auth, asset: { ...asset, ...(named || {}) } }, sets[0].artist, date).catch(e => console.error('[camera-rec] clips', assetId, e.message));
      }
    } else {
      // One clip per artist, cut from the full recording. The full recording stays as its own session.
      sessions = [];
      for (const s of sets) {
        const pt = tagOf(s.artist, setDate(s), calSets.length ? s : null, camLabel, multi && calSets.length > 0, filmedMs + Math.floor(s.start) * 1000);
        const clip = await muxReq(auth, '/video/v1/assets', {
          method: 'POST',
          body: JSON.stringify({
            input: [{ url: `mux://assets/${assetId}`, start_time: Math.floor(s.start), end_time: Math.ceil(s.end) }],
            playback_policy: playbackPolicy(), video_quality: await videoQuality(slug),
            passthrough: pt,
            // The decks: a downloadable audio file; cameras: the full-quality MP4
            static_renditions: [{ resolution: isAudio ? 'audio-only' : 'highest' }],
          }),
        });
        sessions.push({ assetId: clip.id, artist: s.artist });
        started = true;   // a set was made: trying again would make it twice
        await want4k(clip.id, filmedMs + Math.floor(s.start) * 1000, filmedMs + Math.ceil(s.end) * 1000, pt);
        // "Make vertical clips automatically" off for this camera: the set gets no clips (api/mux-webhook.js)
        if (cam.autoClips === false) await redis.set(`noclips:${clip.id}`, '1', { EX: 30 * 86400 });
        // A camera's set: its sound is never the session's HQ audio (only the decks' is, api/mux-webhook.js)
        if (!isAudio) await redis.set(`nohq:${clip.id}`, '1', { EX: 30 * 86400 });
      }
      await muxReq(auth, `/video/v1/assets/${assetId}`, { method: 'PATCH', body: JSON.stringify({ passthrough: tag(camName + ' FULL RECORDING', date, null, isAudio ? 'AUDIO' : 'MASTER') }) });
      // The uncut recording isn't a session of its own: once every set cut from it is ready, it is deleted
      // (api/mux-webhook.js); kept if a cut fails
      if (sessions.length) {
        await redis.sAdd(fullWaitKey(assetId), sessions.map(s => s.assetId));
        await redis.expire(fullWaitKey(assetId), 7 * 86400);
        for (const s of sessions) await redis.set(fullOfKey(s.assetId), assetId, { EX: 7 * 86400 });
      }
    }
    console.log(`[camera-rec] ${slug} ${camName}${calSets.length ? ' (calendar)' : ''}: ${sessions.map(s => s.artist).join(', ')}`);

    // The HQ audio only ever comes from the decks (a Decks audio slot), never a camera's sound
    // A single decks recording (no split): saved as audio only (the sets cut by the calendar are handled
    // when Mux has them ready, in api/mux-webhook.js)
    if (isAudio && !calSets.length && sets.length === 1) {
      const passthrough = tagOf(sets[0].artist, date, null, camLabel, false, filmedMs);
      await startAudioOnly(slug, { ...asset, passthrough }).catch(e => console.error('[camera-rec] audio only', assetId, e.message));
    }
    // Markers up to the end of this recording are used up
    await redis.del(`cam_markers:${streamId}`);
    // "On stage" session details (no calendar): name and venue go on each session; the name and date are used once
    if (!calSets.length && (cam.stageTitle || cam.stageVenue || cam.stageLabel)) {
      for (const s of sessions) {
        const field = `${String(s.artist).toUpperCase().trim()}|${date}`;
        let prev = {};
        try { prev = JSON.parse(await redis.hGet(`session_meta:${slug}`, field) || '{}'); } catch {}
        await redis.hSet(`session_meta:${slug}`, field, JSON.stringify({ ...prev, title: cam.stageTitle || prev.title || '', venue: cam.stageVenue || prev.venue || '', label: cam.stageLabel || prev.label || '' }));
      }
      const fresh = JSON.parse(await redis.get(`cameras:${slug}`) || '[]');
      const me = fresh.find(c => c.streamId === streamId);
      if (me) { me.stageTitle = ''; me.stageDate = ''; me.stageLabel = ''; await redis.set(`cameras:${slug}`, JSON.stringify(fresh)); }
    } else if (!calSets.length && cam.stageDate) {
      const fresh = JSON.parse(await redis.get(`cameras:${slug}`) || '[]');
      const me = fresh.find(c => c.streamId === streamId);
      if (me) { me.stageDate = ''; await redis.set(`cameras:${slug}`, JSON.stringify(fresh)); }
    }

    // Camera minutes for the account's usage (api/_billing.js venueUsage): what became sessions, counted now, as
    // the recordings themselves are cut, replaced by their 4K or deleted later. Once per recording (camrec above).
    const keptSec = !calSets.length && sets.length === 1 ? (inSess ?? duration) : sets.reduce((n, x) => n + Math.max(0, x.end - x.start), 0);
    if (keptSec > 0) {
      const mk = camMinutesKey(new Date(startMs).toISOString().slice(0, 7));
      await redis.hIncrByFloat(mk, `${slug}|${isAudio ? 'audio' : 'video'}`, Math.round(keptSec / 60 * 1000) / 1000).catch(e => console.error('[camera-rec] minutes', e.message));
      await redis.expire(mk, 400 * 86400).catch(() => {});
    }

    // Several cameras on the same calendar set: once every camera's recording is in, they become one
    // multi-camera edit (api/camera-schedule.js starts it); its clips come from the edit. With one camera,
    // each set's clip makes its own vertical clips when Mux has it ready (api/mux-webhook.js).
    // Sessions made with Create a session too, and the decks' sound: each recording that comes in counts
    if (calSets.length) { for (const s of calSets) await notePending(redis, slug, s.artist, setDate(s), Math.max(s.to, Date.now()), recording.length); }
    else for (const s of sets) await notePending(redis, slug, s.artist, date, Date.now(), recording.length);
    } catch (e) {
      if (!started) { await redis.del(`camrec:${assetId}`).catch(() => {}); e.retry = true; }
      throw e;
    }
  } finally {
    await redis.quit().catch(() => {});
  }
}
