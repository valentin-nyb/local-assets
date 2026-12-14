import './_report.js';   // errors go to Rollbar
import { getWebSessionAuth, getVenuesConfig, getMuxAuthForVenue, isAdminVenue, platformAdmins, artistOf, sameArtist, memberSees, findVenuesByEmail, venueChoicesTyped } from './_venues.js';
import { listThumbnailAssets } from './_thumbnails.js';
import { cachedAssets } from './_asset-cache.js';
import crypto from 'crypto';

// A set streamed outside a session (api/_camera-recording.js): kept 7 days, shown only in Camera Control
// (Not saved) until someone names who played. Never in Distribution History.
const unsaved = a => /\sUNSAVED RECORDING$/.test(artistOf(a));

// Every asset in a Mux environment. The first page comes alone; if it's full, the next pages are fetched
// four at a time instead of one after another.
// Kept between requests until the storage changes (api/_asset-cache.js)
const muxAllAssets = auth => cachedAssets(auth, () => muxAllAssetsNow(auth));
async function muxAllAssetsNow(auth) {
  const page = async n => {
    const r = await fetch(`https://api.mux.com/video/v1/assets?limit=100&page=${n}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) { const e = new Error('Video storage ' + r.status); e.status = r.status; e.body = await r.text().catch(() => ''); throw e; }
    return (await r.json()).data || [];
  };
  const all = await page(1);
  if (all.length < 100) return all;
  for (let next = 2; next <= 40; next += 4) {
    const batch = await Promise.all([0, 1, 2, 3].map(i => page(next + i)));
    for (const b of batch) all.push(...b);
    if (batch.some(b => b.length < 100)) break;
  }
  return all;
}

async function sharedSets(session) {
  const choices = await venueChoicesTyped(session.email);
  const me = choices.find(c => c.slug === session.venueSlug && !c.member);
  if (!me || !['artist', 'label'].includes(me.type)) return [];
  const names = Object.fromEntries(choices.filter(c => c.invited).map(c => [c.slug + '|' + c.as, c.name]));
  const there = findVenuesByEmail(session.email).filter(v => v.member && v.slug !== session.venueSlug && names[v.slug + '|' + v.member.owner]);
  const bySlug = {};
  for (const v of there) (bySlug[v.slug] = bySlug[v.slug] || []).push(v);
  const lists = await Promise.all(Object.entries(bySlug).map(async ([slug, vs]) => {
    const auth = getMuxAuthForVenue(vs[0]);
    if (!auth) return [];
    const [videos, thumbs] = await Promise.all([muxAllAssets(auth), listThumbnailAssets(slug).catch(() => [])]);
    const name = names[slug + '|' + vs[0].member.owner];
    return videos.filter(a => !unsaved(a)).concat(thumbs).filter(a => vs.some(v => memberSees(v.member, artistOf(a)))).map(a => ({ ...a, _venue: slug, _venueName: name, _shared: true }));
  }));
  const out = lists.flat();
  if (out.length) console.log('[list-assets] shared sets', session.venueSlug, Object.keys(bySlug).length, 'accounts', out.length, 'assets');
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://local-assets.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-User-Email');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const session = getWebSessionAuth(req);

  console.log('[list-assets] session:', JSON.stringify({
    email:          session?.email          ?? null,
    venueSlug:      session?.venueSlug      ?? null,
    hasMuxCreds:    !!session?.muxAuth,
    hasMuxTokenId:  !!(session?.venue?.mux_token_id),
    hasMuxSecret:   !!(session?.venue?.mux_token_secret),
  }));

  // Admin account: every client's Distribution History together, each asset marked with its account
  if (session?.email && platformAdmins().includes(session.email) && isAdminVenue(session.venue) && !req.headers['x-la-venue']) {
    const clients = Object.entries(getVenuesConfig()).filter(([slug, cfg]) => !isAdminVenue({ slug, ...cfg }) && getMuxAuthForVenue({ slug, ...cfg }));
    const clientList = async ([slug, cfg], quiet = true) => {
      const tag = a => ({ ...a, _venue: slug, _venueName: cfg.name || slug });
      try {
        const [videos, thumbs] = await Promise.all([muxAllAssets(getMuxAuthForVenue({ slug, ...cfg })), listThumbnailAssets(slug).catch(() => [])]);
        return videos.filter(a => !unsaved(a)).concat(thumbs).map(tag);
      } catch (e) { console.error('[list-assets] admin view', slug, e.message); if (quiet) return []; throw e; }
    };
    // Every client in one answer grows past the 4.5 MB a response can be. The pages (nav-component.js) ask with
    // ?split=1 for the clients, then for each client's list (?client=<slug>) a few at a time, and join them.
    if (req.query?.client) {
      const c = clients.find(([slug]) => slug === String(req.query.client));
      if (!c) return res.status(404).json({ error: 'No such client' });
      try { return res.status(200).json(await clientList(c, false)); }
      catch (e) { return res.status(e.status || 502).json({ error: e.message }); }
    }
    if (req.query?.split) {
      res.setHeader('X-LA-Split', '1');
      return res.status(200).json({ split: clients.map(([slug, cfg]) => ({ slug, name: cfg.name || slug })) });
    }
    // Asked without ?split (an older page still open): every client at once, as before
    const out = [];
    const lists = await Promise.all(clients.map(c => clientList(c)));
    for (const l of lists) out.push(...l);
    // Isolation check: two clients whose keys reach the same Mux environment would see the same videos.
    // Logs a short fingerprint of each key (never the key) and any clients that share videos.
    const seen = {}, fp = {};
    for (const [slug, cfg] of Object.entries(getVenuesConfig())) {
      const auth = getMuxAuthForVenue({ slug, ...cfg });
      if (auth && !isAdminVenue({ slug, ...cfg })) fp[slug] = crypto.createHash('sha256').update(auth).digest('hex').slice(0, 8);
    }
    for (const a of out) if (a.id && !a.source) (seen[a.id] = seen[a.id] || new Set()).add(a._venue);
    const shared = {};
    for (const set of Object.values(seen)) if (set.size > 1) { const k = [...set].sort().join(' + '); shared[k] = (shared[k] || 0) + 1; }
    console.log('[list-assets] isolation', JSON.stringify({ keys: fp, videos: Object.fromEntries(Object.keys(fp).map(s => [s, out.filter(a => a._venue === s && !a.source).length])), shared }));
    return res.status(200).json(out);
  }

  // ?only=thumbs: just this account's session thumbnails (images, fast), e.g. for See session in Camera Control
  if (req.query?.only === 'thumbs') {
    if (!session?.venueSlug) return res.status(200).json([]);
    return res.status(200).json(await listThumbnailAssets(session.venueSlug).catch(() => []));
  }

  if (!session?.muxAuth) {
    console.log('[list-assets] no muxAuth — returning []');
    return res.status(200).json([]);
  }

  try {
    // Videos and uploaded thumbnails (plain images in Vercel Blob, not Mux assets) at the same time
    let allAssets;
    try {
      const [videos, thumbs] = await Promise.all([
        muxAllAssets(session.muxAuth),
        session.venueSlug ? listThumbnailAssets(session.venueSlug).catch(e => { console.error('[list-assets] thumbnail list failed:', e.message); return []; }) : [],
      ]);
      allAssets = videos.filter(a => !unsaved(a)).concat(thumbs);
    } catch (e) {
      if (e.status) { console.error('[list-assets] Mux error', e.status, e.body); return res.status(e.status).json({ error: e.body || e.message }); }
      throw e;
    }
    // An artist with access sees only their own sets, clips and thumbnails
    if (session.member) allAssets = allAssets.filter(a => memberSees(session.member, artistOf(a)));   // a record label: its artists'
    // An artist's or label's own account: also their sets in every venue and label that invited them, uploaded
    // there or by them, each marked with that account (actions on it are done there, as that artist: X-LA-Venue)
    else if (!req.headers['x-la-venue']) allAssets = allAssets.concat(await sharedSets(session).catch(e => { console.error('[list-assets] shared', e.message); return []; }));
    console.log('[list-assets] total assets returned:', allAssets.length);
    return res.status(200).json(allAssets);
  } catch (e) {
    console.error('[list-assets] exception:', e.message);
    return res.status(500).json({ error: e.message });
  }
}
