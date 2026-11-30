import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { getWebSessionAuth, memberSees, platformAdmins, labelUploads } from './_venues.js';
import { nameResolver } from './_names.js';
import { listAllAssets, venueAuth } from './_verticals.js';
import { UNSAVED_KEY } from './_camera-recording.js';

// Editable session details (name, venue and record label) for Distribution History.
// Stored per account in Redis hash session_meta:<venueSlug>, keyed "ARTIST|YYYY-MM-DD".
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

async function withRedis(fn) {
  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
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
    const labelNames = session.member && !body.action && labelUploads(session.member, clean(body.artist, 80));
    if (labelNames) body.label = session.member.name;
    // Move banner is for local / assets admins only (an @local-assets.com login), in any account or artist view
    const laAdmin = (e => platformAdmins().includes(e) || /@local-assets\.com$/.test(e))(String(session.email || '').toLowerCase().trim());
    if (body.action === 'banner' && !laAdmin) return res.status(403).json({ error: 'Only local / assets can move the banner' });
    if (session.member && !labelNames && body.action !== 'banner') return res.status(403).json({ error: 'Only the account can do this' });
    const artist = clean(body.artist, 80).toUpperCase();
    const date = String(body.date || '');
    if (!artist || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid session' });
    let field = `${artist}|${date}`;
    // A set streamed outside a session ("MAIN FLOOR UNSAVED RECORDING", api/_camera-recording.js): naming who
    // played makes it their session, kept for good. Only that recording's files (this name and date) change.
    if (body.newArtist && /\sUNSAVED RECORDING$/.test(artist)) {
      const to = clean(body.newArtist, 60).toUpperCase();
      if (!to || /UNSAVED RECORDING$/.test(to)) return res.status(400).json({ error: 'Add who played' });
      const auth = venueAuth(slug);
      if (!auth) return res.status(500).json({ error: 'No Cloud Storage for this account' });
      const mine = (await listAllAssets(auth)).filter(a => { try { const o = JSON.parse(a.passthrough || ''); return String(o.artist || '').toUpperCase().trim() === artist && o.date === date; } catch { return false; } });
      if (!mine.length) return res.status(404).json({ error: 'Recording not found' });
      for (const a of mine) {
        const o = JSON.parse(a.passthrough);
        const r = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(a.id)}`, { method: 'PATCH', headers: { Authorization: auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ passthrough: JSON.stringify({ ...o, artist: to }) }), signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error('Cloud Storage ' + r.status);
        await withRedis(rd => rd.zRem(UNSAVED_KEY, `${slug}|${a.id}`));
      }
      console.log('[session-meta] unsaved recording named', slug, artist, '→', to, mine.length, 'file(s)');
      field = `${to}|${date}`;
    }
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
    return res.status(200).json({ key: field, meta, artist: field.split('|')[0] });
  } catch (e) {
    console.error('[session-meta]', e.message);
    return res.status(500).json({ error: 'Could not save' });
  }
}
