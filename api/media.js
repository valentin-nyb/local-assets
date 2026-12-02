import './_report.js';   // errors go to Rollbar
import crypto from 'crypto';
import { redisClient } from './_redis.js';
import { getWebSessionAuth, findVenueByEmail, findVenuesByEmail, freshVenues, getVenuesConfig, getMuxAuthForVenue, platformAdmins, isAdminVenue, artistOf, sameArtist, memberSees, appSecret } from './_venues.js';
import { signingFor, signUrl, playerTickets } from './_signing.js';
import sharp from 'sharp';
import { kitSharedInto, worksWith } from './_kits.js';
import { pathOf, readUrl, copyToPrivate, privateBrand, brandBytes } from './_brandstore.js';

// Every video, thumbnail and download goes through here once videos are signed (Mux signed playback):
// the address is only signed for someone signed in to the account the video belongs to, for 2 hours
// (downloads: 15 minutes, and noted). Addresses of videos still public are passed on as they are.
//   POST { action: 'key' }                 a media key (12 h) for addresses the page can't sign in with (<img>, links)
//   POST { action: 'tickets', pids: [] }   Mux Player's tickets for these playback IDs (null: still public)
//   POST { action: 'sign', urls: [] }      these Mux addresses, signed (scripts that fetch or play directly)
//   GET  ?u=<Mux address>&k=<media key>[&dl=<file name>]   → the signed address (a download when dl is given)
//   POST { action: 'check' }               (local / assets) each account's signing key and site-only rule
//   POST { action: 'share', pid, title, days }   a link to one video for anyone, for good (or ending after days)
//   POST { action: 'unshare', share }      ends a link now
//   POST { action: 'switch', slug, step, page }   (local / assets) one account's existing videos and cameras:
//        step add: each gets a signed playback ID beside its public one (nothing changes for viewers);
//        lock: the public ones are removed, so only signed addresses play, and every shared link ends (the red
//        button if something leaks); undo: public ones are added again.
//        A page of 100 videos at a time; { more, page } says where to go on.
// Someone opening a shared link has no sign-in: the share id (s) stands in for the media key, for its video only.
const TTL = 2 * 3600, DL_TTL = 15 * 60;
// A download is handed to the browser at local-assets.com/dl/… (vercel.json passes it through), so the
// address people see is ours, never the video service's
const viaSite = (url, dl) => dl && /^https:\/\/stream\.mux\.com\//.test(url) ? url.replace(/^https:\/\/stream\.mux\.com\//, '/dl/') : url;
const mediaSecret = () => appSecret() + ':media';
const hmac = d => crypto.createHmac('sha256', mediaSecret()).update(d).digest('base64url');
function makeKey(session) {
  const d = Buffer.from(JSON.stringify({ e: session.email, v: session.venueSlug, x: Date.now() + 12 * 3600e3 })).toString('base64url');
  return d + '.' + hmac(d);
}
function readKey(k) {
  const [d, sig] = String(k || '').split('.');
  if (!d || !sig || sig.length !== hmac(d).length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(hmac(d)))) return null;
  try { const p = JSON.parse(Buffer.from(d, 'base64url').toString()); return p.x > Date.now() ? p : null; } catch { return null; }
}

// Whose a playback ID is (account, artist, signed or public, video or live): found once, kept 30 days
async function ownerOf(redis, pid, slugs) {
  const key = `pid_owner:${pid}`;
  const c = JSON.parse(await redis.get(key).catch(() => null) || 'null');
  if (c) return slugs.includes(c.slug) ? c : null;
  for (const slug of slugs) {
    const cfg = getVenuesConfig()[slug]; const auth = cfg && getMuxAuthForVenue({ slug, ...cfg });
    if (!auth) continue;
    const r = await fetch(`https://api.mux.com/video/v1/playback-ids/${encodeURIComponent(pid)}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(10000) }).catch(() => null);
    if (!r || !r.ok) continue;
    const d = (await r.json()).data || {};
    let artist = '';
    if (d.object?.type === 'asset') {
      const a = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(d.object.id)}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(10000) }).then(x => x.json()).catch(() => null);
      artist = artistOf(a?.data || {});
    }
    const o = { slug, artist, policy: d.policy || 'public', kind: d.object?.type || '' };
    await redis.set(key, JSON.stringify(o), { EX: 30 * 86400 }).catch(() => {});
    return o;
  }
  return null;
}

// The accounts a person may open: their own, or every account for local / assets
const reachOf = venue => venue && isAdminVenue(venue) ? Object.keys(getVenuesConfig()) : venue ? [venue.slug] : [];
const allowed = (o, member) => o && (!member || !o.artist || memberSees(member, o.artist));
const authOf = slug => { const cfg = getVenuesConfig()[slug]; return cfg ? getMuxAuthForVenue({ slug, ...cfg }) : null; };

async function signAddress(redis, url, slugs, member, ttl, extra = {}, email = '') {
  const u = new URL(url);
  // A Brand Kit file (brand/<account>/…): the account's own; a signed link of a few minutes in the private store
  const bp = pathOf(url);
  if (bp && bp.startsWith('brand/')) {
    const folder = bp.split('/')[1] || '';
    let slug = slugs.find(s => s.toLowerCase() === folder.toLowerCase());
    // An artist's own kit, linked into one of these accounts (api/_kits.js): theirs to open too
    if (!slug && await kitSharedInto(redis, folder, bp.split('/')[2] || '', slugs).catch(() => false)) slug = slugs[0];
    // The own Brand Kit of a venue or record label one of these accounts works with (an artist's account shows it)
    // ...and what it added for this artist in their folder there (linked to this account, or to this login)
    if (!slug && email) for (const s of slugs) {
      if (!(await worksWith(redis, s, email).catch(() => [])).includes(folder)) continue;
      const owner = bp.split('/')[2] || '', to = owner === 'venue' ? s : await redis.hGet('la_linked', folder + '|' + owner).catch(() => null);
      let acc = []; if (owner !== 'venue' && !to) { try { acc = JSON.parse(await redis.hGet(`artist_access:${folder}`, owner) || '[]').map(e => String(e).toLowerCase()); } catch {} }
      if (owner === 'venue' || to === s || to === 'person:' + String(email).toLowerCase() || acc.includes(String(email).toLowerCase())) { slug = s; break; }
    }
    if (!slug) {
      console.warn('[media] refused brand', bp.split('/').slice(1, 4).join('/'), 'reach', slugs.join(','));
      // Still in the public store (before Copy Brand Kit files + LA_PRIVATE_BRAND=1): open to anyone anyway, shown as before
      return privateBrand() ? null : { url, o: { slug: folder } };
    }
    return { url: await readUrl(url, Math.min(ttl, 900)), o: { slug } };
  }
  if (!/^(stream|image)\.mux\.com$/.test(u.hostname)) { console.warn('[media] refused', u.hostname, (bp || u.pathname).slice(0, 40)); return null; }
  const pid = (/^\/([A-Za-z0-9]+)/.exec(u.pathname) || [])[1];
  if (!pid) return null;
  const o = await ownerOf(redis, pid, slugs);
  const m = typeof member === 'function' ? member(o?.slug) : member;
  if (!allowed(o, m)) {
    // Why it was refused, for support (no keys or addresses). Warnings, not errors: a refusal is the check working,
    // and each video's own line was a new Rollbar error and email: whose the video is, and what this login can open
    const c = JSON.parse(await redis.get(`pid_owner:${pid}`).catch(() => null) || 'null');
    console.warn('[media] refused', u.hostname.split('.')[0], u.pathname.replace(pid, pid.slice(0, 6) + '…').slice(0, 40), 'owner', c ? c.slug + (c.artist ? '/' + c.artist : '') : 'not found in ' + slugs.join(','), 'reach', slugs.join(','), m ? 'as artist ' + m.name : 'full access');
    // A video still public on Mux (its account not switched to signed yet) is open to anyone anyway: shown as before
    const pub = await fetch(`https://image.mux.com/${pid}/thumbnail.jpg?width=8`, { signal: AbortSignal.timeout(5000) }).then(r => { r.body?.cancel?.().catch?.(() => {}); return r.ok; }).catch(() => false);
    console.warn('[media] refused', pid.slice(0, 6) + '…', pub ? 'public on Mux: shown' : 'not public on Mux: refused');
    if (pub) for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    return pub ? { url: u.href, o: c || { slug: '' } } : null;
  }
  // A download (Mux's ?download=<name>): saved to the device under that name, not opened to play, signed or not
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  if (o.policy !== 'signed') return { url: u.href, o };   // still public: as it is
  const s = await signingFor(redis, authOf(o.slug));
  return { url: signUrl(s, u.href, ttl), o };
}

export default async function handler(req, res) {
  // HEAD (the page checking a file is ready before downloading it) is answered as GET
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  res.setHeader('Cache-Control', 'no-store');
  // Who's asking, before anything else: a media key in the address (GET), or the sign-in (POST)
  const shareId = String((method === 'GET' ? req.query?.s : (typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body).share; } catch { return ''; } })() : req.body?.share)) || '');
  const shareMode = /^[A-Za-z0-9_-]{16,32}$/.test(shareId);
  const k = method === 'GET' && !shareMode ? readKey(req.query?.k) : null;
  if (method === 'GET' && !k && !shareMode) return res.status(401).send('Sign in again to see this.');
  if (method !== 'GET' && method !== 'POST') return res.status(405).end();
  const session = method === 'POST' ? getWebSessionAuth(req) : null;
  if (method === 'POST' && !session?.email && !shareMode) return res.status(401).json({ error: 'Not signed in' });
  await freshVenues();
  const redis = redisClient();
  await redis.connect();
  try {
    // <img>, video and download addresses: the media key in the address
    // A shared link: its one video, until the link ends
    const share = shareMode ? JSON.parse(await redis.get(`share:${shareId}`).catch(() => null) || 'null') : null;
    if (shareMode && (!share || (share.exp && share.exp < Date.now()))) return method === 'GET' ? res.status(410).send('This link has ended. Ask for a new one.') : res.status(410).json({ error: 'This link has ended. Ask for a new one.' });
    if (share) {
      const pidOf = u => { try { return (/^\/([A-Za-z0-9]+)/.exec(new URL(u).pathname) || [])[1]; } catch { return null; } };
      const auth = authOf(share.slug);
      // The video's policy now (it may have been switched to signed since the link was made)
      const pol = (await ownerOf(redis, share.pid, [share.slug]).catch(() => null))?.policy || share.policy;
      if (method === 'GET') {
        const u = String(req.query.u || '');
        if (pidOf(u) !== share.pid || !/^https:\/\/(stream|image)\.mux\.com\//.test(u)) return res.status(403).send('This link opens one video only.');
        const dl = req.query.dl ? String(req.query.dl).replace(/[^\w.\- ]/g, '').slice(0, 120) : '';
        const x = new URL(u); if (dl) x.searchParams.set('download', dl);
        const out = pol === 'signed' ? signUrl(await signingFor(redis, auth), x.href, dl ? DL_TTL : TTL) : x.href;
        if (dl) { await redis.lPush(`downloads:${share.slug}`, JSON.stringify({ at: Date.now(), by: 'shared link ' + shareId.slice(0, 6), file: dl, url: u.split('?')[0] })).catch(() => {}); await redis.lTrim(`downloads:${share.slug}`, 0, 1999).catch(() => {}); }
        res.setHeader('Cache-Control', dl ? 'no-store' : 'private, max-age=3000');
        return res.redirect(302, viaSite(out, dl));
      }
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (b.action === 'tickets') return res.status(200).json({ tickets: { [share.pid]: pol === 'signed' ? playerTickets(await signingFor(redis, auth), share.pid, TTL) : null } });
      return res.status(403).json({ error: 'This link opens one video only.' });
    }

    if (method === 'GET') {
      // Every account this login can open (switching account keeps the same key): full access, or as an artist
      const vs = findVenuesByEmail(k.e);
      const full = new Set(vs.filter(v => !v.member).map(v => v.slug)), asArtist = {};
      for (const v of vs) if (v.member && !full.has(v.slug) && !asArtist[v.slug]) asArtist[v.slug] = v.member;
      const dl = req.query.dl ? String(req.query.dl).replace(/[^\w.\- ]/g, '').slice(0, 120) : '';
      let out;
      try { out = await signAddress(redis, String(req.query.u || ''), [...new Set(vs.map(v => v.slug))], slug => asArtist[slug] || null, dl ? DL_TTL : TTL, dl ? { download: dl } : {}, k.e); }
      catch (e) { console.error('[media]', e.message); return res.status(502).send('Could not open this right now.'); }
      if (!out) return res.status(403).send('This isn\'t yours to open.');
      if (dl) {
        await redis.lPush(`downloads:${out.o.slug}`, JSON.stringify({ at: Date.now(), by: k.e, file: dl, url: String(req.query.u).split('?')[0] })).catch(() => {});
        await redis.lTrim(`downloads:${out.o.slug}`, 0, 1999).catch(() => {});
      }
      // A Brand Kit picture: its bytes from here, read with the store's own key (the private store, else the public
      // copy), so the browser never depends on a signed link. Downloads and files over 4 MB keep the link.
      // A download: saved under its name (Content-Disposition), never opened in the page's place
      const bp = pathOf(String(req.query.u || ''));
      if (bp && bp.startsWith('brand/')) {
        let b = await brandBytes(String(req.query.u));
        // A picture too big to send as it is, or one browsers can't draw (an iPhone's HEIC, often named .jpeg):
        // shown as a copy at most 2400 px wide made here, so it never depends on a link that can expire.
        // Downloads stay the original file.
        if (!dl && /\.(jpe?g|png|webp|heic|heif|tiff?|avif)$/i.test(bp) && (b?.big || (b?.buf && !/^image\/(jpeg|png|webp|gif|avif|svg)/.test(b.type || '') ))) {
          const full = b?.big ? await brandBytes(String(req.query.u), 60e6) : b;
          if (full?.buf) {
            try {
              const img = sharp(full.buf, { failOn: 'none' }).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true });
              const alpha = (await sharp(full.buf).metadata()).hasAlpha;
              b = { buf: alpha ? await img.webp({ quality: 86 }).toBuffer() : await img.jpeg({ quality: 86, mozjpeg: true }).toBuffer(), type: alpha ? 'image/webp' : 'image/jpeg' };
            } catch (e) { console.warn('[media] could not make a copy of', bp.split('/').slice(0, 2).join('/') + '/…', full.type, full.buf.subarray(4, 12).toString('latin1').replace(/[^\x20-\x7e]/g, '.'), e.message); }
          }
        }
        if (b?.buf && b.buf.length <= 4.4e6) {
          res.setHeader('Content-Type', b.type);
          res.setHeader('Cache-Control', dl ? 'no-store' : 'private, max-age=3000');
          if (dl) res.setHeader('Content-Disposition', `attachment; filename="${dl.replace(/"/g, '')}"`);
          return res.status(200).send(b.buf);
        }
        // Bigger than a reply can carry: the file's own address, as a download where the store allows it
        if (dl && /\.public\.blob\.vercel-storage\.com\//.test(out.url)) out.url += (out.url.includes('?') ? '&' : '?') + 'download=1';
      }
      // The browser keeps this redirect less long than the link it points to lasts (a Brand Kit file's: 15 minutes),
      // so a picture drawn again later never follows an expired link
      res.setHeader('Cache-Control', dl ? 'no-store' : bp && bp.startsWith('brand/') ? 'private, max-age=600' : 'private, max-age=3000');
      res.setHeader('Referrer-Policy', 'origin');
      return res.redirect(302, viaSite(out.url, dl));
    }
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const slugs = reachOf(session.venue), member = session.member;

    // A Viewer seat opens and plays files; it doesn't make links for anyone else
    if (session.viewer && !['key', 'tickets', 'sign'].includes(body.action)) return res.status(403).json({ error: 'Viewers can open and download files, not share them. Ask an admin of the account.' });
    if (body.action === 'key') return res.status(200).json({ key: makeKey(session), exp: Date.now() + 12 * 3600e3 });

    if (body.action === 'tickets') {
      const out = {};
      for (const pid of [...new Set((body.pids || []).map(String))].slice(0, 60)) {
        if (!/^[A-Za-z0-9]{10,80}$/.test(pid)) continue;
        const o = await ownerOf(redis, pid, slugs).catch(() => null);
        if (!allowed(o, member)) { out[pid] = { denied: true }; continue; }
        out[pid] = o.policy === 'signed' ? playerTickets(await signingFor(redis, authOf(o.slug)), pid, TTL) : null;
      }
      return res.status(200).json({ tickets: out });
    }

    if (body.action === 'sign') {
      const out = [];
      for (const url of (body.urls || []).slice(0, 60)) {
        try { const r = await signAddress(redis, String(url), slugs, member, TTL, {}, session.email); out.push(r ? r.url : null); } catch { out.push(null); }
      }
      return res.status(200).json({ urls: out });
    }

    if (body.action === 'share') {
      const pid = String(body.pid || '');
      const o = /^[A-Za-z0-9]{10,80}$/.test(pid) ? await ownerOf(redis, pid, slugs).catch(() => null) : null;
      if (!allowed(o, member)) return res.status(403).json({ error: 'This isn\'t yours to share.' });
      // Links are for good unless days are given (then at most a year): they end with unshare, or Protect videos
      const days = Number(body.days) > 0 ? Math.min(365, Math.round(Number(body.days))) : 0;
      const id = crypto.randomBytes(15).toString('base64url');
      const exp = days ? Date.now() + days * 86400e3 : 0;
      await redis.set(`share:${id}`, JSON.stringify({ slug: o.slug, pid, policy: o.policy, title: String(body.title || '').slice(0, 120), by: session.email, exp }), days ? { EX: days * 86400 } : {});
      await redis.hSet(`shares:${o.slug}`, id, JSON.stringify({ pid, title: String(body.title || '').slice(0, 120), by: session.email, exp })).catch(() => {});
      const title = String(body.title || '');
      return res.status(200).json({ url: `https://local-assets.com/player.html?s=${id}&v=${encodeURIComponent(pid)}${title ? '&title=' + encodeURIComponent(title) : ''}`, exp, days });
    }
    if (body.action === 'shareFile') {
      // A Brand Kit file, for anyone with the link until it ends: local-assets.com/asset/…?s=…
      const path = pathOf(String(body.url || ''));
      const slug = path && path.startsWith('brand/') ? path.split('/')[1] : '';
      if (!slug || !(slugs.includes(slug) || await kitSharedInto(redis, slug, path.split('/')[2] || '', slugs).catch(() => false))) return res.status(403).json({ error: 'This isn\'t yours to share.' });
      const days = Number(body.days) > 0 ? Math.min(365, Math.round(Number(body.days))) : 0;   // for good unless given
      const id = crypto.randomBytes(15).toString('base64url'), exp = days ? Date.now() + days * 86400e3 : 0;
      await redis.set(`share:${id}`, JSON.stringify({ kind: 'file', slug, path, by: session.email, exp }), days ? { EX: days * 86400 } : {});
      await redis.hSet(`shares:${slug}`, id, JSON.stringify({ file: path, by: session.email, exp })).catch(() => {});
      return res.status(200).json({ url: 'https://local-assets.com/asset/' + path.slice('brand/'.length).split('/').map(encodeURIComponent).join('/') + '?s=' + id, exp, days });
    }
    if (body.action === 'unshare') {
      const sh = JSON.parse(await redis.get(`share:${String(body.share || '')}`).catch(() => null) || 'null');
      if (!sh || !slugs.includes(sh.slug)) return res.status(404).json({ error: 'No such link' });
      await redis.del(`share:${body.share}`); await redis.hDel(`shares:${sh.slug}`, String(body.share)).catch(() => {});
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'switch') {
      if (!platformAdmins().includes(session.email) || !isAdminVenue(session.venue)) return res.status(403).json({ error: 'Only local / assets™' });
      const slug = String(body.slug || ''), step = String(body.step || ''), auth = authOf(slug);
      if (!auth || !['add', 'lock', 'undo'].includes(step)) return res.status(400).json({ error: 'Which account and step?' });
      if (step === 'add' || step === 'lock') await signingFor(redis, auth);   // the key first: nothing is locked an account can't sign
      // Mux takes a few requests a second: a "too many" answer waits as Mux asks (or 2 s) and tries again, and each
      // change is spaced out a little so a long list stays under the limit
      const wait = ms => new Promise(ok => setTimeout(ok, ms));
      const mux = async (p, init = {}) => {
        for (let tries = 0; ; tries++) {
          const r = await fetch('https://api.mux.com' + p, { ...init, headers: { Authorization: auth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000) });
          if (r.status === 429 && tries < 5) { await wait(Math.min(10000, (Number(r.headers.get('retry-after')) || 2) * 1000)); continue; }
          const b = await r.json().catch(() => ({}));
          if (!r.ok && r.status !== 204) throw new Error(b?.error?.messages?.[0] || 'Video storage ' + r.status);
          if (init.method && init.method !== 'GET') await wait(250);
          return b;
        }
      };
      const t0 = Date.now(); let page = Math.max(1, Number(body.page) || 1), changed = 0, failed = 0, more = true;
      // One video or camera: what this step does to its playback IDs
      const fix = async (base, ids) => {
        const has = p => (ids || []).some(x => x.policy === p);
        try {
          if (step === 'add' && !has('signed')) { await mux(`${base}/playback-ids`, { method: 'POST', body: JSON.stringify({ policy: 'signed' }) }); changed++; }
          if (step === 'undo' && !has('public')) { await mux(`${base}/playback-ids`, { method: 'POST', body: JSON.stringify({ policy: 'public' }) }); changed++; }
          if (step === 'lock' && has('signed')) for (const x of ids.filter(x => x.policy === 'public')) { await mux(`${base}/playback-ids/${x.id}`, { method: 'DELETE' }); changed++; }
        } catch (e) { failed++; console.error('[media] switch', slug, step, base, e.message); }
      };
      // Cameras first (one page), then the videos page by page, until about 4 minutes have gone
      if (page === 1) for (const s of (await mux('/video/v1/live-streams?limit=100')).data || []) await fix(`/video/v1/live-streams/${s.id}`, s.playback_ids);
      while (Date.now() - t0 < 240e3) {
        const list = (await mux(`/video/v1/assets?limit=100&page=${page}`)).data || [];
        // An upload Mux couldn't process ("errored") never plays and can't take a playback ID: left out, not a failure
        for (const a of list) if (a.status !== 'errored') await fix(`/video/v1/assets/${a.id}`, a.playback_ids);
        if (list.length < 100) { more = false; break; }
        page++;
      }
      if (!more && step === 'lock') {
        // Kept playback IDs that just stopped: Brand Kit videos' watermarked copies get their signed ID;
        // the long forms' sound checks are made again
        const wm = await redis.hGetAll(`brand_video_wm:${slug}`).catch(() => ({})) || {};
        for (const [path, v] of Object.entries(wm)) {
          try { const o = JSON.parse(v); if (!o.assetId) continue; const a = (await mux(`/video/v1/assets/${o.assetId}`)).data; const sp = (a?.playback_ids || []).find(x => x.policy === 'signed'); if (sp) await redis.hSet(`brand_video_wm:${slug}`, path, JSON.stringify({ ...o, pid: sp.id })); } catch {}
        }
        for await (const batch of redis.scanIterator({ MATCH: 'lf_sound2:*', COUNT: 200 })) { const ks = [].concat(batch); if (ks.length) await redis.del(ks); }
        await redis.hSet('signed_accounts', slug, String(Date.now()));
        // The red button: every link this account shared (videos and Brand Kit files) ends with it
        const ids = Object.keys(await redis.hGetAll(`shares:${slug}`).catch(() => ({})) || {});
        if (ids.length) { await redis.del(ids.map(id => `share:${id}`)).catch(() => {}); await redis.del(`shares:${slug}`).catch(() => {}); }
        console.log('[media] protect', slug, 'ended', ids.length, 'shared links');
      }
      if (!more && step === 'undo') await redis.hDel('signed_accounts', slug).catch(() => {});
      console.log('[media] switch', slug, step, 'changed', changed, 'failed', failed, more ? 'page ' + page + ' next' : 'done');
      return res.status(200).json({ changed, failed, more, page: more ? page : null });
    }

    if (body.action === 'copyBrand') {
      // Brand Kit files into the private store (same paths; files already there are skipped), about 4 minutes a call
      if (!platformAdmins().includes(session.email) || !isAdminVenue(session.venue)) return res.status(403).json({ error: 'Only local / assets™' });
      const out = await copyToPrivate('brand/', body.cursor || undefined);
      console.log('[media] copy Brand Kit files:', out.copied, 'copied,', out.skipped, 'already there,', out.failed, 'failed', out.more ? '(more to go)' : '(done)');
      return res.status(200).json(out);
    }

    if (body.action === 'check') {
      if (!platformAdmins().includes(session.email) || !isAdminVenue(session.venue)) return res.status(403).json({ error: 'Only local / assets™' });
      const accounts = [], signedAt = await redis.hGetAll('signed_accounts').catch(() => ({})) || {};
      for (const slug of Object.keys(getVenuesConfig())) {
        const auth = authOf(slug);
        if (!auth) { accounts.push({ slug, ok: false, error: 'No Cloud Storage' }); continue; }
        try { const s = await signingFor(redis, auth); accounts.push({ slug, ok: true, siteOnly: !!s.restriction, locked: Number(signedAt[slug]) || null }); }
        catch (e) { accounts.push({ slug, ok: false, error: e.message }); }
      }
      return res.status(200).json({ accounts, brandPrivate: privateBrand(), privateStore: !!process.env.LA_PRIVATE_READ_WRITE_TOKEN });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    // An answer the page can read (not Vercel's error page), and the error still reaches Rollbar
    console.error('[media]', req.method, e);
    if (!res.headersSent) return method === 'GET' ? res.status(500).send('Something went wrong. Try again.') : res.status(500).json({ error: e.message || 'Something went wrong' });
  } finally { await redis.quit().catch(() => {}); }
}
