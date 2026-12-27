import './_report.js';   // errors go to Rollbar
import { pausedBy, sendPaused } from './_suspend.js';
import { redisClient } from './_redis.js';
import { getWebSessionAuth, getVenuesConfig, getMuxAuthForVenue, platformAdmins, isAdminVenue, framePass, sameArtist, memberSees } from './_venues.js';
import { calendarKey, cleanCalendarUrl, fetchEvents, withEventArtists } from './_calendar.js';
import { listLiveStreams, liveStreamsChanged } from './_live.js';
import crypto from 'crypto';
import dns from 'dns';
import { viscaFor, isContinuous, privateHost } from './_visca.js';
import { relayKeyHash, cmdsKey, seenKey, tokenKey } from './camera-relay.js';
import { djlinkOn, djStatusKey, playsKey } from './_djlink.js';
import { scheduleWindow } from './camera-schedule.js';
import { inSession, openSession, closeSession, managedKey } from './_cam-sessions.js';
import { readArt, eventKey, readLinks } from './next-event.js';
import { playbackPolicy, muxUrlAuto } from './_signing.js';
import { cameraSlotsFor } from './_billing.js';
import { maxResolution } from './_video-quality.js';

// The venue relay is online when it polled in the last 45 s
async function relayStatus(redis, slug) {
  const seen = JSON.parse(await redis.get(seenKey(slug)) || 'null');
  const hasKey = !!(await redis.get(tokenKey(slug)));
  const out = { set: hasKey || !!seen?.app, online: !!(seen && Date.now() - seen.at < 45000), lastSeen: seen?.at || null, version: seen?.version || '', app: !!seen?.app };
  // Pro DJ Link: the CDJs the relay sees on the venue network (heartbeat every 30 s)
  if (djlinkOn(slug)) {
    const dj = JSON.parse(await redis.get(djStatusKey(slug)) || 'null');
    // The last tracks heard (the last 12 hours), so the venue sees it working without opening a recording
    const rows = await redis.zRange(playsKey(slug), '+inf', Date.now() - 12 * 3600e3, { BY: 'SCORE', REV: true, LIMIT: { offset: 0, count: 5 } }).catch(() => []);
    const recent = rows.map(x => { try { const p = JSON.parse(x); return { at: p.at, deck: p.deck, title: p.title, artist: p.artist }; } catch { return null; } }).filter(Boolean);
    out.djlink = { on: true, live: !!(dj && Date.now() - dj.at < 90000), players: dj?.players || [], mixer: !!dj?.mixer, error: dj?.error || '', lastPlay: dj?.lastPlay || 0, recent };
  }
  return out;
}

// Venue cameras (OBSBOT Tail 2 with NDI HX3).
// Each camera has a Mux live stream that its video is sent to, either by the camera's own
// RTMP output or by a venue computer that picks up the camera's NDI feed (OBS + DistroAV).
// Camera details live in Redis under cameras:<venueSlug>; live status comes from Mux.

const MAX_CAMERAS = 16;
const RTMPS_URL = 'rtmps://global-live.mux.com:443/app';
const RTMP_URL  = 'rtmp://global-live.mux.com:5222/app';
// Our own ingest address: live.local-assets.com, a DNS alias (CNAME) of Mux's ingest. Used once the alias
// is in place; plain RTMP only (RTMPS checks Mux's certificate, which doesn't name our domain)
const OWN_RTMP_URL = 'rtmp://live.local-assets.com:5222/app';
let _ownIngest = { ok: false, at: 0 };
async function ownIngestReady() {
  if (Date.now() - _ownIngest.at < 10 * 60e3) return _ownIngest.ok;
  const ok = await dns.promises.resolveCname('live.local-assets.com').then(r => r.some(x => /(^|\.)mux\.com\.?$/i.test(x))).catch(() => false);
  _ownIngest = { ok, at: Date.now() };
  return ok;
}
const SRT_HOST  = 'srt://global-live.mux.com:6001';

const key = slug => `cameras:${slug}`;
// How long a camera stays live after Camera Control was last open (the page says so every minute)
const VIEW_TTL_SEC = 4 * 60;
// Which venue a Mux live stream belongs to, so the Mux webhook can find the camera when a recording ends
const STREAM_MAP = 'camera_streams';
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const cleanRoom = v => clean(v, 40).replace(/[<>]/g, '').replace(/\s+/g, ' ');
// Camera addresses are only used as http://<ip>/ links on the venue network.
const validHost = v => !v || /^[a-zA-Z0-9.-]{1,63}(:\d{1,5})?$/.test(v);

// A recording started with Record now (api/camera-schedule.js keeps the stream open until Stop)
export const manualKey = streamId => `cam_manual:${streamId}`;
// Decks recorded on an iPad or phone (la-deckrec.js): its last word (20 s), and what a session asked of it
const deckHereKey = (slug, id) => `deck_here:${slug}:${id}`;
const _streamMapSeen = new Map();   // account → the stream list last written to STREAM_MAP by this function
const deckCmdKey = (slug, id) => `deck_cmd:${slug}:${id}`;
const deckListenKey = (slug, id) => `deck_listen:${slug}:${id}`;   // someone is listening to that iPad's decks now
const deckAudioKey = (slug, id) => `deck_audio:${slug}:${id}`;
const deckRtcKey = (slug, id) => `deck_rtc:${slug}:${id}`;
const deckWaveKey = (slug, id) => `deck_wave:${slug}:${id}`;       // the decks' levels from the Mac they're plugged into (a™)         // listeners' connection requests (and :ans, the answers)     // its last ~20 s of sound, 2 s a piece

async function withRedis(fn) {
  const redis = redisClient();
  await redis.connect();
  try { return await fn(redis); } finally { await redis.quit().catch(() => {}); }
}

const shotsKey = (slug, id) => `cam_shots:${slug}:${id}`;
async function readCameras(redis, slug) {
  try { return JSON.parse(await redis.get(key(slug)) || '[]'); } catch { return []; }
}

// Every camera stream records: when the broadcast ends Mux saves it as an asset, which
// api/_camera-recording.js then names after the artist on stage and sends for vertical clips.
// How long Mux waits for a dropped stream before calling it ended: phones, own cameras and the decks are
// started and stopped by hand, so they end within seconds; a venue OBSBOT rides out short network drops
const reconnectFor = kind => (kind === 'obsbot' ? 60 : 10);
// While a camera's signal drops, the stream carries a still until it's back (and the recording keeps it): our
// broadcast colour bars, never the video service's own picture (a laptop and a mug)
const SLATE_URL = 'https://local-assets.com/img/colour-bars.png';
const slateKey = streamId => `cam_slate:${streamId}`;   // set once the stream carries our colour bars
function newStreamBody(name, kind = 'obsbot') {
  return JSON.stringify({
    playback_policy: playbackPolicy(),
    latency_mode: 'low',
    reconnect_window: reconnectFor(kind),
    reconnect_slate_url: SLATE_URL,
    // Mux now takes one passthrough for the stream and its recordings; recordings keep this label until
    // each set is saved for its DJ (api/_camera-recording.js), so they never show as sessions on their own
    passthrough: 'CAMERA // RECORDING',
    new_asset_settings: { playback_policy: playbackPolicy() },
  });
}

async function mux(muxAuth, path, init = {}) {
  const ask = ms => fetch('https://api.mux.com' + path, {
    ...init,
    headers: { Authorization: muxAuth, 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(ms),
  });
  // Mux now and then takes over 10 s to answer: asked once more, except to create a stream (it may have been
  // made already, and a second one would be a duplicate camera)
  const method = String(init.method || 'GET').toUpperCase();
  const r = await ask(10000).catch(e => {
    if (method === 'POST' || !/abort|timeout|fetch failed/i.test(e.name + ' ' + e.message)) throw e;
    console.warn('[cameras] Cloud Storage slow, asking again:', method, path.replace(/live-streams\/[^/?]+/, 'live-streams/…'));
    return ask(15000);
  });
  const body = r.status === 204 ? {} : await r.json().catch(() => ({}));
  // A camera opened, closed, added or removed: the list everyone's screens share is fetched afresh (api/_live.js)
  if (method !== 'GET' && path.startsWith('/video/v1/live-streams')) await withRedis(rd => liveStreamsChanged(rd, muxAuth)).catch(() => {});
  if (!r.ok) throw new Error(body?.error?.messages?.[0] || `Cloud Storage error (${r.status})`);
  return body.data;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  if (req.method !== 'GET' && session?.venueSlug) { const _p = await pausedBy(session.venueSlug); if (_p) return sendPaused(res, _p); }
  const slug = session.venueSlug;
  const adminAll = req.method === 'GET' && platformAdmins().includes(session.email) && isAdminVenue(session.venue) && !session.venue?.actingAdmin;
  if (!adminAll && (!slug || !session.muxAuth)) return res.status(200).json({ cameras: [] });

  // A venue's cameras with their live status from Mux
  const venueCameras = async (vslug, auth) => {
    const [saved, streams] = await Promise.all([
      withRedis(r => readCameras(r, vslug)),
      withRedis(r => listLiveStreams(auth, { includeDisabled: true, redis: r })),
    ]);
    // Which account each stream belongs to: written only when it changed (this list is asked for every few seconds)
    const map = Object.fromEntries(saved.filter(c => c.streamId).map(c => [c.streamId, vslug])), mapSig = JSON.stringify(map);
    // Streams made before the colour bars: given them once each (a quick check after that)
    await withRedis(async r => {
      for (const c of saved) {
        if (!c.streamId || await r.get(slateKey(c.streamId))) continue;
        const ok = await mux(auth, `/video/v1/live-streams/${encodeURIComponent(c.streamId)}`, { method: 'PATCH', body: JSON.stringify({ reconnect_slate_url: SLATE_URL }) }).then(() => true).catch(e => { console.error('[cameras] slate', c.streamId, e.message); return false; });
        if (ok) await r.set(slateKey(c.streamId), '1');
      }
    }).catch(() => {});
    if (saved.length && _streamMapSeen.get(vslug) !== mapSig) {
      await withRedis(r => r.hSet(STREAM_MAP, map)).then(() => _streamMapSeen.set(vslug, mapSig)).catch(() => {});
    }
    // One read for all the cameras' manual starts, one for the decks' devices, instead of one per camera
    const mget = (r, keys) => keys.some(Boolean) ? r.mGet(keys.map(k => k || '_none')).then(v => keys.map((k, i) => k ? v[i] : null)) : keys.map(() => null);
    const [manual, ended, sess, here, waves, sounds] = saved.length ? await withRedis(r => Promise.all([
      mget(r, saved.map(c => c.streamId ? manualKey(c.streamId) : null)),
      Promise.all(saved.map(c => c.streamId ? r.exists(`cam_ended:${c.streamId}`) : 0)),
      Promise.all(saved.map(c => c.streamId ? inSession(r, c.streamId) : false)),
      // Decks on an iPad or phone that said it's there in the last 20 s
      mget(r, saved.map(c => deckHereKey(vslug, c.id))),
      mget(r, saved.map(c => c.kind === 'audio' ? deckWaveKey(vslug, c.id) : null)),
      // Whether each one's picture (or the decks' sound) really reaches the recording (api/_stream-health.js)
      mget(r, saved.map(c => c.streamId ? `stream_health:${c.streamId}` : null)),
    ])).catch(() => [[], [], [], [], [], []]) : [[], [], [], [], [], []];
    const byId = new Map(streams.map(s => [s.id, s]));
    const cameras = saved.map(c => {
      const s = byId.get(c.streamId);
      byId.delete(c.streamId);
      return { ...c, manual: Number(manual[saved.indexOf(c)]) || null, ended: !!ended[saved.indexOf(c)], status: s ? s.status : 'missing', playbackId: s?.playbackId || null, liveSince: s?.liveSince || null, recording: s ? s.recording : true, inSession: !!sess[saved.indexOf(c)], here: (() => { try { return JSON.parse(here[saved.indexOf(c)] || 'null'); } catch { return null; } })(),
        wave: (() => { try { return JSON.parse((waves || [])[saved.indexOf(c)] || 'null'); } catch { return null; } })(),
        health: (() => { try { return JSON.parse((sounds || [])[saved.indexOf(c)] || 'null'); } catch { return null; } })() };
    });
    // Streams created directly in Mux still show up, without camera details.
    for (const s of byId.values()) {
      if (s.disabled) continue;
      cameras.push({ id: s.id, streamId: s.id, name: s.name || 'Camera', model: '', ndiName: '', ip: '', status: s.status, playbackId: s.playbackId, liveSince: s.liveSince || null, recording: s.recording, external: true });
    }
    return cameras;
  };

  try {
    // The local / assets admin account: every client's cameras, by account
    if (req.method === 'GET' && platformAdmins().includes(session.email) && isAdminVenue(session.venue) && !session.venue?.actingAdmin) {
      const cfg = getVenuesConfig();
      const venues = await Promise.all(Object.entries(cfg).filter(([k, v]) => !isAdminVenue({ slug: k, ...v })).map(async ([k, v]) => {
        const auth = getMuxAuthForVenue({ slug: k, ...v });
        if (!auth) return { slug: k, name: v.name || k, cameras: [], error: 'No Cloud Storage keys' };
        try { return { slug: k, name: v.name || k, cameras: await venueCameras(k, auth), relay: await withRedis(r => relayStatus(r, k)).catch(() => null) }; }
        catch (e) { return { slug: k, name: v.name || k, cameras: [], error: e.message }; }
      }));
      return res.status(200).json({ admin: true, venues, cameras: [], calendar: { connected: false } });
    }

    if (req.method === 'GET') {
      const cameras = await venueCameras(slug, session.muxAuth);
      // The venue calendar: who is on now, and the next sets
      let calendar = { connected: false };
      const calUrl = await withRedis(r => r.get(calendarKey(slug))).catch(() => null);
      if (calUrl) {
        // Which kind of link it is, never the link itself: Google's public address shares only free/busy unless the
        // calendar is public with details; its secret address shares every title
        const cu = new URL(calUrl);
        const linkKind = cu.hostname !== 'calendar.google.com' ? 'other' : /\/private-[^/]+\/basic\.ics$/i.test(cu.pathname) ? 'secret' : /\/public\/basic\.ics$/i.test(cu.pathname) ? 'public' : 'other';
        calendar = { connected: true, host: cu.hostname, linkKind };
        try {
          const now = Date.now();
          const events = await withRedis(r => fetchEvents(calUrl, now - 12 * 3600e3, now + 60 * 86400e3, r, { reuseMs: 60e3 }).then(ev => withEventArtists(r, slug, ev)));
          const cur = events.find(e => e.start <= now && e.end > now);
          calendar.current = cur ? { artist: cur.artist, venue: cur.venue, start: cur.start, end: cur.end } : null;
          // A set stopped early with Stop set: finished, at the time it was stopped
          if (cur) { try { const fin = JSON.parse(await withRedis(r => r.get(`cam_set_end:${slug}`)) || 'null'); if (fin && fin.start === cur.start) calendar.current.endedAt = fin.endedAt; } catch {} }
          // Every set in the next two months (capped only so a runaway calendar can't flood the page)
          // With each set's artwork, when one was added from Brand Kit
          // With each set's artwork and the Brand Kit artist it's linked to (from the event's details)
          const [art, links] = await Promise.all([readArt(slug), readLinks(slug)]);
          const extra = e => ({ key: eventKey(e), art: art[eventKey(e)] || [], artistOwner: links[eventKey(e)] || null });
          calendar.upcoming = events.filter(e => e.start > now).slice(0, 200).map(e => ({ artist: e.artist, venue: e.venue, start: e.start, end: e.end, ...extra(e) }));
          if (calendar.current && cur) Object.assign(calendar.current, extra(cur));
          // When the cameras that follow the calendar open and close
          const w = scheduleWindow(events, now);
          calendar.schedule = { open: w.open, closesAt: w.closesAt, opensAt: w.opensAt, nextArtist: w.next?.artist || null, currentArtist: w.current?.artist || null };
        } catch (e) { console.warn('[cameras] calendar', slug, e.message); calendar.error = e.message || 'The calendar could not be read'; }
      }
      // An artist with access: no cameras; the venue's calendar as it is, their own sets marked
      if (session.member) {
        // Theirs: named like them in the calendar, or linked to their Brand Kit folder in the event's details
        const mine = e => e && (memberSees(session.member, e.artist) || e.artistOwner === session.member.owner);
        if (calendar.current) calendar.current.mine = mine(calendar.current);
        if (calendar.upcoming) calendar.upcoming.forEach(e => { e.mine = mine(e); });
        delete calendar.schedule;
        return res.status(200).json({ venue: slug, cameras: [], calendar, relay: null, member: session.member });
      }
      const relay = await withRedis(r => relayStatus(r, slug)).catch(() => null);
      // fourK: the account is kept in 4K (Accounts), so a camera on the venue's Mac can be kept in 4K there (api/_keep4k.js)
      return res.status(200).json({ venue: slug, cameras, calendar, relay, fourK: (await maxResolution(slug)) === '2160p' });
    }

    if (req.method !== 'POST') return res.status(405).end();
    const body = req.body || {};

    if (body.action === 'add' || body.action === 'update') {
      const name    = clean(body.name, 40);
      const ndiName = clean(body.ndiName, 80);
      // An OBSBOT (controllable over the venue network) or any other camera that streams RTMP:
      // a DJI Osmo, a Sony Alpha through a laptop, a phone…
      // …or the DJ mixer's sound ("audio"): its recordings become each session's HQ AUDIO
      const kind    = ['other', 'audio'].includes(body.kind) ? body.kind : 'obsbot';
      const ip      = kind === 'obsbot' ? clean(body.ip, 70) : '';
      const model   = kind === 'audio' ? 'Decks audio' : kind === 'other' ? (clean(body.model, 40) || 'Own camera') : 'PTZ NDI';
      if (!name) return res.status(400).json({ error: 'Give the camera a name' });
      if (!validHost(ip)) return res.status(400).json({ error: 'Camera address should look like 192.168.1.50' });

      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        if (body.action === 'update') {
          const cam = cams.find(c => c.id === body.id);
          if (!cam) return res.status(404).json({ error: 'Camera not found' });
          const kindChanged = (cam.kind || 'obsbot') !== kind;
          Object.assign(cam, { name, ndiName: kind === 'obsbot' ? ndiName : '', ip, kind, model });
          if (cam.streamId && (kindChanged || !cam.reconnectSet)) {
            await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}`, { method: 'PATCH', body: JSON.stringify({ reconnect_window: reconnectFor(kind) }) }).catch(() => {});
            cam.reconnectSet = true;
          }
          if (typeof body.followCalendar === 'boolean') cam.followCalendar = body.followCalendar;
          // Keep in 4K: a camera on the venue's Mac keeps its 4K there and uploads it after each set (api/_keep4k.js)
          if (typeof body.keep4k === 'boolean') cam.keep4k = cam.model === 'This Mac' && body.keep4k;
          if (typeof body.sleepBetween === 'boolean') cam.sleepBetween = kind === 'obsbot' && body.sleepBetween;
          // The main camera: its recording is each session's 4K long form (one at a time; the decks never)
          if (typeof body.main === 'boolean') { if (body.main && kind !== 'audio') cams.forEach(c => { c.main = c === cam; }); else cam.main = false; }
          await redis.set(key(slug), JSON.stringify(cams));
          return res.status(200).json({ camera: cam });
        }
        if (cams.length >= MAX_CAMERAS) return res.status(400).json({ error: `Up to ${MAX_CAMERAS} cameras per venue` });
        // The Artist plan records from one camera (decks audio doesn't count): api/_billing.js cameraSlotsFor
        if (kind !== 'audio') {
          const slots = await cameraSlotsFor(redis, slug).catch(() => 0);
          if (slots && cams.filter(c => (c.kind || 'obsbot') !== 'audio').length >= slots) return res.status(400).json({ error: 'Your plan records from one camera. Remove it to add another, or ask us about a bigger plan.' });
        }
        const stream = await mux(session.muxAuth, '/video/v1/live-streams', { method: 'POST', body: newStreamBody(name, kind) });
        const cam = {
          id: 'cam_' + stream.id.slice(0, 12),
          streamId: stream.id,
          name,
          model,
          kind,
          ndiName: kind === 'obsbot' ? ndiName : '',
          ip,
          artist: clean(body.artist, 120),
          ...(kind === 'audio' && clean(body.forArtist, 60) ? { forArtist: clean(body.forArtist, 60).replace(/[<>]/g, '').toUpperCase() } : {}),
          autoClips: true,
          followCalendar: body.followCalendar !== false,
          ...(model === 'This Mac' && body.keep4k === true ? { keep4k: true } : {}),
          sleepBetween: kind === 'obsbot' && body.sleepBetween === true,
          createdAt: Date.now(),
        };
        // Open straight away: live in Camera Control once connected; only sessions are kept (api/_cam-sessions.js)
        await redis.set(`cam_sched:${stream.id}`, 'enabled');
        await redis.set(managedKey(stream.id), '1');
        if (body.main === true && kind !== 'audio') { cams.forEach(c => { c.main = false; }); cam.main = true; }
        // A session recording now (Create a session / Record now): a camera added during it joins it from this
        // moment, under the same artist and details, and is stopped and saved with it (it's another angle of the
        // auto edit). A calendar set takes in a new camera that follows it by itself (api/camera-schedule.js).
        let joined = null;
        const others = cams.filter(c => c.streamId);
        const since = await Promise.all(others.map(c => redis.get(manualKey(c.streamId))));
        const lead = others.find((c, i) => Number(since[i]) > 0);
        if (lead) {
          Object.assign(cam, { artist: lead.artist || cam.artist, stageTitle: lead.stageTitle || '', stageVenue: lead.stageVenue || '', stageLabel: lead.stageLabel || '', stageDate: lead.stageDate || '', autoClips: lead.autoClips !== false });
          joined = cam.artist || '';
        }
        cams.push(cam);
        await redis.set(key(slug), JSON.stringify(cams));
        await redis.hSet(STREAM_MAP, cam.streamId, slug);
        if (lead) {
          const now = Date.now(), ttl = await redis.ttl(manualKey(lead.streamId));
          await redis.set(manualKey(stream.id), String(now), { EX: ttl > 60 ? ttl : 8 * 3600 });
          await openSession(redis, session.muxAuth, stream.id);
          // An iPad or phone filming here (Film here) or recording the decks starts at once, under the session
          let cmd = null; try { cmd = JSON.parse(await redis.get(deckCmdKey(slug, lead.id)) || 'null'); } catch {}
          const date = cmd?.op === 'start' && cmd.date ? cmd.date : (lead.stageDate || new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(now)));
          await redis.set(deckCmdKey(slug, cam.id), JSON.stringify({ op: 'start', at: now, artist: cam.artist, date }), { EX: 12 * 3600 });
          console.log('[cameras]', slug, cam.name, 'added during the session', cam.artist, '- recording from now');
        }
        return res.status(200).json({ camera: cam, joined });
      });
    }

    if (body.action === 'setCalendar') {
      // Empty link disconnects; otherwise the link must be a readable iCal calendar
      if (!String(body.url || '').trim()) {
        await withRedis(r => r.del(calendarKey(slug)));
        return res.status(200).json({ calendar: { connected: false } });
      }
      const url = cleanCalendarUrl(body.url);
      if (!url) return res.status(400).json({ error: 'Paste the calendar\'s iCal link (it starts with https:// or webcal://).' });
      try { await fetchEvents(url, Date.now(), Date.now() + 86400e3); }
      catch (e) { return res.status(400).json({ error: (/web page|calendar page|Google Calendar|answered/.test(e.message) ? e.message : 'That link could not be read as a calendar. Use the secret iCal address from Google Calendar, or a public link from Apple Calendar.') }); }
      await withRedis(r => r.set(calendarKey(slug), url));
      return res.status(200).json({ calendar: { connected: true, host: new URL(url).hostname } });
    }

    // A B2B session's decks: whose they are. One artist's own decks are saved in the session marked with that artist;
    // the decks of both ('' ) stay the session's HQ AUDIO (api/_camera-recording.js part)
    if (body.action === 'deckFor') {
      const who = clean(body.forArtist, 60).replace(/[<>]/g, '').toUpperCase();
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const cam = cams.find(c => c.id === body.id);
        if (!cam || cam.kind !== 'audio') return res.status(404).json({ error: 'Decks not found' });
        if (who) cam.forArtist = who; else delete cam.forArtist;
        await redis.set(key(slug), JSON.stringify(cams));
        return res.status(200).json({ camera: cam });
      });
    }

    // Which room a session plays in: set on every camera (and decks) of that session at once
    if (body.action === 'room') {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 40), room = cleanRoom(body.room);
      if (!ids.length) return res.status(400).json({ error: 'No cameras given' });
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const hit = cams.filter(c => ids.includes(c.id));
        if (!hit.length) return res.status(404).json({ error: 'Camera not found' });
        hit.forEach(c => { if (room) c.room = room; else delete c.room; });
        await redis.set(key(slug), JSON.stringify(cams));
        return res.status(200).json({ room });
      });
    }

    if (body.action === 'onStage') {
      // Who is playing in front of this camera. Changing it during a broadcast marks the moment,
      // and the recording is split there when it ends (one session per artist).
      const artist = clean(body.artist, 120).replace(/[<>]/g, ''); // B2B sets: "A B2B B"
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const cam = cams.find(c => c.id === body.id);
        if (!cam) return res.status(404).json({ error: 'Camera not found' });
        const before = cam.artist || '';
        if (typeof body.autoClips === 'boolean') cam.autoClips = body.autoClips;
        cam.artist = artist;
        // Without a calendar: the session's name, venue and date, given to the recording when the stream ends
        cam.stageTitle = clean(body.title, 80).replace(/[<>]/g, '');
        cam.stageVenue = clean(body.venue, 60).replace(/[<>]/g, '');
        cam.stageDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : '';
        // The room the artist plays in (a venue with several rooms), shown on the card and the session's heading
        // A session is in one room: every camera and the decks of this artist take it, not only this card
        if (typeof body.room === 'string') {
          const room = cleanRoom(body.room), same = c => c === cam || (artist && String(c.artist || '').toUpperCase() === artist.toUpperCase());
          cams.filter(same).forEach(c => { if (room) c.room = room; else delete c.room; });
        }
        await redis.set(key(slug), JSON.stringify(cams));
        if (artist.toUpperCase() !== before.toUpperCase()) {
          const mk = `cam_markers:${cam.streamId}`;
          await redis.rPush(mk, JSON.stringify({ at: Date.now(), from: before, to: artist }));
          await redis.expire(mk, 60 * 60 * 24 * 14);
        }
        return res.status(200).json({ camera: cam });
      });
    }

    // "Preview now": opens a calendar camera's stream for 10 minutes between sets (api/camera-schedule.js keeps it open)
    // Camera Control is open: the cameras go live while it is (api/camera-schedule.js closes them a few
    // minutes after the last viewer leaves). Opened here straight away, so the picture comes in seconds.
    if (body.action === 'viewing') {
      return await withRedis(async redis => {
        await redis.set(`cam_view:${slug}`, String(Date.now()), { EX: VIEW_TTL_SEC });
        for (const cam of await readCameras(redis, slug)) {
          if (!cam.streamId || await redis.get(`cam_sched:${cam.streamId}`) === 'enabled') continue;
          await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}/enable`, { method: 'PUT' }).catch(() => {});
          await redis.set(`cam_sched:${cam.streamId}`, 'enabled');
        }
        return res.status(200).json({ ok: true });
      });
    }

    if (body.action === 'preview') {
      return await withRedis(async redis => {
        const cam = (await readCameras(redis, slug)).find(c => c.id === body.id);
        if (!cam?.streamId) return res.status(404).json({ error: 'Camera not found' });
        await redis.set(`cam_preview:${cam.streamId}`, String(Date.now()), { EX: 600 });
        await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}/enable`, { method: 'PUT' }).catch(() => {});
        await redis.set(`cam_sched:${cam.streamId}`, 'enabled');
        return res.status(200).json({ ok: true, until: Date.now() + 600e3 });
      });
    }

    if (body.action === 'enableRecording') {
      // Streams created before recording was switched on: replace the stream with one that records.
      // Mux only takes recording settings when a stream is created, so the stream key changes.
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const cam = cams.find(c => c.id === body.id);
        if (!cam) return res.status(404).json({ error: 'Camera not found' });
        const old = await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}`).catch(() => null);
        if (old?.status === 'active') return res.status(409).json({ error: 'Stop the camera\'s stream first, then turn on recording' });
        const stream = await mux(session.muxAuth, '/video/v1/live-streams', { method: 'POST', body: newStreamBody(cam.name) });
        await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}`, { method: 'DELETE' })
          .catch(e => { if (!/404/.test(e.message)) console.error('[cameras] old stream delete:', e.message); });
        await redis.hDel(STREAM_MAP, cam.streamId);
        cam.streamId = stream.id;
        await redis.set(key(slug), JSON.stringify(cams));
        await redis.hSet(STREAM_MAP, cam.streamId, slug);
        return res.status(200).json({ camera: cam });
      });
    }

    if (body.action === 'connection') {
      // Stream key is a secret: only returned on request, to a signed-in user of this venue.
      const cams = await withRedis(r => readCameras(r, slug));
      const cam = cams.find(c => c.id === body.id);
      if (!cam) return res.status(404).json({ error: 'Camera not found' });
      const s = await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}`);
      const own = await ownIngestReady();
      return res.status(200).json({
        rtmpsUrl: RTMPS_URL,
        rtmpUrl: own ? OWN_RTMP_URL : RTMP_URL,
        streamKey: s.stream_key,
        srtUrl: s.srt_passphrase ? `${SRT_HOST}?streamid=${s.stream_key}&passphrase=${s.srt_passphrase}` : null,
        // For the a™ app: lets it show this camera's live picture in Camera Control
        frame: { cam: `${slug}.${cam.id}`, pass: framePass(slug, cam.id) },
      });
    }

    if (body.action === 'control') {
      // Remote control: a VISCA command for one camera, passed on by the venue relay
      const bytes = viscaFor(body.cmd || {});
      if (!bytes) return res.status(400).json({ error: 'Unknown camera command' });
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const cam = cams.find(c => c.id === body.id);
        if (!cam) return res.status(404).json({ error: 'Camera not found' });
        const host = String(cam.ip || '').split(':')[0];
        if (!privateHost(host)) return res.status(400).json({ error: 'Add the camera\'s IP address on the venue network (like 192.168.1.50) in Edit first.' });
        const relay = await relayStatus(redis, slug);
        if (!relay.online) return res.status(409).json({ error: 'relay_offline', relay });
        await redis.rPush(cmdsKey(slug), JSON.stringify({ ip: host, bytes, hold: isContinuous(body.cmd), at: Date.now() }));
        await redis.lTrim(cmdsKey(slug), -50, -1);
        await redis.expire(cmdsKey(slug), 60);
        // Woken or put to sleep by hand: the schedule knows, and changes it again only when it next should
        if (body.cmd.type === 'power' && cam.streamId) await redis.set(`cam_power:${cam.streamId}`, body.cmd.on ? 'on' : 'standby', { EX: 7 * 86400 });
        return res.status(200).json({ ok: true });
      });
    }

    // Decks recorded on an iPad or phone: every few seconds the device says it's there (input, level, recording)
    // and gets what Create a session or Stop recording asked of it
    if (body.action === 'deckHere') {
      const id = String(body.id || '').slice(0, 40);
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        if (!cams.some(c => c.id === id)) return res.status(404).json({ error: 'No such slot' });
        const here = { state: body.state === 'recording' ? 'recording' : 'ready', input: clean(body.input, 80), device: clean(body.device, 40),
          artist: clean(body.artist, 120), level: Math.max(-90, Math.min(0, Number(body.level) || -90)), at: Date.now(),
          // The waveform: the last 8 s of the sound's level, 25 a second (0–100), timed by the device's clock
          wave: (Array.isArray(body.wave) ? body.wave.slice(-200) : []).map(n => Math.max(0, Math.min(100, Math.round(Number(n) || 0)))),
          waveAt: Number(body.waveAt) || 0 };
        await redis.set(deckHereKey(slug, id), JSON.stringify(here), { EX: 20 });
        const [cmdRaw, listen] = await Promise.all([redis.get(deckCmdKey(slug, id)), redis.get(deckListenKey(slug, id))]);
        let cmd = null; try { cmd = JSON.parse(cmdRaw || 'null'); } catch {}
        // Someone pressed Listen on another screen: 'rtc' → the connections they asked for (offers), answered by the
        // device straight to them; 'chunks' (their network can't connect directly) → the device sends 2 s pieces
        const offers = listen === 'rtc' ? await redis.hGetAll(deckRtcKey(slug, id)) : null;
        return res.status(200).json({ ok: true, cmd, listen: listen === 'chunks' || listen === '1', offers: offers && Object.keys(offers).length ? offers : null });
      });
    }

    // Listen to decks plugged into an iPad or phone, from any other screen. Nothing is sent while nobody listens:
    //   deckListen    {id}                         the listener, every 10 s while Listen is on
    //   deckAudio     {id, seq, mime, data, init}  the device: 2 s of sound (base64), the first piece also as init
    //   deckAudioGet  {id, after}                  the listener: the pieces after seq `after` (the last ~20 s are kept)
    // Listen with no delay: a direct connection between the two screens (WebRTC). Only its setup passes here:
    //   deckRtc {id, op:'offer', lid, sdp}   the listener asks (the device picks it up with its next "here")
    //   deckRtc {id, op:'answer', lid, sdp}  the device answers
    //   deckRtc {id, op:'get', lid}          the listener waits for that answer
    if (body.action === 'deckRtc') {
      if (session.member) return res.status(403).json({ error: 'Not available' });
      const id = String(body.id || '').slice(0, 40), lid = String(body.lid || '');
      if (!/^[\w-]{1,40}$/.test(id) || !/^[a-z0-9]{6,24}$/.test(lid)) return res.status(400).json({ error: 'Bad request' });
      const sdp = String(body.sdp || '');
      if ((body.op === 'offer' || body.op === 'answer') && (!sdp.startsWith('v=0') || sdp.length > 20000)) return res.status(400).json({ error: 'Bad description' });
      return await withRedis(async redis => {
        if (body.op === 'offer') {
          await redis.hSet(deckRtcKey(slug, id), lid, sdp); await redis.expire(deckRtcKey(slug, id), 60);
          await redis.set(deckListenKey(slug, id), 'rtc', { EX: 15 });
          return res.status(200).json({ ok: true });
        }
        if (body.op === 'answer') {
          await redis.hSet(deckRtcKey(slug, id) + ':ans', lid, sdp); await redis.expire(deckRtcKey(slug, id) + ':ans', 60);
          await redis.hDel(deckRtcKey(slug, id), lid);
          return res.status(200).json({ ok: true });
        }
        const ans = await redis.hGet(deckRtcKey(slug, id) + ':ans', lid);
        return res.status(200).json({ sdp: ans || null });
      });
    }

    // The decks' levels from the Mac they're plugged into (a™, while Camera Control is open there): every 3 s
    // the last 8 s, so every other screen (an iPad, a phone) draws the waveform without reading the stream
    if (body.action === 'deckWave') {
      if (session.member) return res.status(403).json({ error: 'Not available' });
      const id = String(body.id || '').slice(0, 40);
      if (!/^[\w-]{1,40}$/.test(id)) return res.status(400).json({ error: 'Bad slot' });
      const wave = (Array.isArray(body.wave) ? body.wave.slice(-200) : []).map(n => Math.max(0, Math.min(100, Math.round(Number(n) || 0))));
      // ...and the screens asking to listen (Listen, a direct connection): answered by that Mac
      const offers = await withRedis(async r => {
        await r.set(deckWaveKey(slug, id), JSON.stringify({ wave, waveAt: Number(body.waveAt) || 0, at: Date.now() }), { EX: 20 });
        return (await r.get(deckListenKey(slug, id))) === 'rtc' ? await r.hGetAll(deckRtcKey(slug, id)) : null;
      });
      return res.status(200).json({ ok: true, offers: offers && Object.keys(offers).length ? offers : null });
    }

    if (body.action === 'deckListen' || body.action === 'deckAudio' || body.action === 'deckAudioGet') {
      if (session.member) return res.status(403).json({ error: 'Not available' });
      const id = String(body.id || '').slice(0, 40);
      if (!/^[\w-]{1,40}$/.test(id)) return res.status(400).json({ error: 'Bad slot' });
      return await withRedis(async redis => {
        if (body.action === 'deckListen') {
          await redis.set(deckListenKey(slug, id), body.mode === 'rtc' ? 'rtc' : 'chunks', { EX: 15 });
          return res.status(200).json({ ok: true });
        }
        if (body.action === 'deckAudio') {
          const data = String(body.data || ''), mime = String(body.mime || '').slice(0, 60);
          if (!/^[A-Za-z0-9+/=]+$/.test(data) || data.length > 400e3 || !/^audio\/(mp4|webm|ogg)/.test(mime)) return res.status(400).json({ error: 'Bad audio' });
          const seq = Math.max(0, Math.floor(Number(body.seq) || 0)), k = deckAudioKey(slug, id);
          if (body.init) await redis.set(k + ':init', JSON.stringify({ mime, data, run: String(body.run || '').slice(0, 20) }), { EX: 3600 });
          else {
            await redis.rPush(k, JSON.stringify({ seq, run: String(body.run || '').slice(0, 20), data }));
            await redis.lTrim(k, -10, -1); await redis.expire(k, 30);
          }
          const l = await redis.get(deckListenKey(slug, id));
          return res.status(200).json({ ok: true, listen: l === 'chunks' || l === '1' });
        }
        const after = Number(body.after);
        const k = deckAudioKey(slug, id);
        const [list, init] = await Promise.all([redis.lRange(k, 0, -1), body.withInit ? redis.get(k + ':init') : null]);
        const pieces = list.map(x => { try { return JSON.parse(x); } catch { return null; } }).filter(x => x && !(x.seq <= after));
        let start = null; try { start = JSON.parse(init || 'null'); } catch {}
        return res.status(200).json({ init: start, pieces });
      });
    }

    if (body.action === 'recordNow' || body.action === 'stopRecording') {
      // Record at any time, outside the calendar: the chosen slots' streams open until Stop. The recording
      // is saved under the On stage name (the same name on the camera and the decks makes one session).
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 12) : [];
      const artist = clean(body.artist, 120).replace(/[<>]/g, ''); // B2B sets: "A B2B B"
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const chosen = cams.filter(c => ids.includes(c.id) && c.streamId);
        if (!chosen.length) return res.status(404).json({ error: 'Choose a camera or the decks to record' });
        if (body.action === 'recordNow' && !artist) return res.status(400).json({ error: 'Add the artist' });
        // A calendar set recording now keeps its artist and its cameras and decks: another session needs its own
        // cameras (ones not following the calendar, or stopped for this set) and another artist
        if (body.action === 'recordNow') {
          const calUrl = await redis.get(calendarKey(slug));
          let w = null;
          if (calUrl) { try { w = scheduleWindow(await withEventArtists(redis, slug, await fetchEvents(calUrl, Date.now() - 24 * 3600e3, Date.now() + 24 * 3600e3, redis))); } catch {} }
          if (w && w.open) {
            const busy = [];
            for (const c of chosen) if (c.followCalendar !== false && !(await redis.exists(`cam_ended:${c.streamId}`))) busy.push(c.name);
            const who = w.current?.artist || 'this set';
            if (busy.length) return res.status(409).json({ error: busy.join(', ') + (busy.length > 1 ? ' are' : ' is') + ' recording the calendar set (' + who + '). Choose cameras and decks that aren\u2019t.' });
            if (w.current?.artist && w.current.artist.toUpperCase().trim() === artist.toUpperCase().trim()) return res.status(409).json({ error: who + ' is already being recorded by the calendar set.' });
          }
        }
        if (body.action === 'recordNow') {
          if (artist) for (const cam of chosen) {
            if ((cam.artist || '').toUpperCase() !== artist.toUpperCase()) {
              await redis.rPush(`cam_markers:${cam.streamId}`, JSON.stringify({ at: Date.now(), from: cam.artist || '', to: artist }));
              await redis.expire(`cam_markers:${cam.streamId}`, 60 * 60 * 24 * 14);
            }
            cam.artist = artist;
          }
          // The session's details, given to the recording when it is saved
          for (const cam of chosen) {
            cam.stageTitle = clean(body.title, 80).replace(/[<>]/g, '');
            cam.stageVenue = clean(body.venue, 60).replace(/[<>]/g, '');
            cam.stageLabel = clean(body.label, 60).replace(/[<>]/g, '');
            cam.stageDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : '';
            if (typeof body.autoClips === 'boolean') cam.autoClips = body.autoClips;
          }
          await redis.set(key(slug), JSON.stringify(cams));
          const since = Date.now(), notOn = [];
          for (const cam of chosen) {
            await redis.set(manualKey(cam.streamId), String(since), { EX: 8 * 3600 });
            // When this session ran, so its recording keeps this artist even during a calendar set (api/_camera-recording.js)
            await redis.set(`cam_manual_span:${cam.streamId}`, JSON.stringify({ from: since, to: 0 }), { EX: 14 * 86400 });
            await redis.del(`cam_ended:${cam.streamId}`);
            // Switched on now; if that fails, the schedule (api/camera-schedule.js) tries again next minute, and
            // the page says which camera didn't start
            const on = await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}/enable`, { method: 'PUT' }).then(() => true).catch(e => { console.error('[cameras] enable', cam.name, e.message); return false; });
            if (on) await redis.set(`cam_sched:${cam.streamId}`, 'enabled'); else { await redis.del(`cam_sched:${cam.streamId}`); notOn.push(cam.name); }
            await openSession(redis, session.muxAuth, cam.streamId);
          }
          // Decks recorded on an iPad or phone (la-deckrec.js): that device starts recording now, under this session
          const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(since));
          for (const cam of chosen) await redis.set(deckCmdKey(slug, cam.id), JSON.stringify({ op: 'start', at: since, artist, date }), { EX: 12 * 3600 });
          return res.status(200).json({ ok: true, since, ...(notOn.length ? { warning: notOn.join(', ') + (notOn.length > 1 ? ' are' : ' is') + ' not switched on yet: tried again within a minute.' } : {}) });
        }
        // Stop: the recording ends now and is saved; between sets the stream closes again
        let open = false, closesAt = 0, setStart = 0;
        const calUrl = await redis.get(calendarKey(slug));
        if (calUrl) { try { const w = scheduleWindow(await fetchEvents(calUrl, Date.now() - 24 * 3600e3, Date.now() + 24 * 3600e3, redis)); open = w.open; closesAt = w.closesAt || 0; setStart = w.current?.start || 0; } catch { open = true; } }
        // Stop set: a calendar set finishing early. The cameras stay closed until this set's time is over,
        // then open again for the next set (api/camera-schedule.js)
        const endSet = body.endSet === true && open && closesAt > Date.now();
        if (endSet) {
          open = false;
          // The calendar in Camera Control shows this set as finished, at the time it was stopped
          if (setStart) await redis.set(`cam_set_end:${slug}`, JSON.stringify({ start: setStart, endedAt: Date.now() }), { PX: closesAt - Date.now() + 6 * 3600e3 });
        }
        for (const cam of chosen) await redis.set(deckCmdKey(slug, cam.id), JSON.stringify({ op: 'stop', at: Date.now() }), { EX: 12 * 3600 });
        for (const cam of chosen) {
          if (await redis.exists(manualKey(cam.streamId))) {
            let span = null; try { span = JSON.parse(await redis.get(`cam_manual_span:${cam.streamId}`) || 'null'); } catch {}
            if (span && !span.to) await redis.set(`cam_manual_span:${cam.streamId}`, JSON.stringify({ ...span, to: Date.now() }), { EX: 14 * 86400 });
          }
          await redis.del(manualKey(cam.streamId));
          await redis.del(`cam_preview:${cam.streamId}`);
          if (endSet && cam.followCalendar !== false) await redis.set(`cam_ended:${cam.streamId}`, String(setStart || 1), { PX: closesAt - Date.now() + 60e3 });
          // The session ends and is saved; the camera stays live. A calendar set it follows that is still on
          // goes on as a session of its own (the broadcast is cut here, so this part is saved separately).
          if (cam.followCalendar !== false && calUrl && open) {
            await closeSession(redis, session.muxAuth, cam.streamId);
            await openSession(redis, session.muxAuth, cam.streamId);
          } else await closeSession(redis, session.muxAuth, cam.streamId);
        }
        return res.status(200).json({ ok: true });
      });
    }

    // AI Director: a picture of what each preset shows, taken from the live stream when the preset is saved
    // (presetShot), and all of a camera's (presetShots). Kept by camera, at most 16 presets of about 30 KB.
    if (body.action === 'presetShot' || body.action === 'presetShots') {
      return await withRedis(async redis => {
        const cam = (await readCameras(redis, slug)).find(c => c.id === body.id);
        if (!cam) return res.status(404).json({ error: 'Camera not found' });
        const k = shotsKey(slug, cam.id);
        if (body.action === 'presetShots') return res.status(200).json({ shots: await redis.hGetAll(k) });
        const n = Math.round(Number(body.n));
        if (!(n >= 1 && n <= 16)) return res.status(400).json({ error: 'Unknown preset' });
        const s = await mux(session.muxAuth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}`);
        const pid = s?.playback_ids?.[0]?.id;
        if (s?.status !== 'active' || !pid) return res.status(409).json({ error: 'The camera isn\'t live: the preset is saved, without a picture' });
        const url = await muxUrlAuto(session.muxAuth, `https://image.mux.com/${pid}/thumbnail.jpg?width=384`, 300);
        const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!r.ok) return res.status(502).json({ error: 'Could not take the picture (' + r.status + ')' });
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 200e3) return res.status(502).json({ error: 'The picture is too big' });
        const shot = 'data:image/jpeg;base64,' + buf.toString('base64');
        await redis.hSet(k, String(n), shot);
        return res.status(200).json({ shot });
      });
    }

    if (body.action === 'relayKey') {
      // A new key for the venue relay (the old one stops working). Shown once.
      // Only local / assets sets up a venue relay (from the admin account, acting for the client)
      if (!platformAdmins().includes(session.email)) return res.status(403).json({ error: 'The remote control relay is set up by local / assets™' });
      const secret = crypto.randomBytes(24).toString('base64url');
      await withRedis(r => r.set(tokenKey(slug), relayKeyHash(secret)));
      return res.status(200).json({ key: `${slug}.${secret}` });
    }

    if (body.action === 'relayStatus') {
      return res.status(200).json({ relay: await withRedis(r => relayStatus(r, slug)) });
    }

    // Camera priority: the order of the cameras (CAM 01 first) is how often the auto edit shows each one
    if (body.action === 'reorder') {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(String);
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const rank = id => { const i = ids.indexOf(id); return i < 0 ? 1e3 : i; };
        // Only the cameras move; the decks keep their place after them
        const order = cams.map((c, i) => ({ c, i })).sort((a, b) => (a.c.kind === 'audio') - (b.c.kind === 'audio') || rank(a.c.id) - rank(b.c.id) || a.i - b.i).map(x => x.c);
        await redis.set(key(slug), JSON.stringify(order));
        return res.status(200).json({ ok: true, cameras: order.map(c => c.id) });
      });
    }

    if (body.action === 'remove') {
      return await withRedis(async redis => {
        const cams = await readCameras(redis, slug);
        const cam = cams.find(c => c.id === body.id);
        if (!cam) return res.status(404).json({ error: 'Camera not found' });
        // A stream that's live can't be deleted: end it first (the camera is disconnected), then delete
        const sid = encodeURIComponent(cam.streamId);
        await mux(session.muxAuth, `/video/v1/live-streams/${sid}/disable`, { method: 'PUT' }).catch(() => {});
        await mux(session.muxAuth, `/video/v1/live-streams/${sid}/complete`, { method: 'PUT' }).catch(() => {});
        let gone = false;
        for (let i = 0; i < 6 && !gone; i++) {
          gone = await mux(session.muxAuth, `/video/v1/live-streams/${sid}`, { method: 'DELETE' }).then(() => true)
            .catch(e => { if (/404/.test(e.message)) return true; if (!/active/i.test(e.message) || i === 5) throw e; return new Promise(r => setTimeout(() => r(false), 1500)); });
        }
        await redis.set(key(slug), JSON.stringify(cams.filter(c => c.id !== cam.id)));
        await redis.hDel(STREAM_MAP, cam.streamId);
        await redis.del(shotsKey(slug, cam.id));
        return res.status(200).json({ ok: true });
      });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('[cameras]', req.method === 'GET' ? 'list' : (req.body?.action || req.method), e.message);
    return res.status(502).json({ error: e.message });
  }
}
