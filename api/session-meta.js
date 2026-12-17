import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { getWebSessionAuth, memberSees, platformAdmins, labelUploads } from './_venues.js';
import { nameResolver } from './_names.js';
import { venueAuth, startAudioOnly, listAllAssets } from './_verticals.js';
import { UNSAVED_KEY, cameraLabel } from './_camera-recording.js';
import { moveThumbnails } from './_thumbnails.js';
import { thumbsChangedNow } from './_asset-cache.js';

// Editable session details (name, venue and record label) for Distribution History.
// Stored per account in Redis hash session_meta:<venueSlug>, keyed "ARTIST|YYYY-MM-DD".
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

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
  if (!slug) return res.status(403).json({ error: 'No venue for this account' });
  const key = `session_meta:${slug}`;

  try {
    // ── Sets streamed outside a session (Camera Control, Not saved): list, save under who played, or delete ──
    if ((req.method === 'GET' && req.query?.unsaved) || ['saveUnsaved', 'dropUnsaved'].includes((req.body || {}).action)) {
      if (session.member) return res.status(req.method === 'GET' ? 200 : 403).json(req.method === 'GET' ? { recordings: [] } : { error: 'Only the account can do this' });
      const auth = venueAuth(slug);
      if (!auth) return res.status(200).json({ recordings: [] });
      const mux = (path, init = {}) => fetch('https://api.mux.com' + path, { ...init, headers: { Authorization: auth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000) })
        .then(async r => { const b = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error('Cloud Storage ' + r.status); e.status = r.status; throw e; } return b.data; });
      const info = a => { try { const o = JSON.parse(a.passthrough || ''); return /\sUNSAVED RECORDING$/.test(String(o.artist || '')) ? o : null; } catch { return null; } };
      const ids = await withRedis(r => r.zRangeWithScores(UNSAVED_KEY, 0, -1)).then(l => l.filter(x => x.value.startsWith(slug + '|')).map(x => ({ id: x.value.slice(slug.length + 1), until: x.score })));
      if (req.method === 'GET') {
        const recordings = [];
        for (const { id, until } of ids.slice(0, 40)) {
          const a = await mux(`/video/v1/assets/${encodeURIComponent(id)}`).catch(e => e.status === 404 ? null : undefined);
          if (a === null) { await withRedis(r => r.zRem(UNSAVED_KEY, `${slug}|${id}`)); continue; }
          const o = a && info(a); if (!o) continue;
          recordings.push({ id, name: String(o.artist).replace(/\s+UNSAVED RECORDING$/, ''), audio: o.camera === 'AUDIO', at: Number(o.at) || Number(a.created_at) * 1000, duration: Number(a.duration) || 0, until });
        }
        recordings.sort((x, y) => y.at - x.at);
        return res.status(200).json({ recordings });
      }
      const body = req.body;
      const chosen = (Array.isArray(body.ids) ? body.ids : [body.id]).map(String).filter(id => ids.some(x => x.id === id)).slice(0, 12);
      if (!chosen.length) return res.status(404).json({ error: 'Recording not found' });
      const to = clean(body.artist, 120).toUpperCase();
      if (body.action === 'saveUnsaved' && (!to || /UNSAVED RECORDING$/.test(to))) return res.status(400).json({ error: 'Add who played' });
      for (const id of chosen) {
        const a = await mux(`/video/v1/assets/${encodeURIComponent(id)}`);
        const o = info(a); if (!o) continue;   // already saved or renamed: left as it is
        if (body.action === 'dropUnsaved') {
          await mux(`/video/v1/assets/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(e => { if (e.status !== 404) throw e; });
          console.log('[session-meta] unsaved recording deleted', slug, o.artist, id);
        } else {
          const passthrough = JSON.stringify({ ...o, artist: to });
          await mux(`/video/v1/assets/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ passthrough }) });
          // The decks: their audio-only copy, as for any session (the set's HQ AUDIO)
          if (o.camera === 'AUDIO') await startAudioOnly(slug, { ...a, passthrough }).catch(e => console.error('[session-meta] audio only', id, e.message));
          console.log('[session-meta] unsaved recording saved', slug, o.artist, '→', to, id);
        }
        await withRedis(r => r.zRem(UNSAVED_KEY, `${slug}|${id}`));
      }
      return res.status(200).json({ ok: true });
    }
    // ── Which camera's recording is a session's 4K long form ("MASTER"): the chosen one takes it, the one that
    // had it gets its camera's name back. Only this session's camera recordings (this artist and date) change.
    if (req.method === 'POST' && (req.body || {}).action === 'setMain') {
      if (session.member) return res.status(403).json({ error: 'Only the account can do this' });
      const b = req.body, artist = clean(b.artist, 120).toUpperCase(), date = String(b.date || ''), id = String(b.assetId || '');
      const auth = venueAuth(slug);
      if (!auth || !artist || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid session' });
      const SUB = ['AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB'];
      const pt = a => { try { const o = JSON.parse(a.passthrough || ''); return o && typeof o === 'object' ? o : null; } catch { return null; } };
      const mine = (await listAllAssets(auth)).filter(a => { const o = pt(a); return o && String(o.artist || '').toUpperCase().trim() === artist && o.date === date
        && !SUB.includes(String(o.camera || 'MASTER').toUpperCase()) && (a.tracks || []).some(t => t.type === 'video'); });
      const pick = mine.find(a => a.id === id);
      if (!pick) return res.status(404).json({ error: 'That camera isn\u2019t in this session' });
      const cams = await withRedis(r => r.get(`cameras:${slug}`)).then(v => { try { return JSON.parse(v || '[]'); } catch { return []; } });
      // The camera's own label, as its recordings get it (api/_camera-recording.js); a cut set has no stream of its own
      const nameOf = a => { const c = cams.find(x => x.streamId && x.streamId === a.live_stream_id); return c ? cameraLabel(cams, c) : String(pt(a).camera || '').toUpperCase() !== 'MASTER' && pt(a).camera || 'CAMERA'; };
      const patch = (a, camera) => fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(a.id)}`, { method: 'PATCH', headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ passthrough: JSON.stringify({ ...pt(a), camera }) }), signal: AbortSignal.timeout(15000) }).then(r => { if (!r.ok) throw new Error('Cloud Storage ' + r.status); });
      for (const a of mine) if (a !== pick && String(pt(a).camera || 'MASTER').toUpperCase() === 'MASTER') await patch(a, nameOf(a));
      await patch(pick, 'MASTER');
      console.log('[session-meta] main camera', slug, artist, date, '→', nameOf(pick), pick.id);
      return res.status(200).json({ ok: true });
    }
    // ── Who played: every recording of this session (this artist and date, and nothing else) goes under another
    // artist; it joins that artist's session of the same date, if there is one. Its name and venue go with it.
    if (req.method === 'POST' && (req.body || {}).action === 'moveArtist') {
      if (session.member) return res.status(403).json({ error: 'Only the account can do this' });
      const b = req.body, artist = clean(b.artist, 120).toUpperCase(), date = String(b.date || ''), to = clean(b.to, 120).toUpperCase().replace(/\s*\/\/\s*/g, ' ');
      const auth = venueAuth(slug);
      if (!auth || !artist || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid session' });
      if (!to || to === artist) return res.status(400).json({ error: 'Choose who played' });
      const pt = a => { try { const o = JSON.parse(a.passthrough || ''); return o && typeof o === 'object' ? o : null; } catch { return null; } };
      const day = a => { const ms = Number(a.created_at) * 1000; return isNaN(ms) ? '' : new Date(ms).toISOString().slice(0, 10); };
      const moves = [];
      for (const a of await listAllAssets(auth)) {
        const o = pt(a);
        if (o) { if (String(o.artist || '').toUpperCase().trim() === artist && o.date === date) moves.push([a, JSON.stringify({ ...o, artist: to })]); continue; }
        // Older labels ("ARTIST // SOCIALRAW // 01"): by the artist and the day it was made
        const t = String(a.passthrough || '');
        if (t.toUpperCase().startsWith(artist + ' // ') && day(a) === date) moves.push([a, to + t.slice(artist.length)]);
      }
      if (!moves.length) return res.status(404).json({ error: 'No recordings in this session' });
      for (const [a, passthrough] of moves) {
        const r = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(a.id)}`, { method: 'PATCH', headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ passthrough }), signal: AbortSignal.timeout(15000) });
        if (!r.ok && r.status !== 404) return res.status(502).json({ error: 'Cloud Storage error (' + r.status + '): moved ' + moves.indexOf(moves.find(m => m[0] === a)) + ' of ' + moves.length });
      }
      // Its thumbnails too (files named by the artist): left behind, they outlived the session when it was deleted
      const thumbs = await moveThumbnails(slug, artist, date, to).catch(e => { console.error('[session-meta] thumbnails', e.message); return 0; });
      if (thumbs) await thumbsChangedNow(slug);
      // The session's details go with it, unless the other session already has its own
      await withRedis(async r => {
        const from = await r.hGet(key, `${artist}|${date}`), there = await r.hGet(key, `${to}|${date}`);
        if (from && !there) await r.hSet(key, `${to}|${date}`, from);
        if (from) await r.hDel(key, `${artist}|${date}`);
      });
      console.log('[session-meta] session moved', slug, artist, date, '→', to, moves.length, 'recordings,', thumbs, 'thumbnails');
      return res.status(200).json({ ok: true, moved: moves.length, artist: to });
    }
    if (req.method === 'GET') {
      // A venue or label saved by name reads as that account's current name (it may have been renamed since)
      const [raw, nowName] = await withRedis(r => Promise.all([r.hGetAll(key), nameResolver(r, slug).catch(() => t => t)]));
      const sessions = {};
      for (const [k, v] of Object.entries(raw || {})) {
        if (session.member && !memberSees(session.member, k.split('|')[0])) continue;   // an artist: only theirs (a label: its artists')
        try {
          const m = JSON.parse(v);
          if (m && m.venue) m.venue = nowName(m.venue);
          if (m && m.label) m.label = nowName(m.label);
          sessions[k] = m;
        } catch {}
      }
      return res.status(200).json({ sessions });
    }
    if (req.method !== 'POST') return res.status(405).end();
    // An artist with access sees the session names; the account edits them
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    // ...except a local / assets admin viewing as one of its artists, moving the banner (Move banner)
    // ...and a record label naming one of its own artists' sets (Upload Asset): filed under the label
    const labelNames = session.member && !body.action && labelUploads(session.member, clean(body.artist, 120));
    if (labelNames) body.label = session.member.name;
    // Move banner is for local / assets admins only (an @local-assets.com login), in any account or artist view
    const laAdmin = (e => platformAdmins().includes(e) || /@local-assets\.com$/.test(e))(String(session.email || '').toLowerCase().trim());
    if (body.action === 'banner' && !laAdmin) return res.status(403).json({ error: 'Only local / assets can move the banner' });
    if (session.member && !labelNames && body.action !== 'banner') return res.status(403).json({ error: 'Only the account can do this' });
    const artist = clean(body.artist, 120).toUpperCase();
    const date = String(body.date || '');
    if (!artist || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid session' });
    const field = `${artist}|${date}`;
    const old = await withRedis(r => r.hGet(key, field)).then(v => { try { return JSON.parse(v || '{}') || {}; } catch { return {}; } });
    // Where the Overview banner is cut (dragged on the banner): 0 the top of the frame, 100 the bottom
    if (body.action === 'banner') {
      const y = Math.round(Number(body.bannerY));
      if (!(y >= 0 && y <= 100)) return res.status(400).json({ error: 'Invalid position' });
      const meta = { ...old, bannerY: y };
      await withRedis(r => r.hSet(key, field, JSON.stringify(meta)));
      return res.status(200).json({ key: field, meta });
    }
    const shownDate = String(body.shownDate || '');
    const meta = {
      title: clean(body.title, 80),
      venue: clean(body.venue, 60),
      label: clean(body.label, 60),
      date: /^\d{4}-\d{2}-\d{2}$/.test(shownDate) && shownDate !== date ? shownDate : '',  // the session's real date, if different from the upload date
    };
    if (old.bannerY != null) meta.bannerY = old.bannerY;   // kept when the name or venue changes
    await withRedis(r => (meta.title || meta.venue || meta.label || meta.date || meta.bannerY != null) ? r.hSet(key, field, JSON.stringify(meta)) : r.hDel(key, field));
    return res.status(200).json({ key: field, meta });
  } catch (e) {
    console.error('[session-meta]', e.message);
    return res.status(500).json({ error: 'Could not save' });
  }
}
